import { afterEach, beforeEach, expect, test } from "bun:test";
import { AssistantChatRequest, AssistantEvent, PersonalProposal, type WorkbenchAction } from "@lumio/schema";
import { AnswerChoices } from "../../src/client/answer-choices.ts";
import type { Client, HubExtras } from "../../src/client/api.ts";
import { WorkbenchRenderer } from "../../src/client/workbench-renderer.ts";
import { MainDock } from "../../src/client/main-dock.ts";
import { PersonalTodoApprovals } from "../../src/client/personal-todo-approvals.ts";
import { WorkbenchView } from "../../src/client/views/workbench.ts";
import { canNavigateNow, type FocusInput } from "../../src/client/workbench-assist.ts";
import todoProposal from "../fixtures/personal-todo-proposal.json";

class ElementStub extends EventTarget {
  children: unknown[] = []; hidden = false; value = ""; innerHTML = ""; textContent = ""; scrollTop = 0; className = "";
  classList = { add() {}, remove() {} };
  setAttribute() {} remove() {}
  append(...children: unknown[]) { this.children.push(...children); }
  replaceChildren(...children: unknown[]) { this.children = children; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}
let restore: () => void;
beforeEach(() => {
  const globals = { Node: ElementStub, document: { documentElement: { lang: "en" }, activeElement: null, visibilityState: "visible", hasFocus: () => true,
    querySelector: () => null, createElement: () => new ElementStub(), createElementNS: () => new ElementStub() } };
  const old = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  restore = () => { for (const [key, descriptor] of old) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  } };
});
afterEach(() => restore());
const task = "task_00000000000000000000000001", note = "src_00000000000000000000000001";
const navigation: WorkbenchAction = { action: "navigate", section: "knowledge", target: { module: "knowledge", id: note } };

function dockFixture(hub: Pick<HubExtras, "personalDecide"> = {}) {
  let focus: FocusInput = { section: "work", id: task };
  const applied: unknown[] = [], navigated: unknown[] = [];
  const renderer = new WorkbenchRenderer({} as Client, (...args) => { navigated.push(args); }, async () => undefined, () => {});
  const panel = renderer.element as unknown as ElementStub, text = new ElementStub(); text.value = "Return to the education topic";
  const choices = new AnswerChoices(text as unknown as HTMLTextAreaElement, true);
  const conversation = "conv_00000000000000000000000001";
  const messages = new ElementStub();
  const personalApprovals = new PersonalTodoApprovals(hub, () => {});
  personalApprovals.open(conversation);
  const dock = Object.assign(Object.create(MainDock.prototype), { mode: "auto", renderer, titles: new Map(),
    text, choices, conversation, start: async () => {}, setBusy() {},
    element: new ElementStub(), personalApprovals,
    notice: new ElementStub(), messages, scroller: new ElementStub(),
    host: { focus: () => focus, apply: (action: unknown, at: number) => { applied.push({ action, at }); return "applied"; },
      navigate: (section: FocusInput["section"], id?: string) => { navigated.push([section, id]); focus = { section, id }; }, clearHighlights() {} },
  }) as unknown as { act(action: WorkbenchAction, where: ElementStub, origin: { requestedAt: number; page: FocusInput }, report: (outcome: string) => void): Promise<string>;
    submit(): Promise<void> };
  return { dock, renderer, panel, text, messages, choices: choices.element as unknown as ElementStub, applied, navigated, focus: () => focus, move: (next: FocusInput) => { focus = next; } };
}

test("chat navigation follows pre-message activity but never later interaction, edits or an inactive tab", () => {
  const idle = { now: 10_100, lastActivity: 10_000, requestedAt: 10_050, editing: false, attentive: true };
  expect(canNavigateNow(idle)).toBe(true);
  expect(canNavigateNow({ ...idle, lastActivity: 10_060 })).toBe(false);
  expect(canNavigateNow({ ...idle, now: 100_000, lastActivity: 10_060 })).toBe(false);
  expect(canNavigateNow({ ...idle, editing: true })).toBe(false);
  expect(canNavigateNow({ ...idle, attentive: false })).toBe(false);
});

test("actual workbench navigation protects dirty editors and propagates the message timestamp", async () => {
  const routes: unknown[] = [];
  const view = Object.assign(Object.create(WorkbenchView.prototype), { lastActivity: 100, main: { contains: () => false },
    section: "knowledge", waitForObject: async (section: string, id: string) => section === "knowledge" && id === note,
    current: { pane: { dirty: true } }, go: (...args: unknown[]) => routes.push(args),
  }) as unknown as { applyAction(action: WorkbenchAction, at: number): Promise<string>; current: { pane: { dirty: boolean } }; lastActivity: number };
  expect(await view.applyAction(navigation, 110)).toBe("deferred");
  view.current.pane.dirty = false;
  expect(await view.applyAction(navigation, 110)).toBe("applied");
  expect(routes).toEqual([["knowledge", note]]);
  view.lastActivity = 120;
  expect(await view.applyAction(navigation, 110)).toBe("deferred");
});

test("a streamed display opens its subject and clears the old related panel", async () => {
  const f = dockFixture(); f.panel.append("Old topic cards");
  const receipts: unknown[] = [];
  Object.assign(f.dock, { client: { recordPresentation: async (_: string, receipt: unknown) => { receipts.push(receipt); }, async *assistantEvents() {
    yield AssistantEvent.parse({ type: "ui", turn: "turn_00000000000000000000000001", tool: "tool_00000000000000000000000001", action: navigation });
  } } });
  await f.dock.submit();
  expect(receipts).toEqual([expect.objectContaining({ outcome: "presented", tool: "tool_00000000000000000000000001" })]);
  expect(f.applied).toHaveLength(1);
  expect(f.applied[0]).toMatchObject({ action: navigation, at: expect.any(Number) });
  expect(f.panel.hidden).toBe(true); expect(f.panel.children).toEqual([]);
});

test("the main dock renders a to-do approval next to the reply", async () => {
  const proposal = PersonalProposal.parse(todoProposal);
  const api = { personalDecide: async () => { throw new Error("Receiving a proposal must not submit a decision"); } };
  const f = dockFixture(api);
  const { operation, request_id } = proposal.operation.args;
  Object.assign(f.dock, { client: { async *assistantEvents() {
    yield AssistantEvent.parse({ type: "token", turn: "turn_00000000000000000000000001", delta: "Ready for your approval." });
    yield AssistantEvent.parse({ type: "personal", turn: "turn_00000000000000000000000001",
      receipt: { operation, result: { status: "pending_approval", request_id, proposal_id: proposal.id } },
    });
  } } });
  await f.dock.submit();
  const reply = f.messages.children.at(-1) as ElementStub;
  expect(reply.className).toBe("msg-assistant dock-reply");
  const approvals = reply.children.at(-1) as ElementStub;
  expect(approvals.children).toHaveLength(1);
  expect((approvals.children[0] as ElementStub).className).toBe("chat-todo-approval");
  expect(f.navigated).toEqual([]);
});

test("a saved chat question offers draft choices, and the next reply replaces them", async () => {
  const f = dockFixture();
  const sent: string[] = [];
  Object.assign(f.dock, { client: { async *assistantEvents(input: AssistantChatRequest) {
    const request = AssistantChatRequest.parse(input);
    sent.push(request.message);
    const turn = "turn_00000000000000000000000001";
    yield AssistantEvent.parse({ type: "result", turn, messages: [{
      id: "amsg_00000000000000000000000001", conversation: request.conversation, turn, role: "assistant",
      created: "2026-11-17T00:00:00Z", content: sent.length === 1 ? "Which version?\nA. Short\nB. Detailed" : "Got it.",
    }] });
  } } });
  await f.dock.submit();
  expect(f.choices.hidden).toBe(false);
  (f.choices.children[1] as ElementStub).dispatchEvent(new Event("click"));
  expect(f.text.value).toBe("B. Detailed");
  expect(sent).toEqual(["Return to the education topic"]);
  await f.dock.submit();
  expect(sent).toEqual(["Return to the education topic", "B. Detailed"]);
  expect(f.choices.hidden).toBe(true);
});

test("a task/section change during the round defers the stale navigation to a clickable action", async () => {
  const f = dockFixture(), where = new ElementStub();
  const origin = { requestedAt: 100, page: f.focus() };
  f.move({ section: "work", id: "task_00000000000000000000000002" });
  const outcomes: string[] = [];
  expect(await f.dock.act(navigation, where, origin, outcome => outcomes.push(outcome))).toBe("deferred");
  expect(f.applied).toEqual([]); expect(where.children).toHaveLength(1);
  const button = where.children[0] as ElementStub;
  button.dispatchEvent(new Event("click"));
  await Promise.resolve();
  expect(f.navigated).toEqual([["knowledge", note]]);
  expect(outcomes).toEqual(["presented"]);
});

test("repeated navigation to the current object is a no-op", async () => {
  const f = dockFixture(); f.move({ section: "knowledge", id: note });
  expect(await f.dock.act(navigation, new ElementStub(), { requestedAt: 100, page: { section: "work", id: task } }, () => {})).toBe("presented");
  expect(f.applied).toEqual([]);
});

test("late related-panel work cannot resurrect a closed or replaced topic", async () => {
  const f = dockFixture(); let finish!: (tasks: unknown[]) => void;
  Object.assign(f.renderer, { client: { workTasks: () => new Promise(resolve => { finish = resolve; }) } });
  const pending = f.renderer.show({ kind: "dependency_graph", project: { module: "work", id: "prj_00000000000000000000000001" } });
  f.renderer.close(); finish([]); await pending;
  expect(f.panel.hidden).toBe(true); expect(f.panel.children).toEqual([]);
  const old = f.renderer.show({ kind: "dependency_graph", project: { module: "work", id: "prj_00000000000000000000000001" } });
  await f.renderer.show({ kind: "search", title: "New topic", results: [{ title: "Synthetic article", url: "https://example.com/article" }] });
  const current = f.panel.children.slice(); finish([]); await old;
  expect(f.panel.children).toEqual(current); expect(JSON.stringify(current)).toContain("Synthetic article");
});
