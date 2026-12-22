/** Restore a verified human login; logout/401 clears credentials and module data. */
import { mountLibrary } from "./library.ts";
import { previewFile } from "./file-preview.ts";
import { ApiClientError } from "@lumio/api-client";
import { createSession, errorText, LoginError, type Session } from "./api.ts";
import { browserLoginStorage, type LoginStorage, type SavedLogin } from "./credentials.ts";
import { h, loading, toast } from "./dom.ts";
import { ConnectView } from "./views/connect.ts";
import { WorkbenchView } from "./views/workbench.ts";
import { onLang, t } from "./i18n.ts";
import { openProjectDeliverySetup, takeDeliveryCallback } from "./project-delivery-setup.ts";
import { prepareDrafts, useDrafts } from "./drafts.ts";
import { webInterface, type WebInterface } from "./browser-preferences.ts";
import type { MountedWorkbench, ReactFrontend, SetInterface } from "./frontend.ts";

export class App {
  private libraryDispose?: () => void;
  private session?: Session;
  private pending?: Session;
  private view?: MountedWorkbench;
  private frontend?: ReactFrontend;
  private frontendKind: WebInterface = "classic";
  private connectDispose?: () => void;
  private interfaceGeneration = 0;
  private generation = 0;
  private login?: SavedLogin;
  private humans: string[] = [];
  private connectArgs?: [string | undefined, (() => void) | undefined];
  private langPending = false;
  private deliveryCallback?: ReturnType<typeof takeDeliveryCallback>;
  constructor(private root: HTMLElement, private storage: LoginStorage = browserLoginStorage()) {}

  private managerTicket?: string;
  mount(): void {
    this.root.addEventListener("click", event => {
      const button = (event.target as Element).closest<HTMLButtonElement>("button[data-device-file]");
      if (!this.session || !button?.dataset.deviceFile) return;
      event.preventDefault();
      event.stopPropagation();
      void previewFile(this.session.client, button.dataset.deviceFile, button.textContent ?? "");
    }, true);
    const join = /^#settings\/github\?join=([A-Za-z0-9_-]{43})$/.exec(location.hash);
    if (join) { this.managerTicket = join[1]; history.replaceState(null,"","#settings/github"); }
    this.deliveryCallback = takeDeliveryCallback();
    onLang(() => this.relabel());
    window.addEventListener("storage", event => {
      if (event.key !== null && event.key !== this.storage.key) return;
      if (!this.login?.remember) return;
      const saved = this.storage.load();
      if (!saved || saved.token !== this.login.token) this.showConnect(t("You signed out or switched accounts in another tab. Connect again."));
    });
    if (webInterface.value === "desk") void this.startFrontend("desk");
    else this.start();
  }

  private start(): void {
    const saved = this.storage.load();
    if (saved) this.restore(saved); else this.showConnect();
  }

  private async loadFrontend(_kind: "desk"): Promise<ReactFrontend> {
    return import("./desk/frontend.tsx");
  }

  private async startFrontend(kind: "desk"): Promise<void> {
    try {
      this.frontend = await this.loadFrontend(kind);
      this.frontendKind = kind;
    } catch {
      this.frontend = undefined;
      this.frontendKind = "classic";
      webInterface.choose("classic");
    }
    this.start();
  }

  private readonly changeInterface: SetInterface = async (value: WebInterface) => {
    const revision = ++this.interfaceGeneration;
    if (value === this.frontendKind) return true;
    if (this.view?.dirty) throw new Error(t("Save your edits before switching interfaces."));
    const generation = this.generation;
    const frontend = value === "classic" ? undefined : await this.loadFrontend(value);
    if (revision !== this.interfaceGeneration || generation !== this.generation) return false;
    if (this.view?.dirty) throw new Error(t("Save your edits before switching interfaces."));
    this.frontend = frontend;
    this.frontendKind = value;
    const saved = webInterface.choose(value);
    if (this.session) this.rebuildView();
    else if (this.connectArgs && !this.pending) this.showConnect(...this.connectArgs);
    if (!saved) toast(t("This browser could not save this choice."));
    return true;
  }
  private reset(): void {
    this.libraryDispose?.(); this.libraryDispose = undefined;
    this.generation++; this.view?.dispose(); this.view = undefined;
    this.connectDispose?.(); this.connectDispose = undefined;
    this.pending?.close(); this.pending = undefined; this.session?.close(); this.session = undefined; this.login = undefined;
    document.querySelectorAll<HTMLDialogElement>("dialog").forEach(dialog => { dialog.close(); dialog.remove(); });
    useDrafts();
    this.root.replaceChildren();
  }
  /** 语言切换（ADR 0028）：没有未保存内容时立即重建界面；有则提示，并在下一次切换模块前重建，不丢草稿。 */
  private relabel(): void {
    if (this.frontend) return;
    if (this.connectArgs && !this.session) { this.showConnect(...this.connectArgs); return; }
    if (!this.view || !this.session) return;
    if (this.view.dirty) { this.langPending = true; toast(t("The language will switch after you save or leave what you're editing.")); return; }
    this.rebuildView();
  }
  private rebuildView(): void {
    if (!this.session) return;
    this.langPending = false;
    this.view?.dispose();
    this.root.replaceChildren();
    this.libraryDispose?.();
    this.libraryDispose = mountLibrary(this.root,this.session.client);
    this.view = this.frontend
      ? this.frontend.mountWorkbench(this.root, this.session, this.humans, () => this.logout(), this.changeInterface)
      : new WorkbenchView(this.root, this.session, this.humans, () => this.logout(), () => this.takePending(), this.changeInterface);
  }
  private takePending(): boolean {
    if (!this.langPending) return false;
    queueMicrotask(() => this.rebuildView());
    return true;
  }
  private showConnect(notice?: string, retry?: () => void): void {
    this.reset();
    this.connectArgs = [notice, retry];
    const enter = (token: string, remember: boolean) => this.enter(token, remember);
    if (this.frontend) this.connectDispose = this.frontend.mountConnect(this.root, enter, this.changeInterface, notice, retry);
    else new ConnectView(this.root, enter, notice, retry);
  }
  private logout(): void { this.storage.clear(); this.showConnect(); }
  private restore(saved: SavedLogin): void {
    this.reset(); this.root.append(h("div", { class: "placeholder" }, loading(t("Restoring your session…")), h("button", { type: "button", class: "btn btn-quiet btn-small", onclick: () => this.logout() }, t("Use a new pairing code"))));
    void this.enter(saved.token, saved.remember, true);
  }
  /** actors is human-only. Never persist an unverified agent/runtime/invalid token. */
  private async enter(token: string, remember: boolean, restoring = false): Promise<void> {
    const generation = ++this.generation; this.pending?.close();
    const session = createSession(token, () => {
      if (generation !== this.generation) return;
      this.storage.clear(token); this.showConnect(t("Your session has expired. Pair again."));
    });
    this.pending = session;
    this.login = restoring ? { token, remember } : undefined;
    try {
      const actors = await session.client.actors();
      const draftStore = await prepareDrafts(token);
      if (generation !== this.generation) { session.close(); return; }
      useDrafts(draftStore);
      let warning: string | undefined;
      let actualRemember = remember;
      if (!restoring) {
        const scope = this.storage.save(token, remember); actualRemember = scope === "device";
        if (scope === "memory") warning = t("This browser won't save your session. You can keep working, but you'll need to pair again after a refresh.");
        else if (remember && scope !== "device") warning = t("This browser won't remember the device. Refreshing this tab works; after closing it you'll need to pair again.");
      }
      this.pending = undefined; this.session = session; this.login = { token, remember: actualRemember };
      this.connectDispose?.(); this.connectDispose = undefined;
      this.humans = actors.filter(actor => actor.role === "human").map(actor => actor.name); this.connectArgs = undefined;
      this.rebuildView();
      if (warning) toast(warning, "error");
      void this.resumeDeliverySetup(session, generation);
    } catch (error) {
      session.close(); if (generation !== this.generation) return;
      this.pending = undefined;
      const invalid = error instanceof ApiClientError && (error.status === 401 || error.status === 403);
      if (invalid) this.storage.clear(token);
      const message = error instanceof ApiClientError && error.status === 403 ? t("This token belongs to an agent or runtime. The workbench only accepts a human access token.") : invalid ? t("Your session has expired. Pair again.") : errorText(error);
      if (restoring) this.showConnect(message, invalid ? undefined : () => { const saved = this.storage.load(); if (saved) this.restore(saved); else this.showConnect(); });
      else throw new LoginError(message, !invalid);
    }
  }
  private async resumeDeliverySetup(session: Session, generation: number) {
    const callback = this.deliveryCallback;
    this.deliveryCallback = undefined;
    if (this.managerTicket) {
      const ticket = this.managerTicket;
      this.managerTicket = undefined;
      try { await session.client.githubAccount({action:"join",ticket}); window.dispatchEvent(new Event("lumio-github-updated")); }
      catch(error) { toast(errorText(error)); }
    }
    if (!callback) return;
    let message: string | undefined;
    try {
      if (callback.account) {
        if (callback.command) await session.client.githubAccount(callback.command);
        else message = t("GitHub authorization was canceled.");
      } else if (callback.instance) {
        await session.client.instanceGitHub(callback.project, callback.command ?? { action: "cancel", state: callback.state });
        if (!callback.command) message = t("GitHub authorization was canceled.");
      } else if (callback.command) await session.client.projectDeliverySetupCommand(callback.project, callback.command);
      else message = t("GitHub authorization was canceled.");
    } catch (cause) { message = errorText(cause); }
    if (generation !== this.generation) return;
    if (callback.project === "settings") { if (message) toast(message); window.dispatchEvent(new Event("lumio-github-updated")); return; }
    await openProjectDeliverySetup(session.client, callback.project, message);
  }

}
