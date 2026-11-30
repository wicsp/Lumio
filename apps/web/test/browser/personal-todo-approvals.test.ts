import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { PersonalAssistantReceipt, PersonalProposal, PersonalView } from "@lumio/schema";
import { PersonalTodoApprovals } from "../../src/client/personal-todo-approvals.ts";
import fixture from "../fixtures/personal-todo-proposal.json";

class ElementStub extends EventTarget {
  readonly children: (ElementStub | string)[] = [];
  private parent?: ElementStub;
  hidden = false;
  disabled = false;
  className = "";
  textContent = "";
  setAttribute() {}
  append(...children: (ElementStub | string)[]) {
    for (const child of children) if (child instanceof ElementStub) child.parent = this;
    this.children.push(...children);
  }
  replaceChildren() { this.children.length = 0; this.textContent = ""; }
  remove() {
    const siblings = this.parent?.children;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
  }
  contains() { return false; }
  click() { this.dispatchEvent(new Event("click")); }
}

let restore: () => void;
beforeEach(() => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => new ElementStub(), documentElement: { lang: "en" } } });
  const node = Object.getOwnPropertyDescriptor(globalThis, "Node");
  Object.defineProperty(globalThis, "Node", { configurable: true, value: ElementStub });
  restore = () => {
    if (saved) Object.defineProperty(globalThis, "document", saved); else Reflect.deleteProperty(globalThis, "document");
    if (node) Object.defineProperty(globalThis, "Node", node); else Reflect.deleteProperty(globalThis, "Node");
  };
});
afterEach(() => restore());

const pending = PersonalProposal.parse(fixture);
const { conversation, operation, request_id } = pending.operation.args;
const receipt = PersonalAssistantReceipt.parse({ operation, result: { status: "pending_approval", request_id, proposal_id: pending.id } });
const awaitingSync = PersonalProposal.parse({ ...pending, status: "approved", result: { status: "pending_sync", request_id } });
const confirmed = PersonalProposal.parse({ ...awaitingSync, result: {
  status: "confirmed", request_id, resource: { module: "personal", id: "ptd_00000000000000000000000001" }, revision: 1,
} });
const view = (proposals: PersonalProposal[]) => PersonalView.parse({
  timezone: "Asia/Singapore", model_ready: true, sync_ok: true, events: [], todos: [], journal: [], proposals,
});
const stub = (element: HTMLElement) => element as unknown as ElementStub;
const parts = (card: ElementStub) => {
  const [title, due, status, buttons, error] = card.children as ElementStub[];
  const [approve, reject] = buttons!.children as ElementStub[];
  return { title: title!, due: due!, status: status!, buttons: buttons!, error: error!, approve: approve!, reject: reject! };
};

test("the chat shows the saved title and due date, and submits only one explicit decision", async () => {
  let current = pending;
  const response = Promise.withResolvers<PersonalProposal>();
  const decide = mock((_request: { proposal: string; decision: string }) => response.promise);
  const approvals = new PersonalTodoApprovals({ personalView: async () => view([current]), personalDecide: decide }, () => {});
  approvals.open(conversation);
  expect(approvals.receive(receipt)).toBe(true);
  expect(approvals.receive(receipt)).toBe(true);
  const root = stub(approvals.element);
  expect(root.children).toHaveLength(1);
  const { title, due, status, approve, reject, buttons } = parts(root.children[0] as ElementStub);
  expect(title.children.join("")).toBe("Send meeting agenda");
  expect(due.children.join("")).toBe("Due 2026-12-03");
  expect(status.textContent).toBe("Pending approval");
  expect(decide).not.toHaveBeenCalled();

  approve.click();
  expect(approve.disabled && reject.disabled).toBe(true);
  approve.click();
  reject.click();
  expect(decide.mock.calls).toEqual([[{ proposal: pending.id, decision: "approve" }]]);
  response.resolve(current = awaitingSync);
  await Bun.sleep(0);
  expect(buttons.hidden).toBe(true);
  expect(status.textContent).toBe("Waiting for calendar sync");
  current = confirmed;
  await approvals.refresh();
  expect(status.textContent).toBe("Confirmed");
  expect(approvals.watching).toBe(false);
});

test("reopened chat restores pending cards in its own conversation and reflects an external decision", async () => {
  const other = PersonalProposal.parse({ ...pending, id: "prop_00000000000000000000000002",
    operation: { ...pending.operation, args: { ...pending.operation.args, conversation: "conv_00000000000000000000000002" } },
  });
  let current = pending;
  const decide = mock(async () => { throw new Error("Fixture decision failed"); });
  const approvals = new PersonalTodoApprovals({ personalView: async () => view([other, current]), personalDecide: decide }, () => {});
  approvals.open(conversation);
  await approvals.refresh();
  const root = stub(approvals.element);
  expect(root.children).toHaveLength(1);
  const { reject, status, buttons, error } = parts(root.children[0] as ElementStub);
  reject.click();
  await Bun.sleep(0);
  expect(error.textContent).toContain("Check the connection to the Hub.");
  expect(reject.disabled).toBe(false);
  current = PersonalProposal.parse({ ...pending, status: "rejected" });
  await approvals.refresh();
  expect(status.textContent).toBe("Rejected");
  expect(buttons.hidden).toBe(true);
  approvals.open();
  expect(root.children).toHaveLength(0);
});
