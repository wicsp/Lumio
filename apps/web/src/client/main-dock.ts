/**
 * 主对话面板（ADR 0059、0060，A1-5）：所有页面常驻，一个对话不按项目切换。
 * 随消息发送焦点快照；执行助手的展示动作（面板、跳转、高亮）；显示话题分隔与提醒。
 * 跳转与高亮由工作台执行（views/workbench.ts）；人正在操作时跳转降级为「带我过去」。
 */
import { lensButton } from "./lens.ts";
import { MainChatRecovery, streamInterrupted, refusedBeforeStart } from "./main-chat-recovery.ts";
import { WORKBENCH_TOOLS, toolName } from "@lumio/schema";
import type { AssistantChatRequest, AssistantMessagePage, Notice, ResourceRef, WorkbenchAction, WorkbenchPresentation } from "@lumio/schema";
import { errorText, type Client, type HubExtras } from "./api.ts";
import { newRequestId } from "./commands.ts";
import { autosize, clear, failure, h, icon, toast } from "./dom.ts";
import { t } from "./i18n.ts";
import { settled, type LiveSnapshot } from "./live-data.ts";
import type { Navigate, Section } from "./navigation.ts";
import { hydrateResourceCards } from "./resource-card.ts";
import { openResource } from "./resources.ts";
import { renderMarkdown } from "./utils/markdown.ts";
import { AnswerChoices, questionChoices } from "./answer-choices.ts";
import { toolCallView } from "./tool-call-view.ts";
import { WorkbenchRenderer } from "./workbench-renderer.ts";
import { anchorLabels, buildFocus, navigateRoute, noticePreview, noticeTitle, refOf, type FocusInput } from "./workbench-assist.ts";
import { personalReceiptLabel, type PersonalChatContext } from "./panes/personal.ts";
import { PersonalTodoApprovals } from "./personal-todo-approvals.ts";

const OPEN_KEY = "lumio.web.dock-open";
/** 已在面板里出现过的提醒（本标签页内），避免刷新时重复插入。 */
const SHOWN_KEY = "lumio.web.dock-notices";
const EXPLORABLE = /^(idea|task|prj)_/;
const WORKBENCH_TOOL_NAMES = new Set<string>(WORKBENCH_TOOLS.map(name => toolName(name)));

export interface DockHost {
  /** 当前页面：分区、正在查看的对象、页面里选中的文字。 */
  focus(): FocusInput;
  navigate: Navigate;
  /** 跳转与高亮；人正在操作时跳转返回 deferred。 */
  apply(action: Extract<WorkbenchAction, { action: "navigate" | "highlight" }>, requestedAt?: number): Promise<"applied" | "deferred" | "stale"> | "applied" | "deferred" | "stale";
  clearHighlights(): void;
  latestNotices(): LiveSnapshot | undefined;
  refreshNotices(): void;
  /** 面板开合改变布局。 */
  layout(open: boolean): void;
}

type FocusMode = "auto" | "off" | "pinned";

export class MainDock {
  readonly element: HTMLElement;
  readonly launcher: HTMLButtonElement;
  private scroller = h("div", { class: "dock-scroll" });
  private messages = h("div", { class: "messages dock-messages", role: "log", "aria-label": t("Main conversation") });
  private renderer: WorkbenchRenderer;
  private readonly presentationClient = newRequestId("view");
  private notice = h("div", { role: "status" });
  private chip = h("div", { class: "dock-focus" });
  private personalChip = h("div", { class: "dock-focus", hidden: true });
  private personalContext?: PersonalChatContext;
  private text = autosize(h("textarea", { name: "dock-message", rows: "1", placeholder: t("Ask about what you're looking at…"), "aria-label": t("Message") }));
  private choices = new AnswerChoices(this.text, true);
  private send = h("button", { type: "submit", class: "btn btn-primary btn-small", "aria-label": t("Send") }, icon("send"));
  private stop = h("button", { type: "button", class: "btn btn-small", hidden: true, onclick: () => void this.recovery?.stop() }, icon("stop"), t("Stop"));
  private recovery?: MainChatRecovery;
  private recovering = false;
  private conversation?: string;
  private ready?: Promise<void>;
  private controller?: AbortController;
  private titles = new Map<string, string>();
  private mode: FocusMode = "auto";
  private pinned?: FocusInput;
  private chipGeneration = 0;

  private disposed = false;
  private shown = new Set<string>();
  private noticeCards = new Map<Notice, HTMLElement>();
  private streamedNotices = new Map<string, Notice>();
  /** 正在探索的对象 ID（来自 Hub，定时刷新）。 */
  private exploring = new Set<string>();
  private readonly personalApprovals: PersonalTodoApprovals;

  constructor(private client: Client, private host: DockHost, hub: HubExtras) {
    this.renderer = new WorkbenchRenderer(client, host.navigate, id => this.title(id), () => host.clearHighlights());
    this.personalApprovals = new PersonalTodoApprovals(hub, () => this.host.refreshNotices());
    const collapse = h("button", { type: "button", class: "icon-btn", title: t("Hide the assistant"), "aria-label": t("Hide the assistant"), onclick: () => this.setOpen(false) }, icon("close"));
    const composer = h("form", { class: "dock-composer", onsubmit: (event: Event) => { event.preventDefault(); void this.submit(); } },
      this.chip, this.personalChip, this.choices.element, h("div", { class: "dock-input" }, this.text, this.stop, this.send));
    this.text.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void this.submit(); }
    });
    this.scroller.append(this.messages, this.personalApprovals.element);
    this.element = h("aside", { class: "dock", "aria-label": t("Assistant") },
      h("header", { class: "dock-head" }, icon("assistant"), h("span", { class: "dock-title" }, t("Assistant")), collapse),
      this.renderer.element, this.scroller, this.notice, composer);
    this.launcher = h("button", { type: "button", class: "dock-launcher", title: t("Ask the assistant"), "aria-label": t("Ask the assistant"), onclick: () => this.setOpen(true) }, icon("assistant"));
    // 空间足够时默认并排显示，较窄的视口按需打开抽屉。
    let open = false;
    try { const saved = localStorage.getItem(OPEN_KEY); if (saved !== null) open = saved === "1"; } catch { /* 用默认值 */ }
    try { this.shown = new Set(JSON.parse(sessionStorage.getItem(SHOWN_KEY) ?? "[]") as string[]); } catch { this.shown = new Set(); }
    this.setOpen(open, false);
  }

  openPersonal(context?: PersonalChatContext, label = ""): void {
    this.personalContext = context;
    this.personalChip.hidden = !context;
    clear(this.personalChip, context ? h("button", { type: "button", class: "btn btn-small",
      "aria-label": t("Clear personal chat context"), onclick: () => this.openPersonal() }, label, icon("close")) : null);
    this.setOpen(true);
    this.text.focus();
  }

  private remember(id: string): void {
    this.shown.add(id);
    try { sessionStorage.setItem(SHOWN_KEY, JSON.stringify([...this.shown].slice(-200))); } catch { /* 只影响本次 */ }
  }

  /** 用工作台的同一份快照收起已处理的卡片，并插入新的重要提醒。 */
  notices(snapshot: Pick<LiveSnapshot, "notices" | "attention" | "proposals">): void {
    if (this.disposed) return;
    if (this.personalApprovals.watching) void this.refreshPersonal();
    const attention = settled(snapshot.attention);
    const proposals = settled(snapshot.proposals);
    const pendingTurns = attention && new Set(attention.map(item => "turn:" + item.job));
    const pendingProposals = proposals && new Set(proposals.map(item => "proposal:" + item.id));
    const resolved = (notice: Notice) => {
      if (notice.source === "proposal" && notice.event.startsWith("proposal:")) return pendingProposals?.has(notice.event) === false;
      // A rule-graded important round was created for a specific job that needed human attention.
      if (notice.source === "turn" && notice.graded.by === "rule" && notice.event.startsWith("turn:")) {
        return pendingTurns?.has(notice.event) === false;
      }
      return false;
    };
    for (const [notice, card] of this.noticeCards) {
      if (!resolved(notice)) continue;
      card.remove();
      this.noticeCards.delete(notice);
    }
    if (this.controller || !this.conversation) return;
    // Streamed notices also go through the current pending-state check.
    for (const notice of settled(snapshot.notices) ?? []) this.streamedNotices.set(notice.id, notice);
    const fresh = [...this.streamedNotices.values()]
      .filter(notice => notice.level === "important" && !notice.read && !this.shown.has(notice.id) && !resolved(notice))
      .sort((a, b) => a.created.localeCompare(b.created));
    this.streamedNotices.clear();
    if (!fresh.length) {
      if (!this.messages.childElementCount) this.renderHistory([]);
      return;
    }
    this.messages.querySelector(".dock-empty")?.remove();
    for (const notice of fresh) {
      const card = this.noticeCard(notice);
      this.noticeCards.set(notice, card);
      this.remember(notice.id);
      this.messages.append(card);
    }
    this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  get busy(): boolean { return !!this.controller || this.recovering; }

  checkLatest(): void {
    void this.recovery?.checkLatest(() => !this.disposed && !this.element.hidden && !this.busy &&
      this.scroller.scrollHeight - this.scroller.clientHeight - this.scroller.scrollTop < 160);
  }

  setOpen(open: boolean, remember = true): void {
    this.element.hidden = !open;
    this.launcher.hidden = open;
    this.host.layout(open);
    if (remember) try { localStorage.setItem(OPEN_KEY, open ? "1" : "0"); } catch { /* 只影响本次 */ }
    if (open) {
      this.recovery?.resume();
      void this.start().then(() => this.refreshPersonal());
      this.pageChanged();
      if (remember) this.text.focus();
    }
  }

  private async refreshPersonal(): Promise<void> {
    if (this.disposed || this.element.hidden) return;
    const scrollTop = this.scroller.scrollTop;
    const nearBottom = this.scroller.scrollHeight - scrollTop - this.scroller.clientHeight < 160;
    await this.personalApprovals.refresh();
    if (nearBottom && this.scroller.scrollTop === scrollTop) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  /** 页面变化：去掉焦点的选择只对当时的页面有效；固定的焦点不变。 */
  pageChanged(resetSharing = true): void {
    if (resetSharing && this.mode === "off") this.mode = "auto";
    void this.renderChip();
  }

  dispose(): void { this.disposed = true; this.recovery?.close(); this.renderer.close(); this.personalApprovals.open(); this.controller?.abort(); }

  private start(): Promise<void> {
    return this.ready ??= (async () => {
      try {
        // 主对话不指定 Profile，由 Hub 按账号默认解析，网页与 F18 用同一个模型（ADR 0083）。
        const main = await this.client.assistantMain(newRequestId("main"));
        const page = await this.client.conversationMessages(main.conversation, { include_latest_turn: true });
        if (this.disposed) return;
        this.recovery = new MainChatRecovery(this.client, main.conversation, (saved, recovered, target) => {
          this.renderHistory(saved.messages, saved.next_before ? this.olderMessages(main.conversation, saved.next_before) : undefined);
          if (recovered || this.recovering) {
            this.recovering = target?.status === "running";
            this.setBusy(this.recovering);
            clear(this.notice, this.recovering ? h("p", { class: "muted dock-recovering" }, t("Still working"))
              : target?.status === "unknown" ? this.review()
              : target?.error ? failure(target.error) : null);
            void this.refreshPersonal();
          }
        }, cause => clear(this.notice, failure(errorText(cause), () => this.recovery?.resume())), state => {
          if (state === "unconfirmed") clear(this.notice, this.review());
          if (state === "waiting") clear(this.notice, h("p", { class: "muted" }, t("Saved, awaiting reply")));
        });
        this.recovery.accept(page);
        if (this.recovery.requestId && this.recovery.requestId !== page.latest_turn?.request_id) this.recovery.resume();
        this.conversation = main.conversation;
        this.personalApprovals.open(main.conversation);
        // 工作台的首份快照可能先于历史到达；若还在读取，applyCounts 会把它送来。
        const snapshot = this.host.latestNotices();
        if (snapshot) this.notices(snapshot);
      } catch (cause) {
        this.ready = undefined;
        clear(this.notice, failure(t("Couldn't open the main conversation: {0}", errorText(cause)), () => void this.start()));
      }
    })();
  }

  private historyBubbles(messages: AssistantMessagePage["messages"]): HTMLElement[] {
    return messages.map(message => message.role === "user" ? this.userBubble(message.content) : this.reply(message.content, message.role === "assistant"));
  }

  private renderHistory(messages: AssistantMessagePage["messages"], earlier?: HTMLButtonElement): void {
    const latest = messages.at(-1);
    this.choices.show(questionChoices(latest?.role === "assistant" ? latest.content : undefined));
    clear(this.messages, ...(messages.length ? this.historyBubbles(messages)
      : [h("p", { class: "dock-empty muted" }, t("Ask about what you're looking at…"))]));
    if (earlier) this.messages.prepend(earlier);
    this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  private olderMessages(conversation: string, before: string): HTMLButtonElement {
    const button = h("button", { type: "button", class: "btn btn-small" }, t("Load earlier messages"));
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true;
      try {
        const page = await this.client.conversationMessages(conversation, { before });
        if (this.disposed) return;
        const height = this.scroller.scrollHeight, top = this.scroller.scrollTop;
        const nodes = this.historyBubbles(page.messages);
        if (page.next_before) nodes.unshift(this.olderMessages(conversation, page.next_before));
        button.replaceWith(...nodes);
        this.scroller.scrollTop = top + this.scroller.scrollHeight - height;
      } catch (cause) {
        if (!this.disposed) toast(errorText(cause), "error");
      } finally { button.disabled = false; }
    });
    return button;
  }

  private userBubble(text: string): HTMLElement {
    const body = h("div", { class: "msg-user markdown" }); body.innerHTML = renderMarkdown(text); return body;
  }
  private reply(text: string, assistant: boolean): HTMLElement {
    const body = h("div", { class: "markdown" }); body.innerHTML = renderMarkdown(text);
    hydrateResourceCards(body, this.client, this.host.navigate);
    return h("div", { class: "msg-assistant dock-reply" }, body, assistant && !!text.trim() && lensButton(this.client, text));
  }

  /** 当前要发送的焦点输入；去掉时不发送。 */
  private focusInput(): FocusInput | undefined {
    if (this.mode === "off") return undefined;
    if (this.mode === "pinned" && this.pinned) return this.pinned;
    return this.host.focus();
  }

  private async title(id: string): Promise<string | undefined> {
    const known = this.titles.get(id);
    if (known) return known;
    try {
      const summary = await this.client.resource(id);
      if (summary.status !== "visible") return undefined;
      this.titles.set(id, summary.title);
      return summary.title;
    } catch { return undefined; }
  }

  private async renderChip(): Promise<void> {
    const generation = ++this.chipGeneration;
    const input = this.focusInput();
    if (this.mode === "off") {
      clear(this.chip, h("span", { class: "muted" }, t("Not sharing this page")),
        h("button", { type: "button", class: "chip-btn", onclick: () => { this.mode = "auto"; void this.renderChip(); } }, t("Share again")));
      return;
    }
    if (!input?.id && !input?.selection) { clear(this.chip); return; }
    const label = input.label ?? (input.id ? await this.title(input.id) ?? input.id : t("Selected text"));
    if (this.disposed || generation !== this.chipGeneration) return;
    const pinned = this.mode === "pinned";
    const target = input.id && EXPLORABLE.test(input.id) ? input.id : undefined;
    const explore = target && (this.exploring.has(target)
      ? h("span", { class: "chip-state" }, icon("clock"), t("Exploring…"))
      : h("button", { type: "button", class: "chip-btn", title: t("Have the assistant look into this in the background and report back"),
        onclick: () => void this.explore(target) }, t("Explore for me")));
    clear(this.chip,
      h("span", { class: "focus-label", title: t("The assistant sees this page with your next message") }, icon(pinned ? "lock" : "file"), h("span", { class: "focus-label-text" }, label)),
      h("button", { type: "button", class: "chip-btn", "aria-pressed": String(pinned), title: pinned ? t("Unpin") : t("Keep this as context while you move around"),
        onclick: () => { if (pinned) { this.mode = "auto"; this.pinned = undefined; } else { this.mode = "pinned"; this.pinned = this.host.focus(); } void this.renderChip(); } },
        pinned ? t("Unpin") : t("Pin")),
      h("button", { type: "button", class: "chip-btn", "aria-label": t("Don't share this page"), title: t("Don't share this page"),
        onclick: () => { this.mode = "off"; this.pinned = undefined; void this.renderChip(); } }, icon("close")),
      explore);
  }

  /** 提前探索（ADR 0059 第 5 节，A1-9）：只读、有预算，结果写成 AI 笔记，完成后在待处理里提醒。 */
  private async explore(target: string): Promise<void> {
    const ref = refOf(target);
    if (!ref) return;
    try {
      await this.client.explorationCommand({ op: "start", request_id: newRequestId("explore"), target: ref });
      this.exploring.add(target);
      toast(t("Exploring in the background. You'll find the result under To look at on Today."));
    } catch (cause) { toast(errorText(cause), "error"); }
    void this.renderChip();
  }

  /** 刷新正在探索的对象（工作台定时调用）。 */
  async refreshExplorations(): Promise<void> {
    try {
      const list = await this.client.explorations({ active: true, limit: 50 });
      const next = new Set(list.explorations.map(value => value.target.id));
      const changed = next.size !== this.exploring.size || [...next].some(id => !this.exploring.has(id));
      this.exploring = next;
      if (changed) void this.renderChip();
    } catch { /* 下次再试 */ }
  }

  private async submit(): Promise<void> {
    const message = this.text.value;
    if (!message.trim() || this.busy) return;
    const origin = { requestedAt: Date.now(), page: this.host.focus() };
    const input = this.focusInput();
    const focus = input && buildFocus({ ...input, ...(input.id ? { label: input.label ?? this.titles.get(input.id) } : {}) });
    const personal = this.personalContext;
    await this.start();
    if (!this.conversation || this.busy) return;
    const request: AssistantChatRequest = { request_id: newRequestId("chat"), conversation: this.conversation, message, keep_running: true, workbench_passages: true, workbench_receipts: true,
      ...(focus ? { focus } : {}), ...personal };
    if (personal && personal === this.personalContext) {
      this.personalContext = undefined;
      this.personalChip.hidden = true;
      clear(this.personalChip);
    }
    this.text.value = ""; this.text.dispatchEvent(new Event("input"));
    clear(this.notice);
    this.messages.querySelector(".dock-empty")?.remove();
    const content = h("div", { class: "markdown stream-text streaming" });
    const extras = h("div", { class: "msg-tools", role: "status" });
    const approvals = h("div", { class: "chat-todo-approvals" });
    const block = h("div", { class: "msg-assistant dock-reply" }, extras, content, approvals);
    this.messages.append(this.userBubble(message), block);
    this.scroller.scrollTop = this.scroller.scrollHeight;
    const controller = this.controller = new AbortController();
    this.recovery?.begin(request.request_id, controller);
    this.setBusy(true);
    let terminal = false;
    let streamed = "", started = false, noticesChanged = false;
    let reply = "";
    const tools = new Map<string, HTMLElement>();
    try {
      for await (const event of this.client.assistantEvents(request, controller.signal)) {
        if (this.disposed || controller.signal.aborted) return;
        terminal = event.type === "result";
        const nearBottom = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 160;
        started = true;
        if (event.type === "token") { streamed += event.delta; content.innerHTML = renderMarkdown(streamed); }
        else if (event.type === "tool") {
          if (event.tool.name.startsWith("personal_")) continue;
          // 展示动作的效果就在页面上，不再列成工具调用；失败时说一句（ADR 0060 第 2 节）。
          if (WORKBENCH_TOOL_NAMES.has(event.tool.name)) {
            if (event.tool.status === "failed" && !tools.has(event.tool.id)) {
              const note = h("p", { class: "muted dock-tool-note" }, t("Couldn't show that on the page."));
              extras.append(note); tools.set(event.tool.id, note);
            }
            continue;
          }
          const view = toolCallView(event.tool, this.client, this.host.navigate);
          const previous = tools.get(event.tool.id);
          if (previous) previous.replaceWith(view); else extras.append(view);
          tools.set(event.tool.id, view);
        }
        else if (event.type === "personal") {
          if (!this.personalApprovals.receive(event.receipt, approvals)) {
            extras.append(h("p", {}, h("button", { type: "button", class: "btn btn-small", onclick: () => void this.host.navigate("personal") },
              personalReceiptLabel(event.receipt))));
          }
        }
        else if (event.type === "topic") void this.topic(event.anchors, block);
        else if (event.type === "notice") {
          this.streamedNotices.set(event.notice.id, event.notice);
          noticesChanged = true;
        }
        else if (event.type === "ui") {
          const conversation = request.conversation!;
          const report = (outcome: WorkbenchPresentation) => {
            if (this.disposed) return;
            const observed = outcome === "presented" && document.visibilityState !== "visible" ? "deferred" : outcome;
            void this.client.recordPresentation(conversation, { tool: event.tool, turn: event.turn,
              client: this.presentationClient, outcome: observed }).catch(() => {});
          };
          void this.act(event.action, extras, origin, report).then(report, () => report("stale"));
        }
        else if (event.type === "result") {
          // 以保存的最终回复为准：模型没有逐字输出（或只在工具调用后才回复）时也能显示出来。
          const replies = event.messages.filter(message => message.role === "assistant" && message.content.trim());
          const final = replies.map(message => message.content).join("\n\n");
          if (final && final !== streamed) { streamed = final; content.innerHTML = renderMarkdown(final); }
          reply = replies.at(-1)?.content ?? "";
          if (final) block.append(lensButton(this.client, final));
        }
        else if (event.type === "error") break;
        if (nearBottom) this.scroller.scrollTop = this.scroller.scrollHeight;
      }
    } catch (cause) {
      if (this.disposed || controller.signal.aborted) return;
      if (streamInterrupted(cause)) return;
      if (!started && refusedBeforeStart(cause)) {
        terminal = true;
        if (!this.text.value) {
          this.text.value = message;
          this.text.dispatchEvent(new Event("input"));
        }
        block.remove();
        this.messages.lastElementChild?.remove();
      }
      clear(this.notice, failure(errorText(cause)));
    } finally {
      if (!this.disposed) hydrateResourceCards(content, this.client, this.host.navigate);
      content.classList.remove("streaming");
      if (!streamed && !content.childElementCount) content.remove();
      this.controller = undefined; this.setBusy(false);
      this.recovery?.finish(controller, terminal);
      if (started && !this.disposed) this.choices.show(questionChoices(reply));
      if (started && !this.disposed) void this.refreshPersonal();
      if (noticesChanged && !this.disposed) this.host.refreshNotices();
    }
  }

  private review() {
    return h("div", { class:"notice" }, t("Check the operation before repeating it."),
      h("button", { type:"button", class:"btn btn-small", onclick:() => this.host.navigate("assistant", this.conversation) }, t("View record")));
  }

  private setBusy(busy: boolean): void {
    this.send.hidden = busy; this.stop.hidden = !busy; this.text.disabled = false;
    this.choices.element.inert = busy;
  }

  /** 话题切换的分隔线（ADR 0059 第 1 节）；名称没有带标签时补读标题。 */
  private async topic(anchors: readonly ResourceRef[], block: HTMLElement): Promise<void> {
    const line = h("div", { class: "topic-divider", role: "separator" }, h("span", {}, t("Topic: {0}", anchorLabels(anchors).join(t(", ")))));
    block.before(line);
    const titles = new Map<string, string>();
    await Promise.all(anchors.filter(ref => !ref.label).map(async ref => { const title = await this.title(ref.id); if (title) titles.set(ref.id, title); }));
    if (titles.size) clear(line, h("span", {}, t("Topic: {0}", anchorLabels(anchors, titles).join(t(", ")))));
  }

  private noticeCard(notice: Notice): HTMLElement {
    const open = notice.subject && h("button", { type: "button", class: "btn btn-quiet btn-small",
      onclick: () => void openResource(this.client, this.host.navigate, notice.subject!.id) }, t("Open"));
    const summary = notice.summary && h("p", { class: "muted" }, noticePreview(notice.summary, 300));
    return h("article", { class: `dock-notice level-${notice.level}` }, icon("bell"),
      h("div", {}, h("strong", {}, noticeTitle(notice)), summary), open);
  }

  /** 执行一个展示动作。面板在这里画；跳转与高亮交给工作台。 */
  private async act(action: WorkbenchAction, where: HTMLElement, origin: { requestedAt: number; page: FocusInput },
    report: (outcome: WorkbenchPresentation) => void): Promise<WorkbenchPresentation> {
    if (action.action === "show") {
      const result = await this.renderer.show(action.panel);
      return this.element.hidden ? "deferred" : result;
    }
    if (action.action === "clear") { this.renderer.close(); return "presented"; }
    if (action.action === "desk_place" || action.action === "desk_annotate") return "deferred";
    const current = this.host.focus();
    if (action.action === "navigate" && current.section === action.section && current.id === action.target?.id) return "presented";
    const moved = action.action === "navigate" && origin && (current.section !== origin.page.section || current.id !== origin.page.id);
    const outcome = moved ? "deferred" : await this.host.apply(action, origin?.requestedAt);
    if (outcome === "applied" && action.action === "navigate") this.renderer.close();
    if (outcome === "deferred" && action.action === "navigate") {
      const [section, id] = navigateRoute(action);
      where.append(h("button", { type: "button", class: "btn btn-small take-me", onclick: (event: Event) => {
        (event.currentTarget as HTMLElement).remove();
        void Promise.resolve(this.host.navigate(section as Section, id)).then(() => {
          const page = this.host.focus();
          report(page.section === section && (!id || page.id === id) ? "presented" : "deferred");
        });
      } }, icon("route"), t("Take me there")));
    }
    return outcome === "applied" ? "presented" : outcome;
  }

}
