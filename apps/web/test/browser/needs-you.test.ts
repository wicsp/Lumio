import { afterEach, beforeEach, expect, test } from "bun:test";
import { ExecutionOverview, Job, JobAttention, NativeAction, NativeApproval, Notice, NoticeCommand, NoticeList, NoticeListArgs, Proposal, WorkAttention, WorkCommandRequest, WorkTask } from "@lumio/schema";
import { attentionCard, type AttentionContext } from "../../src/client/attention-card.ts";
import { questionChoices } from "../../src/client/answer-choices.ts";
import { LiveData } from "../../src/client/live-data.ts";
import { ApiClientError } from "@lumio/api-client";
import { setLang } from "../../src/client/i18n.ts";
import { ExecutionPane } from "../../src/client/panes/execution.ts";
import { needsYouCount, OverviewPane } from "../../src/client/panes/overview.ts";
import { MainDock } from "../../src/client/main-dock.ts";
import { NativeSessionPanel } from "../../src/client/native-session.ts";
import { PersonalTodoApprovals } from "../../src/client/personal-todo-approvals.ts";
import { WorkbenchView } from "../../src/client/views/workbench.ts";

class ElementStub extends EventTarget {
  children: (ElementStub | string)[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  parent?: ElementStub;
  className = "";
  classList = {
    add: (value: string) => { if (!this.className.split(" ").includes(value)) this.className += " " + value; },
    remove: (value: string) => { this.className = this.className.split(" ").filter(item => item !== value).join(" "); },
  };
  style = {};
  innerHTML = "";
  value = "";
  hidden = false;
  disabled = false;
  checked = false;
  constructor(readonly tag: string) { super(); }
  setAttribute(key: string, value: string): void {
    this.attrs[key] = value;
    if (key === "disabled") this.disabled = true;
    if (key === "checked") this.checked = true;
    if (key === "data-pad-row") this.dataset.padRow = value;
  }
  removeAttribute(key: string): void { delete this.attrs[key]; }
  hasAttribute(key: string): boolean { return key in this.attrs; }
  toggleAttribute(key: string, on: boolean): void { if (on) this.attrs[key] = ""; else delete this.attrs[key]; }
  append(...children: (ElementStub | string)[]): void {
    for (const child of children) { if (child instanceof ElementStub) child.parent = this; this.children.push(child); }
  }
  replaceChildren(): void { this.children = []; }
  replaceWith(...nodes: ElementStub[]): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    this.parent.children.splice(index, 1, ...nodes);
    for (const node of nodes) node.parent = this.parent;
  }
  contains(node: ElementStub): boolean { return node === this || this.children.some(child => child instanceof ElementStub && child.contains(node)); }
  querySelectorAll(selector: string): ElementStub[] {
    if (selector !== "button:enabled, input:enabled" && selector !== "button") return [];
    const matches = (child: ElementStub) => selector === "button" ? child.tag === "button" : ["button", "input"].includes(child.tag) && !child.disabled;
    return this.children.flatMap(child => child instanceof ElementStub
      ? [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)] : []);
  }
  querySelector(selector: string): ElementStub | undefined {
    return this.find(node => selector.split(", ").some(part => {
      if (part.startsWith(".")) return node.className.split(" ").includes(part.slice(1));
      if (part === "[data-menu-open]") return node.hasAttribute("data-menu-open");
      if (part === "[aria-busy=true]") return node.attrs["aria-busy"] === "true";
      return false;
    }));
  }
  closest(selector: string): ElementStub | undefined {
    if (selector === "[hidden]" && this.hidden || selector === "[data-pad-row]" && this.dataset.padRow) return this;
    return this.parent?.closest(selector);
  }
  focus(): void { Object.defineProperty(document, "activeElement", { configurable: true, value: this }); }
  remove(): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = undefined;
  }
  get childElementCount(): number { return this.children.filter(child => child instanceof ElementStub).length; }
  get lastChild(): ElementStub | string | undefined { return this.children.at(-1); }
  // Not connected: the shared toast host must not stay attached to this file's stub body for later test files.
  isConnected = false;
  click(): void { this.dispatchEvent(new Event("click")); }
  find(match: (node: ElementStub) => boolean): ElementStub | undefined {
    if (match(this)) return this;
    for (const child of this.children) if (child instanceof ElementStub) { const found = child.find(match); if (found) return found; }
  }
  get textContent(): string { return this.children.map(child => typeof child === "string" ? child : child.textContent).join(""); }
  set textContent(value: string) { this.children = [value]; }
}

let restore: () => void;
beforeEach(() => {
  const keys = ["document", "Node", "requestAnimationFrame", "MutationObserver"];
  const descriptors = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const doc = { body: new ElementStub("body"), createElement: (tag: string) => new ElementStub(tag), createElementNS: (_ns: string, tag: string) => new ElementStub(tag) };
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  Object.defineProperty(globalThis, "Node", { configurable: true, value: ElementStub });
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 0 });
  Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: class { observe() {} disconnect() {} } });
  restore = () => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  setLang("en", false);
});
afterEach(() => restore());

const emptyOverview = async () => ({ activity: [], execution_count: 0, activity_live_count: 0, standalone_attention: { total: 0, items: [] } });
const suffix = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const task = { id: `task_${suffix}`, revision: 4, outcome: "open", turn: { holder: "human", reason: "failed", round: 2, job: `job_${suffix}`, since: "2026-11-17T00:00:00Z" } };
const longSummary = "Synthetic summary line.\n\n## Details\n\nMore synthetic detail.";
const item = (patch: Record<string, unknown> = {}) => WorkAttention.parse({ task: task.id, job: `job_${suffix}`, title: "Synthetic task",
  kind: "review", round: 2, since: "2026-11-17T00:00:00Z", agent: "codex@fixture", summary: longSummary, ...patch });
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const button = (root: ElementStub, name: string) => root.find(node => node.tag === "button" && (node.attrs["aria-label"] ?? node.textContent) === name);

test("closing yes/no questions and explicit A/B lists yield choices", () => {
  expect(questionChoices("选择哪个方案？\r\n\r\n- **A.** 是\r\n- B、否")).toEqual([{ label: "A. 是" }, { label: "B. 否" }]);
  expect(questionChoices("Which one?\n- **A. First**\n- B. **Second**")).toEqual([{ label: "A. First" }, { label: "B. Second" }]);
  expect(questionChoices("A. First\nB. Second\n\nWhat would you choose?")).toEqual([]);
  expect(questionChoices("Which one?\nA. First\nC. Third")).toEqual([]);
  expect(questionChoices("~~~md\nWhich one?\nA. First\nB. Second")).toEqual([]);
  expect(questionChoices("Pick a plan?")).toEqual([]);
  expect(questionChoices("Would you prefer A or B?")).toEqual([]);
  expect(questionChoices("要在这里还是在 Mio 部署吗？")).toEqual([]);
  expect(questionChoices("Would you like to continue?")).toEqual([{ label: "Yes" }, { label: "No" }]);
  expect(questionChoices("You can choose.\n```\nWould you like to continue?")).toEqual([]);
  setLang("zh", false);
  expect(questionChoices("你同意部署吗？")).toEqual([{ label: "是" }, { label: "否" }]);
  expect(questionChoices("你是否同意部署？")).toEqual([{ label: "是" }, { label: "否" }]);
});

test("native choices are editable drafts until Send, and a failed send keeps the draft", async () => {
  const requests: NativeAction[] = [];
  const approval = NativeApproval.parse({ id: "synthetic-question", instance: "synthetic-instance", method: "input", description: "",
    created: "2026-11-17T00:00:00Z", expires: "2026-11-17T00:05:00Z", questions: [
      { id: "choice", header: "Decision", question: "Should we continue?", options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }] },
      { id: "details", header: "Details", question: "Anything to add?" },
    ] });
  const approvals = new ElementStub("div");
  const panel = Object.assign(Object.create(NativeSessionPanel.prototype), { approvals, id: "synthetic-session",
    client: { async nativeAction(_id: string, action: NativeAction) {
      requests.push(NativeAction.parse(action));
      if (requests.length === 1) throw new Error("Synthetic temporary failure");
    } },
  }) as { approvalCard(approval: NativeApproval): ElementStub };
  const card = panel.approvalCard(approval);
  approvals.append(card);
  const form = card.find(node => node.tag === "form")!;
  const yes = button(card, "YesContinue")!, no = button(card, "NoStop")!, send = button(card, "Send")!;
  const details = card.find(node => node.attrs["aria-label"] === "Anything to add?")!;
  expect(send.disabled).toBe(true);
  yes.click();
  no.click();
  expect(yes.attrs["aria-pressed"]).toBe("false");
  expect(no.attrs["aria-pressed"]).toBe("true");
  expect(requests).toHaveLength(0);
  expect(send.disabled).toBe(true);
  details.value = "After review";
  form.dispatchEvent(new Event("input"));
  expect(send.disabled).toBe(false);
  form.dispatchEvent(new Event("submit"));
  await settle();
  expect(requests).toEqual([{ action: "approval", approval: approval.id, instance: approval.instance, accept: true,
    answers: { choice: ["No"], details: ["After review"] } }]);
  expect(send.disabled).toBe(false);
  expect(no.attrs["aria-pressed"]).toBe("true");
  form.dispatchEvent(new Event("submit"));
  await settle();
  expect(requests).toEqual([requests[0]!, requests[0]!]);
});

test("loading older dock history prepends messages once and preserves the latest bubbles and reading position", async () => {
  const messages = new ElementStub("div"), latest = new ElementStub("div");
  const cursors: string[] = [];
  const dock = Object.assign(Object.create(MainDock.prototype), {
    client: { conversationMessages: async (_id: string, query: { before: string }) => {
      cursors.push(query.before);
      return { messages: [{ role: "user", content: query.before }], ...(query.before === "middle" ? { next_before: "oldest" } : {}) };
    } },
    userBubble: (text: string) => { const node = new ElementStub("div"); node.textContent = text; return node; },
    scroller: { scrollTop: 10, get scrollHeight() { return messages.childElementCount * 30; } },
  }) as { scroller: { scrollTop: number }; olderMessages(id: string, before: string): ElementStub };
  const load = dock.olderMessages("conversation", "middle");
  messages.append(load, latest);
  load.click(); load.click(); await settle();
  expect(cursors).toEqual(["middle"]);
  expect(dock.scroller.scrollTop).toBe(40);
  button(messages, "Load earlier messages")!.click(); await settle();
  expect(cursors).toEqual(["middle", "oldest"]);
  expect(messages.textContent).toBe("oldestmiddle");
  expect(messages.children.at(-1)).toBe(latest);
  expect(button(messages, "Load earlier messages")).toBeUndefined();
});

function context(extra: Partial<AttentionContext> = {}, record = task) {
  const commands: unknown[] = [];
  let changed = 0;
  const ctx = {
    client: { job: async () => ({ status: "succeeded", result: { report: "SYNTHETIC FULL REPORT" } }), workTask: async () => ({ task: record }),
      workCommand: async (command: unknown) => { commands.push(command); return { kind: "job" }; } },
    hub: {}, navigate() {}, changed: () => { changed++; }, ...extra,
  } as unknown as AttentionContext;
  return { ctx, commands, changed: () => changed };
}

test("task review distinguishes the currently running Hub from the worktree and reported validation", async () => {
  const { ctx } = context();
  ctx.hub.health = async () => ({ ok: true, version: "fixture-mio.e2e1234" });
  ctx.client.job = async () => ({
    status: "done", result: {
      git: { after: { commit: "a".repeat(40), dirty: false } },
      report: "Ready for review.\n\n## Validation\n\nSynthetic browser check.\n\n### 待验收\n\nSynthetic device check.",
    },
  }) as Job;
  const card = attentionCard(item(), ctx, "task") as unknown as ElementStub;
  await settle();
  const evidence = card.find(node => node.tag === "details" && node.textContent.includes("Verification evidence"))!;
  expect(evidence.hidden).toBe(false);
  expect(evidence.textContent).toContain("Current Hub versionfixture-mio.e2e1234");
  expect(evidence.textContent).toContain("Task worktree commit" + "a".repeat(40));
  expect(evidence.textContent).toContain("Agent-reported validation");
  expect(evidence.textContent).toContain("Still needs review");
});

test("Today chooses an answer without dispatching, keeps notes, and sends once on submit", async () => {
  const { ctx, commands } = context({}, { ...task, turn: { ...task.turn, reason: "answer" } });
  const card = attentionCard(item({ kind: "question", question: "Ship the draft?\nA. Yes\nB. No" }), ctx) as unknown as ElementStub;
  const text = card.find(node => node.tag === "textarea")!;
  text.value = "Keep the formatting.";
  button(card, "B. No")!.click();
  button(card, "A. Yes")!.click();
  expect(text.value).toBe("A. Yes\nKeep the formatting.");
  expect(commands).toHaveLength(0);
  card.find(node => node.tag === "form")!.dispatchEvent(new Event("submit"));
  await settle();
  expect(commands).toHaveLength(1);
  expect(WorkCommandRequest.parse(commands[0]).operation).toMatchObject({ op: "work.task.dispatch", args: { comment: "A. Yes\nKeep the formatting." } });
});

test("a Git authorization names the scope, previews permissions, and shows expiring grants", async () => {
  const record = { ...task, grants: { secrets: ["checks"] }, turn: { ...task.turn, reason: "answer" } };
  const { ctx, commands } = context({}, record);
  ctx.client.job = async () => ({
    spec: { run: { kind: "agent", engine: "codex", permissions: { access: "full", git: true } } },
    status: "waiting_for_human", result: { permission: { git: true }, report: "Commit my changes." },
  }) as Awaited<ReturnType<typeof ctx.client.job>>;
  ctx.client.runtimes = async () => [];
  const card = attentionCard(item({ kind: "question" }), ctx) as unknown as ElementStub;
  await settle();
  expect(card.textContent).toContain("Reason given by the agent");
  expect(card.find(node => node.innerHTML.includes("Commit my changes."))).toBeDefined();
  expect(card.textContent).toContain("Continuing authorizationTask authorization");
  expect(card.textContent).toContain("Permissions after approvalEdit the working directory · Write repository Git metadata · Use the secret “checks”");
  expect(card.textContent).toContain("Ends with round 2Full access without a sandbox");
  const git = card.find(node => node.attrs.name === "grant-git")!;
  git.checked = false;
  git.dispatchEvent(new Event("change"));
  expect(card.textContent).toContain("Permissions after approvalEdit the working directory · Git writes not granted");
  git.checked = true;
  git.dispatchEvent(new Event("change"));
  const scope = card.find(node => node.attrs.name === "grant-scope")!;
  scope.value = "task";
  card.find(node => node.tag === "form")!.dispatchEvent(new Event("submit"));
  await settle();
  expect(commands.map(command => WorkCommandRequest.parse(command).operation)).toEqual([{
    op: "work.task.grant", args: { task: task.id, expected_revision: task.revision, permissions: { git: true }, scope: "task" },
  }]);
});

test("Today shows the opening of a long report and expands the full report in place, keeping the actions below it", async () => {
  const expanded = new Set<string>();
  const { ctx } = context({ expanded });
  const card = attentionCard(item(), ctx, "today") as unknown as ElementStub;
  expect(card.find(node => node.innerHTML.includes("Synthetic summary line."))).toBeDefined();
  expect(button(card, "Accept and complete task")).toBeDefined();
  button(card, "Read full report")!.click();
  await settle();
  expect(card.find(node => node.innerHTML.includes("SYNTHETIC FULL REPORT"))).toBeDefined();
  expect(expanded.has(`${task.id}:2`)).toBe(true);
  expect(button(card, "Show less")).toBeDefined();
  // A refresh redraws the card; it stays expanded.
  const again = attentionCard(item(), ctx, "today") as unknown as ElementStub;
  await settle();
  expect(again.find(node => node.innerHTML.includes("SYNTHETIC FULL REPORT"))).toBeDefined();
});

test("a one-paragraph report has no expand control; a checkpoint whose summary is its prompt offers the round's report instead", () => {
  const checkpoint = attentionCard(item({ stage: "merge", prompt: "Synthetic: merge it?", summary: "Synthetic: merge it?" }), context({ expanded: new Set() }).ctx, "today") as unknown as ElementStub;
  expect(checkpoint.find(node => node.className === "attn-summary markdown")).toBeUndefined();
  expect(button(checkpoint, "Read full report")).toBeDefined();
  const card = attentionCard(item({ summary: "Done." }), context({ expanded: new Set() }).ctx, "today") as unknown as ElementStub;
  expect(button(card, "Read full report")).toBeUndefined();
});

test("in task detail the full report is in the card and the decisions are in the docked bar next to the discussion box", async () => {
  const bar = new ElementStub("div");
  const replies: string[] = [];
  const { ctx } = context({ docked: { bar: bar as unknown as HTMLElement, reply: kind => { replies.push(kind); } } });
  const card = attentionCard(item(), ctx, "task") as unknown as ElementStub;
  await settle();
  expect(card.find(node => node.innerHTML.includes("SYNTHETIC FULL REPORT"))).toBeDefined();
  expect(button(card, "Accept and complete task")).toBeUndefined();
  expect(button(bar, "Accept and complete task")?.find(node => node.className === "compact-label")?.textContent).toBe("Complete task");
  expect(bar.textContent).toContain("Ready for your review");
  const feedback = button(bar, "Add feedback and continue")!;
  expect(feedback.find(node => node.className === "compact-label")?.textContent).toBe("Add feedback");
  expect(button(bar, "I'll handle it")).toBeDefined();
  feedback.click();
  expect(replies).toEqual(["review"]);
});

test("a docked failed round retries with the same agent in one click and clears the bar", async () => {
  const bar = new ElementStub("div");
  const { ctx, commands, changed } = context({ docked: { bar: bar as unknown as HTMLElement, reply() {} } });
  attentionCard(item({ kind: "failed", summary: "Synthetic failure" }), ctx, "task");
  button(bar, "Retry")!.click();
  await settle();
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ operation: { op: "work.task.dispatch", args: { task: task.id, to: "codex@fixture", expected_revision: 4 } } });
  expect(bar.children).toHaveLength(0);
  expect(changed()).toBe(1);
});

test("a checkpoint shows what was delivered together with the question it asks", () => {
  const card = attentionCard(item({ stage: "merge", prompt: "Synthetic: merge it?", summary: "Synthetic delivery" }), context({ expanded: new Set() }).ctx, "today") as unknown as ElementStub;
  expect(card.find(node => node.innerHTML.includes("Synthetic delivery"))).toBeDefined();
  expect(card.find(node => node.innerHTML.includes("merge it?"))).toBeDefined();
  expect(button(card, "Continue")).toBeDefined();
});

test("live data merges concurrent reads, reuses fresh results and refetches after a change", async () => {
  let reads = 0, now = 1000;
  const client = { workTasks: async () => { reads++; return []; }, executionOverview: emptyOverview, proposals: async () => [],
    notices: async () => ({ notices: [] }), jobAttention: async () => [] };
  const live = new LiveData(client as never, { attention: async () => [] }, () => now);
  await Promise.all([live.get(), live.get(), live.get()]);
  expect(reads).toBe(1);
  now += 1500; await live.get(2000); expect(reads).toBe(1);
  await live.get(); expect(reads).toBe(2);
  now += 1;
  const before = live.get();
  live.invalidate();
  await Promise.all([before, live.get()]);
  expect(reads).toBe(4);
});

test.each(["snapshot", "history"])("opening the main dock preserves notices with one shared read when %s arrives first", async first => {
  const notice = Notice.parse({ id: `ntc_${suffix}`, owner: `act_${suffix}`, source: "watchdog", event: "fixture:ready",
    title: "Watchdog report", findings: [], level: "important", graded: { by: "rule" }, created: "2026-11-17T00:00:00Z" });
  let reads = 0;
  const live = new LiveData({
    workTasks: async () => [], executionOverview: emptyOverview, proposals: async () => [],
    notices: async () => { reads++; return { notices: [notice], unread: 1 }; }, jobAttention: async () => [],
  }, { attention: async () => [] });
  const messages = new ElementStub("div");
  const dock = Object.assign(Object.create(MainDock.prototype), {
    messages, scroller: {}, shown: new Set(), noticeCards: new Map(), streamedNotices: new Map(),
    personalApprovals: new PersonalTodoApprovals({}, () => {}),
    client: { assistantMain: async () => ({ conversation: "synthetic" }), conversationMessages: async () => ({ messages: [] }) },
    host: { latestNotices: () => live.latest, refreshNotices: () => { live.invalidate(); void live.get(); } },
    renderHistory: () => messages.append(new ElementStub("div")),
  }) as { start(): Promise<void>; notices: MainDock["notices"] };
  if (first === "history") await dock.start();
  dock.notices(await live.get());
  if (first === "snapshot") await dock.start();
  expect(reads).toBe(1);
  expect(messages.childElementCount).toBe(2);
  expect(messages.textContent).toContain(notice.title);
});

test("workbench refresh removes handled round and approval reminders from the dock without replacing chat", async () => {
  const otherSuffix = suffix.slice(0, -1) + "1";
  const owner = `act_${suffix}`;
  const round = item({ kind: "question" });
  const otherRound = item({ kind: "question", task: `task_${otherSuffix}`, job: `job_${otherSuffix}` });
  const approval = Proposal.parse({ id: `prop_${suffix}`, status: "pending", author: owner, created: round.since, reason: "Synthetic approval",
    operation: { op: "exec.privileged", args: { runtime: owner, job: round.job, argv: ["/fixture/program"] } } });
  const notices = [
    { source: "turn", event: `turn:${round.job}`, title: "Round waiting for an answer" },
    { source: "turn", event: `turn:${otherRound.job}`, title: "Other round asking for permission" },
    { source: "proposal", event: `proposal:${approval.id}`, title: "Pending approval" },
    { source: "watchdog", event: "watchdog:fixture", title: "Watchdog report", findings: [],
      graded: { by: "gate", model: "fixture", confidence: 0.9 } },
  ].map((notice, index) => Notice.parse({ id: `ntc_${suffix.slice(0, -1)}${index}`, owner, level: "important",
    graded: { by: "rule" }, created: round.since, ...notice }));
  let attention = [round, otherRound], proposals = [approval], offline = false;
  const live = new LiveData({
    workTasks: async () => [], executionOverview: emptyOverview, proposals: async () => proposals,
    notices: async () => ({ notices, unread: notices.length }), jobAttention: async () => [],
  }, { attention: async () => {
    if (offline) throw new Error("Fixture attention request failed");
    return attention;
  } });
  const messages = new ElementStub("div");
  const chat = new ElementStub("div");
  messages.append(chat);
  const dock = Object.assign(Object.create(MainDock.prototype), {
    conversation: "synthetic", messages, scroller: {}, shown: new Set(), noticeCards: new Map(), streamedNotices: new Map(),
    personalApprovals: new PersonalTodoApprovals({}, () => {}),
  }) as MainDock;
  const counts = new Map(["work", "inbox", "approvals", "execution", "overview"].map(key => [key, {
    textContent: "", classList: { toggle() {} },
  }]));
  const view = Object.assign(Object.create(WorkbenchView.prototype), {
    live, dock, counts, current: {}, applyNotices() {},
  }) as { refreshCounts(): Promise<void> };

  await view.refreshCounts();
  expect(messages.children).toHaveLength(5);
  const [originalChat, firstCard, secondCard, approvalCard, watchdog] = messages.children as ElementStub[];
  expect(originalChat).toBe(chat);
  expect((firstCard as ElementStub).textContent).toContain(notices[0]!.title);
  expect((secondCard as ElementStub).textContent).toContain(notices[1]!.title);
  expect((approvalCard as ElementStub).textContent).toContain(notices[2]!.title);

  // Successful mutations invalidate the shared snapshot. The old notices can still be unread on the Hub.
  attention = [otherRound]; proposals = []; offline = true; live.invalidate();
  await view.refreshCounts();
  expect(messages.children).toEqual([chat, firstCard!, secondCard!, watchdog!]);

  // Reconcile removals even if the assistant is currently streaming a reply.
  Object.assign(dock, { controller: new AbortController() });
  offline = false; live.invalidate();
  await view.refreshCounts();
  expect(messages.children).toEqual([chat, secondCard!, watchdog!]);

  Object.assign(dock, { controller: undefined });
  attention = []; live.invalidate();
  await view.refreshCounts();
  expect(messages.children).toEqual([chat, watchdog!]);
});

test("Today shows the full agent activity summary in Hub order and opens each run", async () => {
  const activity = ["running", "queued", "done", "done", "done"].map((status, i) => ({
    id: "job_" + String(i + 1).padStart(26, "0"), status, created: "2026-11-17T00:00:00Z",
    label: `Synthetic run ${i + 1}`,
  }));
  const summary = ExecutionOverview.parse({
    activity, activity_live_count: 2, execution_count: 2, standalone_attention: { total: 0, items: [] },
  });
  const client = {
    workTasks: async () => [], workProjects: async () => [], executionOverview: async () => summary,
    proposals: async () => [], notices: async () => ({ notices: [] }), jobAttention: async () => [],
  };
  const hub = { attention: async () => [] };
  const owner = new ElementStub("div");
  const opened: unknown[][] = [];
  const pane = new OverviewPane(owner as unknown as HTMLElement, client as never, hub as never,
    (...route) => opened.push(route), "Synthetic");
  try {
    await settle();
    const section = owner.find(node => node.attrs["data-pad-region"] === "runs");
    expect(section).toBeDefined();
    const rows = section!.querySelectorAll("button").filter(node => node.dataset.padRow);
    expect(rows.map(row => row.dataset.padRow)).toEqual(activity.map(run => run.id));
    for (const row of rows) row.click();
    expect(opened).toEqual(activity.map(run => ["execution", run.id]));
  } finally { pane.dispose(); }
});

test("Today renders independent sections without waiting for slow requests or replacing a focused input", async () => {
  const pending = Promise.withResolvers<ExecutionOverview>();
  const inbox = Promise.withResolvers<{ notices: never[] }>();
  const calendar = Promise.withResolvers<undefined>();
  let workReads = 0, overviewReads = 0;
  const client = {
    workTasks: async () => { workReads++; return []; }, workProjects: async () => [],
    executionOverview: () => { overviewReads++; return pending.promise; },
    proposals: async () => [], notices: () => inbox.promise, jobAttention: async () => [],
  };
  const hub = { attention: async () => [], personalView: () => calendar.promise };
  const live = new LiveData(client as never, hub);
  const owner = new ElementStub("div");
  const pane = new OverviewPane(owner as unknown as HTMLElement, client as never, hub as never, () => {}, "Synthetic", () => {}, live);
  const input = owner.find(node => node.tag === "input")!;
  input.value = "unfinished question";
  Object.defineProperty(document, "activeElement", { configurable: true, value: input });
  const sidebar = live.get();
  await settle();
  expect(owner.textContent).toContain("Your to-do list is clear.");
  expect(owner.textContent).toContain("Projects");
  expect(owner.textContent).not.toContain("No current agent activity.");
  pending.resolve(ExecutionOverview.parse({ activity: [], activity_live_count: 0, execution_count: 0,
    standalone_attention: { total: 0, items: [] } }));
  await settle();
  expect(owner.textContent).toContain("No current agent activity.");
  expect(owner.find(node => node.tag === "input")).toBe(input);
  expect(input.value).toBe("unfinished question");
  inbox.resolve({ notices: [] }); calendar.resolve(undefined);
  await sidebar;
  expect(workReads).toBe(1); expect(overviewReads).toBe(1);
  pane.dispose();
});

function syntheticNotice(number: number, level: Notice["level"] = "digest"): Notice {
  return Notice.parse({ id: "ntc_" + String(number).padStart(26, "0"), owner: `act_${suffix}`,
    source: "exploration", event: `synthetic-notice-${number}`, level, graded: { by: "rule" },
    title: `Synthetic reminder ${number}`, created: "2026-11-17T00:00:00Z" });
}

function todayReminders(notices: Notice[]) {
  const unread = new Map(notices.map(notice => [notice.id, notice]));
  const writes: string[][] = [];
  const client = {
    workTasks: async () => [], workProjects: async () => [], executionOverview: emptyOverview,
    proposals: async () => [], jobAttention: async () => [],
    notices: async (input: Partial<NoticeListArgs>) => {
      const { limit } = NoticeListArgs.parse(input);
      const visible = [...unread.values()].filter(notice => notice.level !== "silent");
      return NoticeList.parse({ notices: visible.slice(0, limit), unread: visible.length });
    },
    async readNotices(request_id: string, ids: string[]) {
      const command = NoticeCommand.parse({ request_id, op: "read", notices: ids });
      writes.push(command.notices);
      for (const id of ids) unread.delete(id);
      return { updated: ids };
    },
  };
  const hub = { attention: async () => [] };
  const live = new LiveData(client, hub);
  const owner = new ElementStub("div");
  const pane = new OverviewPane(owner as unknown as HTMLElement, client as never, hub as never, () => {}, "Synthetic", () => live.invalidate(), live);
  return { owner, pane, unread, writes, client, row: (id: string) => owner.find(node => node.dataset.padRow === id) };
}

function todayDelegations(post: (request: WorkCommandRequest) => Promise<unknown>) {
  const ready = (number: number, due?: string) => WorkTask.parse({
    schema_version: 3, type: "task", id: "task_" + String(number).padStart(26, "0"), title: `Synthetic task ${number}`, description: "",
    created: "2026-11-17T00:00:00Z", updated: `2026-11-${String(25 - number).padStart(2, "0")}T00:00:00Z`, due,
    created_by: `act_${suffix}`, updated_by: `act_${suffix}`, outcome: "open", revision: 1,
    turn: { holder: "human", reason: "todo", since: "2026-11-17T00:00:00Z" },
    dependencies: [], tags: [], references: [], next_target: { target: "codex@fixture", source: "project" },
  });
  const tasks = Array.from({ length: 7 }, (_, index) => ready(index + 1));
  const fresh = Promise.withResolvers<WorkTask[]>();
  let taskReads = 0;
  const client = {
    workTasks: () => ++taskReads === 1 ? Promise.resolve(tasks) : fresh.promise,
    workProjects: async () => [], executionOverview: emptyOverview, proposals: async () => [],
    notices: async () => ({ notices: [] }), jobAttention: async () => [], workCommand: post,
  };
  const hub = { attention: async () => [] };
  const live = new LiveData(client as never, hub);
  const owner = new ElementStub("div");
  const pane = new OverviewPane(owner as unknown as HTMLElement, client as never, hub as never, () => {}, "Synthetic", sources => live.invalidate(sources), live);
  const row = (index: number) => owner.find(node => node.dataset.padRow === tasks[index]!.id);
  const delegate = (index: number) => {
    const control = row(index)!.parent!.find(node => node.className.split(" ").includes("quick-delegate"))!;
    control.parent!.isConnected = true;
    return control;
  };
  return { tasks, fresh, pane, row, delegate };
}

test("Today shows progress then removes an acknowledged dispatch and fills the next slot before the task read", async () => {
  const first = Promise.withResolvers<unknown>();
  const f = todayDelegations(() => first.promise);
  try {
    await Bun.sleep(0);
    expect(f.row(6)).toBeUndefined();
    const action = f.delegate(0);
    action.focus();
    action.click();
    expect(action.disabled).toBe(true);
    expect(action.textContent).toContain("Delegating…");
    first.resolve({ kind: "job", target: "codex@fixture", job: { spec: { id: `job_${suffix}` } } });
    await Bun.sleep(0);
    expect(f.row(0)).toBeUndefined();
    expect(f.row(6)).toBeDefined();

    f.fresh.resolve(f.tasks);
    await Bun.sleep(0);
    expect(f.row(0)).toBeUndefined();
  } finally { f.pane.dispose(); }
});

test("Today keeps a failed delegation visible and checks an unconfirmed request before offering an idempotent retry", async () => {
  const requestIds: string[] = [];
  const f = todayDelegations(async request => {
    requestIds.push(request.request_id);
    if (requestIds.length === 1) throw new ApiClientError({ code: "INTERNAL", message: "Synthetic transport failure" });
    throw new ApiClientError({ code: "CONFLICT", message: "The task changed." }, 409);
  });
  try {
    await Bun.sleep(0);
    const action = f.delegate(0);
    action.click();
    await Bun.sleep(0);
    expect(action.parent?.parent?.textContent).toContain("Unable to confirm delegation");
    expect(f.row(0)).toBeDefined();
    action.click();
    expect(requestIds).toHaveLength(1);
    f.fresh.resolve(f.tasks);
    await Bun.sleep(0);
    expect(action.parent?.parent?.textContent).toContain("retry the same request");
    action.click();
    await Bun.sleep(0);
    expect(requestIds).toHaveLength(2);
    expect(requestIds[1]).toBe(requestIds[0]!);
    expect(action.parent?.parent?.textContent).toContain("The task changed.");
    expect(action.disabled).toBe(false);
    f.fresh.resolve(f.tasks);
  } finally { f.pane.dispose(); }
});

test("scoped invalidation supersedes the affected read and shares unrelated responses", async () => {
  const old = Promise.withResolvers<WorkTask[]>();
  let tasks = 0, notices = 0, runs = 0;
  const live = new LiveData({
    workTasks: () => ++tasks === 1 ? old.promise : Promise.resolve([]),
    notices: async () => { notices++; return { notices: [], unread: 0 }; },
    executionOverview: async () => { runs++; return emptyOverview(); },
    proposals: async () => [], jobAttention: async () => [],
  }, { attention: async () => [] });
  const before = live.read();
  live.invalidate(["tasks"]);
  const after = live.read();
  expect(after.notices).toBe(before.notices);
  expect(after.execution).toBe(before.execution);
  const current = await after.snapshot;
  old.resolve([]);
  await before.snapshot;
  expect(live.latest).toBe(current);
  expect(live.isCurrent(before)).toBe(false);
  expect([tasks, notices, runs]).toEqual([2, 1, 1]);
});

test("marking a focused Today reminder removes it after the write and focuses the next row", async () => {
  const [first, second] = [syntheticNotice(1), syntheticNotice(2)];
  const f = todayReminders([first, second]);
  try {
    await settle();
    const row = f.row(first.id)!;
    row.focus();
    row.click();
    await Bun.sleep(0);
    expect(f.writes).toEqual([[first.id]]);
    expect(f.row(first.id)).toBeUndefined();
    expect(document.activeElement).toBe(f.row(second.id) as unknown as HTMLElement);
  } finally { f.pane.dispose(); }
});

test("marking all read drains multiple batches and moves focus when Today has no remaining reminders", async () => {
  const notices = Array.from({ length: 101 }, (_, index) => syntheticNotice(index + 1));
  const important = syntheticNotice(102, "important"), silent = syntheticNotice(103, "silent");
  const f = todayReminders([...notices, important, silent]);
  try {
    await settle();
    const all = button(f.owner, "Mark all read")!;
    all.focus();
    all.click();
    all.click();
    await Bun.sleep(0);
    expect(f.writes.map(ids => ids.length)).toEqual([100, 2]);
    expect(f.writes.flat()).toEqual([...notices, important].map(notice => notice.id));
    expect([...f.unread.keys()]).toEqual([silent.id]);
    expect(button(f.owner, "Mark all read")).toBeUndefined();
    expect(document.activeElement).toBe(f.owner.querySelector(".today-title") as unknown as HTMLElement);
  } finally { f.pane.dispose(); }
});

test("a run is acknowledged only after rendering or interacting with its current, visible detail", async () => {
  const first = Job.parse({ spec: { protocol_version: 2, id: `job_${suffix}`, runtime: `act_${suffix}`, lease: "synthetic-lease-value",
    run: { kind: "agent", engine: "codex", prompt: "Synthetic run" }, workdir: "~/synthetic", timeout_seconds: 60,
    created: "2026-11-17T00:00:00Z" }, status: "done" });
  const second = Job.parse({ ...first, spec: { ...first.spec, id: `job_${suffix.slice(0, -1)}1` } });
  const reads: string[] = [];
  const root = new ElementStub("div");
  const detail = new ElementStub("section");
  const loading = Promise.withResolvers<Job>();
  let job = loading.promise;
  const pane = Object.assign(Object.create(ExecutionPane.prototype), {
    root, detail, active: true, mode: "jobs", detailGeneration: 0, list: new ElementStub("div"), split: new ElementStub("div"),
    taskTitles: [], runtimeName: () => "Synthetic runtime", cancellationRequested: new Set(),
    client: { job: () => job, jobArtifacts: async () => [] },
    onReadSubject: (id: string) => reads.push(id),
  }) as { openJob(id: string, quiet?: boolean): Promise<void>; markJobRead(): void };

  const opening = pane.openJob(first.spec.id);
  pane.markJobRead();
  expect(reads).toEqual([]);
  loading.resolve(first);
  await opening;
  expect(reads.splice(0)).toEqual([first.spec.id]);
  await pane.openJob(first.spec.id, true);
  expect(reads).toEqual([]);
  pane.markJobRead();
  expect(reads.splice(0)).toEqual([first.spec.id]);
  root.hidden = true;
  pane.markJobRead();
  expect(reads).toEqual([]);
  root.hidden = false;
  const overdue = Promise.withResolvers<Job>();
  job = overdue.promise;
  const previous = pane.openJob(first.spec.id);
  pane.markJobRead();
  expect(reads).toEqual([]);
  job = Promise.resolve(second);
  await pane.openJob(second.spec.id);
  overdue.resolve(first);
  await previous;
  expect(reads).toEqual([second.spec.id]);
});

test("Today and its badge exclude task decisions until the prerequisites are resolved", async () => {
  const round = item({ title: "Synthetic review" });
  const otherTaskId = "task_01JABCDEFGHJKMNPQRSTVWXYZ1";
  const prerequisite = "task_01JABCDEFGHJKMNPQRSTVWXYZ2";
  const blockedTask = WorkTask.parse({ ...task, schema_version: 3, type: "task", title: round.title, description: "",
    created_by: `act_${suffix}`, updated_by: `act_${suffix}`, created: round.since, updated: round.since,
    turn: { ...task.turn, reason: "review" },
    tags: [], references: [], dependencies: [prerequisite], blocked_by: [prerequisite] });
  const blockedRequest = WorkTask.parse({ ...blockedTask, id: otherTaskId, title: "Synthetic live question",
    turn: { holder: "codex@fixture", reason: "working", since: round.since, job: "job_01JABCDEFGHJKMNPQRSTVWXYZ1", round: 1 } });
  const requests = JobAttention.parse([
    { task: otherTaskId, job: "job_01JABCDEFGHJKMNPQRSTVWXYZ1", kind: "question", expires: round.since },
    { task: null, job: "job_01JABCDEFGHJKMNPQRSTVWXYZ2", kind: "approval", expires: round.since },
  ]);
  const proposal = Proposal.parse({ id: `prop_${suffix}`, status: "pending", author: blockedTask.created_by,
    created: round.since, reason: "Synthetic dispatch proposal",
    operation: { op: "work.command", args: { request_id: "synthetic-proposal", operation: { op: "work.task.dispatch",
      args: { task: blockedTask.id, to: "codex@fixture", expected_revision: blockedTask.revision } } } } });
  let tasks = [blockedTask, blockedRequest];
  let taskError: Error | undefined;
  const taskRead = Promise.withResolvers<WorkTask[]>();
  const client = {
    job: context().ctx.client.job,
    actors: async () => [],
    workTask: async () => ({ task: blockedTask }),
    workTasks: () => taskError ? Promise.reject(taskError) : taskRead.promise.then(() => tasks),
    workProjects: async () => [],
    executionOverview: emptyOverview, proposals: async () => [proposal], notices: async () => ({ notices: [] }),
    jobAttention: async () => requests,
  };
  const hub = { attention: async () => [round] };
  const live = new LiveData(client as never, hub);
  const owner = new ElementStub("div");
  const pane = new OverviewPane(owner as unknown as HTMLElement, client as never, hub as never, () => {}, "Synthetic", () => {}, live);
  await settle();
  expect(owner.textContent).not.toContain(round.title);
  taskRead.resolve(tasks);
  expect(needsYouCount(await live.get())).toBe(1);
  expect(owner.textContent).not.toContain(round.title);
  expect(owner.textContent).not.toContain(blockedRequest.title);
  expect(button(owner, "Approve")).toBeUndefined();
  expect(owner.textContent).toContain("Waiting for your approval");

  tasks = tasks.map(task => ({ ...task, blocked_by: [] }));
  live.invalidate();
  pane.liveRefresh();
  expect(needsYouCount(await live.get())).toBe(4);
  expect(owner.textContent).toContain(round.title);
  expect(owner.textContent).toContain(blockedRequest.title);
  expect(button(owner, "Approve")).toBeDefined();

  // The decision APIs can still return the older snapshots when these changes race a refresh.
  tasks = [{ ...tasks[0]!, revision: blockedTask.revision + 1, turn: { holder: "nobody", reason: "on_hold", since: round.since } }];
  live.invalidate();
  pane.liveRefresh();
  expect(needsYouCount(await live.get())).toBe(1);
  expect(owner.find(node => node.attrs["data-task"] === round.task)).toBeUndefined();
  expect(owner.textContent).not.toContain(blockedRequest.title);

  tasks = [];
  live.invalidate();
  pane.liveRefresh();
  expect(needsYouCount(await live.get())).toBe(1);
  expect(owner.textContent).not.toContain(round.title);
  expect(button(owner, "Approve")).toBeUndefined();

  taskError = new Error("Synthetic task read failed");
  live.invalidate();
  pane.liveRefresh();
  expect(needsYouCount(await live.get())).toBe(1);
  expect(owner.textContent).not.toContain(round.title);
  expect(owner.textContent).not.toContain(blockedRequest.title);
  expect(owner.textContent).toContain("Waiting for your approval");
  pane.dispose();
});

test("Today and sidebar count every pending run and fetch older previews only on demand", async () => {
  const id = (n: number) => "job_" + String(n).padStart(26, "0");
  const row = (n: number) => ({ id: id(n), created: "2026-11-24T00:00:00Z", status: "failed", label: "fixture " + n, preview: "problem " + n });
  const overview = (items: ReturnType<typeof row>[], next?: string) => ExecutionOverview.parse({
    activity: [], activity_live_count: 7, execution_count: 29, standalone_attention: { total: 22, items, next_before: next },
  });
  const calls: (string | undefined)[] = [];
  const client = {
    workTasks: async () => [], workProjects: async () => [], proposals: async () => [],
    notices: async () => ({ notices: [] }), jobAttention: async () => [],
    executionOverview: async (before?: string) => {
      calls.push(before);
      return before ? overview([row(2), row(1)]) : overview(Array.from({ length: 20 }, (_, i) => row(22 - i)), id(3));
    },
  };
  const hub = { attention: async () => [] };
  const live = new LiveData(client as never, hub);
  const owner = new ElementStub("div");
  const pane = new OverviewPane(owner as unknown as HTMLElement, client as never, hub as never, () => {}, "Synthetic", () => {}, live);
  const counts = new Map(["work", "execution", "approvals", "overview", "inbox"].map(name => [name, { textContent: "", classList: { toggle() {} } }]));
  const view = Object.assign(Object.create(WorkbenchView.prototype), { counts, live, current: {}, applyNotices() {}, dock: { notices() {} } }) as { refreshCounts(): Promise<void> };
  await view.refreshCounts(); await settle();
  expect(counts.get("execution")?.textContent).toBe("29");
  expect(counts.get("overview")?.textContent).toBe("22");
  expect(calls).toEqual([undefined]);
  expect(owner.find(node => node.textContent === "problem 1")).toBeUndefined();
  const more = button(owner, "Show older runs")!;
  more.click(); more.click(); await settle();
  expect(calls).toEqual([undefined, id(3)]);
  expect(owner.find(node => node.textContent === "problem 1")).toBeDefined();
  expect(button(owner, "Show older runs")).toBeUndefined();
  pane.dispose();
});
