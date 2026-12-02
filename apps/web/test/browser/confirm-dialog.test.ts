import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ApiClientError } from "@lumio/api-client";
import { WorkCommandRequest, WorkCommandResult, WorkTask } from "@lumio/schema";
import { confirmDialog, h, openConfirmation } from "../../src/client/dom.ts";
import { setLang } from "../../src/client/i18n.ts";
import { WorkPane } from "../../src/client/panes/work.ts";

class ElementStub extends EventTarget {
  readonly attributes = new Map<string, string>();
  readonly classList = { add() {} };
  readonly dataset = {};
  children: (ElementStub | string)[] = [];
  disabled = false;
  open = false;

  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  append(...children: (ElementStub | string)[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  get textContent(): string { return this.children.map(child => typeof child === "string" ? child : child.textContent).join(""); }
  remove() {}
  focus() { doc.activeElement = this; }
  find(attribute: string): ElementStub | undefined {
    if (this.attributes.has(attribute)) return this;
    for (const child of this.children) {
      if (typeof child === "string") continue;
      const match = child.find(attribute);
      if (match) return match;
    }
  }
  showModal() {
    this.open = true;
    this.find("autofocus")?.focus();
  }
  close() {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  }
  click() {
    if (!this.disabled) this.dispatchEvent(new Event("click"));
  }
}

let doc: { body: ElementStub; activeElement: ElementStub };
let restore: () => void;

beforeEach(() => {
  const body = new ElementStub();
  doc = { body, activeElement: body };
  const values = {
    document: { ...doc, get activeElement() { return doc.activeElement; },
      createElement: () => new ElementStub(), createElementNS: () => new ElementStub(), querySelector: () => null },
    Node: ElementStub,
    MutationObserver: class { disconnect() {} },
  };
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value });
  restore = () => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
});
afterEach(() => restore());

function keydown(dialog: ElementStub, key: string, options: { repeat?: boolean; isComposing?: boolean } = {}): Event {
  const event = new Event("keydown", { cancelable: true, bubbles: true });
  Object.assign(event, { key, ...options });
  Object.defineProperty(event, "target", { value: doc.activeElement });
  dialog.dispatchEvent(event);
  // A real modal converts an unhandled Escape to a native, cancelable close request.
  if (key === "Escape" && !event.defaultPrevented && dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
  return event;
}

test("the confirmation starts on its primary button and Enter confirms it", async () => {
  const result = confirmDialog({ title: "Delete fixture?", danger: true });
  const dialog = doc.body.children[0] as ElementStub;
  expect(doc.activeElement).toBe(dialog.find("autofocus")!);
  expect(keydown(dialog, "Enter").defaultPrevented).toBe(true);
  expect(await result).toBe(true);
  expect(dialog.open).toBe(false);
});

test("Esc uses native modal cancellation", async () => {
  const result = confirmDialog({ title: "Delete fixture?", danger: true });
  const dialog = doc.body.children[0] as ElementStub;
  keydown(dialog, "Escape");
  expect(await result).toBe(false);
  expect(dialog.open).toBe(false);
});

test("Enter in a textarea or an input keeps the dialog open and retains its default behavior", () => {
  const textarea = h("textarea");
  const input = h("input");
  let calls = 0;
  const dialog = openConfirmation({ title: "Delete fixture?", body: h("div", {}, textarea, input), run: () => calls++ });
  for (const field of [textarea, input]) {
    field.focus();
    expect(keydown(dialog as unknown as ElementStub, "Enter").defaultPrevented).toBe(false);
  }
  expect(calls).toBe(0);
  expect(dialog.open).toBe(true);
});

test("held Enter, IME confirmation and extra Enter presses while pending do not submit", async () => {
  let finish!: (value: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  let calls = 0;
  const completed: string[] = [];
  const dialog = openConfirmation({
    title: "Delete fixture?", body: h("div"), danger: true,
    run: () => { calls++; return pending; },
    completed: value => { completed.push(value); },
  }) as unknown as ElementStub;
  keydown(dialog, "Enter", { repeat: true });
  keydown(dialog, "Enter", { isComposing: true });
  expect(calls).toBe(0);
  keydown(dialog, "Enter");
  expect(doc.activeElement.disabled).toBe(true);
  keydown(dialog, "Enter", { repeat: true });
  keydown(dialog, "Enter");
  doc.activeElement.dispatchEvent(new Event("click"));
  expect(calls).toBe(1);
  expect(dialog.open).toBe(true);
  finish("removed");
  await pending;
  expect(dialog.open).toBe(false);
  expect(completed).toEqual(["removed"]);
});

test("work deletion confirms the current revision and refreshes the dialog after a version conflict", async () => {
  setLang("en", false);
  const stale = WorkTask.parse(JSON.parse(readFileSync(new URL("../../../../fixtures/work/readiness.json", import.meta.url), "utf8")));
  let current = { ...stale, title: "Synthetic current title", revision: 2 };
  const requests: WorkCommandRequest[] = [];
  let refreshes = 0;
  const pane = Object.assign(Object.create(WorkPane.prototype), {
    active: true, root: { hidden: false }, tasks: [stale], projects: [], listGeneration: 0,
    load: async () => {}, renderList: () => {}, changed: () => { refreshes++; },
    client: {
      workTask: async () => ({ task: current }),
      resource: async () => ({ status: "visible" }),
      workCommand: async (input: WorkCommandRequest) => {
        const request = WorkCommandRequest.parse(input);
        requests.push(request);
        const operation = request.operation;
        if (operation.op !== "work.task.delete") throw new Error("Expected task deletion");
        if (operation.args.expected_revision !== current.revision) {
          throw new ApiClientError({ code: "CONFLICT", message: "Synthetic stale revision" }, 409);
        }
        if (requests.length === 2) throw new Error("Synthetic lost response");
        return WorkCommandResult.parse({ kind: "trashed", item: { kind: "task", id: current.id, title: current.title,
          deleted_at: current.updated, deleted_by: current.updated_by, expires_at: "2026-12-08T00:00:00Z" } });
      },
    },
  }) as { deleteWork(item: WorkTask): Promise<void> };

  await pane.deleteWork(stale);
  const dialog = doc.body.children[0] as ElementStub;
  expect(dialog.textContent).toContain(current.title);
  expect(requests).toHaveLength(0);
  current = { ...current, title: "Synthetic changed while confirming", revision: 3,
    turn: { holder: "codex@fixture", reason: "working", since: current.updated } };
  dialog.find("autofocus")?.click();
  await Bun.sleep(0);
  expect(dialog.open).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.operation.args).toMatchObject({ task: current.id, expected_revision: 2 });
  expect(dialog.textContent).toContain(current.title);
  expect(dialog.textContent).toContain("That round will be stopped first");
  expect(dialog.textContent).toContain("confirm again");

  dialog.find("autofocus")?.click();
  await Bun.sleep(0);
  expect(dialog.open).toBe(true);
  expect(requests[1]?.operation.args).toMatchObject({ task: current.id, expected_revision: 3 });
  expect(requests[1]?.request_id).not.toBe(requests[0]?.request_id);

  dialog.find("autofocus")?.click();
  await Bun.sleep(0);
  expect(requests[2]).toEqual(requests[1]);
  expect(dialog.open).toBe(false);
  expect(refreshes).toBe(1);
});
