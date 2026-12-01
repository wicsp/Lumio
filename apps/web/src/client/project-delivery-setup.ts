import { instancePendingKey, instanceSetupPanel } from "./instance-github.ts";
import type { InstanceGitHubView, ProjectDeliverySetupCommand, ProjectDeliverySetupView } from "@lumio/schema";
import { errorText, type Client } from "./api.ts";
import { clear, confirmDialog, field, h, loading, openDialog, select } from "./dom.ts";
import { t } from "./i18n.ts";

import { deliveryCallback, deliveryStatePattern } from "./delivery-callback.ts";

const pendingKey = "lumio.github-delivery";

export function takeDeliveryCallback() {
  const url = new URL(window.location.href);
  if (url.pathname !== "/" || !url.searchParams.has("state")) return;
  let callback: ReturnType<typeof deliveryCallback>;
  const urlState = url.searchParams.get("state")!;
  let instance = false;
  try {
    callback = deliveryCallback(url, sessionStorage.getItem(instancePendingKey));
    if (callback) { instance = true; sessionStorage.removeItem(instancePendingKey); }
    else callback = deliveryCallback(url, sessionStorage.getItem(pendingKey));
    if (callback && !instance) sessionStorage.removeItem(pendingKey);
  } catch { /* Session storage can be disabled by the browser. */ }
  if (callback) {
    url.hash = `work/${callback.project}`;
  } else if (!url.searchParams.has("code") && !url.searchParams.has("error")) return;
  for (const key of ["code", "state", "error", "error_description", "error_uri"]) url.searchParams.delete(key);
  history.replaceState(history.state, "", url);
  if (callback) return { ...callback, instance, state: urlState };
}

const roleLabel = (role: ProjectDeliverySetupView["checks"][number]["role"]) => ({
  commit: t("Task branch commits"), publish: t("Pull request delivery"), check: t("Independent check"),
})[role];
const resultLabel = (result: ProjectDeliverySetupView["checks"][number]["result"]) => ({
  pending: t("Waiting for the device"), ready: t("Ready"), "missing-git": t("Git is unavailable"),
  "checkout-unavailable": t("The repository checkout is unavailable"), "repository-mismatch": t("The checkout has a different GitHub origin"),
  "check-unavailable": t("The configured check cannot run"), "entry-changed": t("The device registration changed"),
})[result];

export async function openProjectDeliverySetup(client: Client, project: string, initialError?: string) {
  const content = h("div", { class: "props" });
  const alert = h("div", { role: "alert", class: "form-error" }, initialError);
  const dialog = openDialog(t("Connect GitHub"), h("div", {}, content, alert), []);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let instance: InstanceGitHubView | undefined;
  let state: ProjectDeliverySetupView | undefined;
  const button = (label: string, fn: () => void, primary = false) =>
    h("button", { type: "button", class: primary ? "btn btn-primary" : "btn", disabled: busy, onclick: fn }, label);
  const link = (label: string, url: string) => h("a", { class: "btn", href: url, target: "_blank", rel: "noopener noreferrer" }, label);

  const update = async (command?: ProjectDeliverySetupCommand, automatic = false) => {
    if (busy || !dialog.open) return;
    clearTimeout(timer);
    busy = true;
    if (command) clear(alert);
    for (const control of content.querySelectorAll<HTMLButtonElement>("button")) control.disabled = true;
    try {
      state = command ? await client.projectDeliverySetupCommand(project, command) : await client.projectDeliverySetup(project);
      instance = state.instance_setup ? await client.instanceGitHub(project) : undefined;
      if (!dialog.open) return;
      if (state.authorize_url) {
        const authorization = new URL(state.authorize_url);
        const nonce = authorization.searchParams.get("state") ?? "";
        if (!deliveryStatePattern.test(nonce)) throw new Error(t("GitHub returned an invalid connection request."));
        try { sessionStorage.setItem(pendingKey, `${nonce}/${project}`); }
        catch { throw new Error(t("Allow this site to save session data and try again.")); }
        window.location.assign(authorization);
        return;
      }
      if (automatic) clear(alert);
    } catch (error) {
      if (dialog.open) clear(alert, errorText(error));
    } finally {
      busy = false;
      if (dialog.open) render();
    }
  };
  const submit = (command: ProjectDeliverySetupCommand) => void update(command);
  const refresh = () => void update();
  const render = () => {
    if (!state) {
      clear(content, button(t("Refresh"), refresh));
      return;
    }
    const view = state;
    const connected = view.github === "connected";
    const githubStatus = h("div", { class: "field" }, h("strong", {}, t("GitHub")),
      view.repository ? h("span", {}, view.repository) : h("p", { class: "muted" }, t("Set a GitHub repository in the project settings.")),
      view.github === "unavailable" ? (view.repository && instance ? instanceSetupPanel(client, project, view.repository, instance, refresh)
        : view.repository ? h("div", {}, h("p", { class: "muted" }, t("A Lumio administrator must connect the GitHub App.")),
          view.pairing_reference && h("p", {}, t("Browser pairing reference"), " ", h("code", {}, view.pairing_reference))) : null)
        : h("div", { class: "button-row" }, connected ? h("span", { role: "status" }, t("Connected"))
          : view.installation_required && view.install_url ? link(t("Install for this repository"), view.install_url) : null,
        button(connected ? t("Reconnect GitHub") : view.installation_required ? t("Continue after installation") : t("Connect GitHub"), () => submit({ action: "connect" }), !connected)));
    clear(content, githubStatus);
    if (!connected) {
      if (view.pairing_reference) timer = setTimeout(() => void update(undefined, true), 5000);
      if (!instance || instance.status === "busy" || instance.status === "waiting") content.append(button(t("Refresh"), refresh));
      return;
    }
    const enabled = view.state === "enabled";
    const devices = select("delivery-device", [["", t("Choose a paired Mac")], ...view.devices.map(({ id, name, online }) =>
      [id, online ? name : t("{0} (offline)", name)] as [string, string])], view.device);
    devices.disabled = enabled || view.state === "probing";
    const prepare = button(t("Check device"), () => submit({ action: "prepare", device: devices.value }), !enabled);
    const refreshPrepare = () => {
      prepare.disabled = devices.disabled || !view.devices.some(device => device.id === devices.value && device.online);
    };
    devices.addEventListener("change", refreshPrepare);
    refreshPrepare();
    content.append(field(t("Development device"), devices));
    if (!enabled && view.state !== "probing") content.append(prepare);
    if (view.state === "install-required") {
      content.append(h("p", { class: "muted" }, view.device_install_url
        ? t("Install the signed delivery components on the selected Mac, then check the device again.")
        : t("A Lumio administrator must make the signed Mac delivery components available.")));
      if (view.device_install_url) content.append(link(t("Download Mac installer"), view.device_install_url));
    }
    if (view.checks.length) content.append(h("ul", { "aria-label": t("Device checks") },
      ...view.checks.map(check => h("li", {}, h("strong", {}, roleLabel(check.role)), " · ", resultLabel(check.result)))));
    if (view.state === "probing") {
      content.append(loading(t("Checking the device…")));
      timer = setTimeout(() => void update(undefined, true), 2500);
    }
    if (view.state === "failed") content.append(h("p", { role: "status" }, t("Device checks did not pass. Check the device and try again.")));
    if (view.state === "ready") {
      const autoMerge = h("input", { type: "checkbox" });
      const stage = h("input", { type: "text", maxLength: 64, pattern: "[a-z][a-z0-9_-]{0,63}", disabled: true });
      const stageField = field(t("Merge stage for handoff plans"), stage);
      stageField.hidden = true;
      autoMerge.addEventListener("change", () => {
        stageField.hidden = stage.disabled = !autoMerge.checked;
      });
      content.append(h("label", { class: "check-field" }, autoMerge, t("Allow checked pull requests to merge")),
        stageField,
        button(t("Enable managed delivery"), () => {
          if (stage.reportValidity()) submit({ action: "enable", auto_merge: autoMerge.checked,
            ...(autoMerge.checked && stage.value ? { merge_stage: stage.value } : {}) });
        }, true));
    }
    if (enabled) content.append(h("p", { role: "status" }, t("Managed delivery is enabled.")));
    content.append(h("div", { class: "button-row" }, button(t("Refresh"), refresh), button(t("Disconnect GitHub"), () => {
      void confirmDialog({ title: t("Disconnect GitHub"), confirm: t("Disconnect GitHub"), danger: true,
        message: t("Lumio will stop granting GitHub access for this project's managed delivery.") })
        .then(confirmed => { if (confirmed) submit({ action: "disconnect" }); });
    })));
  };
  dialog.addEventListener("close", () => clearTimeout(timer), { once: true });
  content.append(loading(t("Loading…")));
  await update();
}
