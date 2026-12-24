import { expect, test } from "bun:test";
import { FocusSnapshot, KnowledgeDocument, KnowledgeUpdateRequest } from "@lumio/schema";
import type { Session } from "../../src/client/api.ts";
import { DraftStore, useDrafts } from "../../src/client/drafts.ts";
import { PaperSave } from "../../src/client/desk/paper-save.ts";
import { confirmPresentation, placementIsCurrent, quoteOffset, withReference } from "../../src/client/desk/paper-context.ts";

const id = "idea_00000000000000000000000004";
const target = "src_00000000000000000000000002";
const doc = KnowledgeDocument.parse({ revision: "a".repeat(64),
  document: { note: { id, type: "idea", title: "Title", path: "research/ideas/Note.md" }, body: "initial", frontmatter: {} } });

test("a right reference is independent of the selection on the primary note", () => {
  const focus = FocusSnapshot.parse({ primary: { module: "knowledge", id }, selection_text: "excerpt" });
  const result = withReference(focus, { kind: "note", id: target });
  expect(result?.primary?.id).toBe(id);
  expect(result?.selection_text).toBe("excerpt");
  expect(result?.selected).toEqual([{ module: "knowledge", id: target, label: "Related material" }]);
  expect(withReference(focus, { kind: "note", id: "bad" })).toBe(focus);
});

test("one turn can place consecutive papers while manual focus and desk changes stay stale", () => {
  const desk = "free";
  const first = { desk, primary: id };
  const second = { desk, primary: target };
  expect(placementIsCurrent(desk, id, undefined, first)).toBe(true);
  expect(placementIsCurrent(desk, id, target, second, desk)).toBe(true);
  expect(placementIsCurrent(desk, id, undefined, second)).toBe(false);
  expect(placementIsCurrent(desk, id, target, { desk, primary: "other" })).toBe(false);
  expect(placementIsCurrent(desk, id, target, { ...second, desk: "other" })).toBe(false);
  expect(placementIsCurrent(desk, id, target, second, "other")).toBe(false);
});

test("a slow paper render confirms only a visible, focused target", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const controller = new AbortController();
  let focused = true;
  const start = performance.now();
  const node = { dataset: { pdLoaded: target }, closest: () => null, contains: () => true,
    getBoundingClientRect: () => ({ width: 400, height: 500, top: 0, left: 0 }) };
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    visibilityState: "visible", hasFocus: () => focused, elementFromPoint: () => node,
    querySelectorAll: () => performance.now() - start >= 350 ? [node] : [],
  } });
  try {
    expect(await confirmPresentation(target, "primary", controller.signal)).toBe("presented");
    focused = false;
    expect(await confirmPresentation(target, "primary", controller.signal, undefined, 100)).toBe("deferred");
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("repeated text needs disambiguating context and whitespace is normalized", () => {
  expect(quoteOffset("XtestYtestZ", { exact: "test" })).toBeUndefined();
  expect(quoteOffset("XtestYtestZ", { exact: "te st", prefix: "Y", suffix: "Z" })).toEqual({ start: 6, end: 10 });
  expect(quoteOffset("XtestYtestZ", { exact: "other" })).toBeUndefined();
});

test("switching desks flushes immediately and serializes edits across remounts", async () => {
  let current = doc;
  const calls: KnowledgeUpdateRequest[] = [];
  const wait = Promise.withResolvers<void>();
  const session = { signal: new AbortController().signal, client: {
    async updateNote(_: string, input: KnowledgeUpdateRequest) {
      calls.push(KnowledgeUpdateRequest.parse(input));
      if (calls.length === 1) await wait.promise;
      current = { revision: (calls.length === 1 ? "b" : "c").repeat(64), document: { ...doc.document, body: input.body } };
      return { ...current, request_id: input.request_id };
    },
    async knowledgeDocument() { return current; },
  } } as unknown as Session;
  const store = new DraftStore("synthetic");
  useDrafts(store);
  try {
    const first = PaperSave.open(session, doc);
    const close = first.subscribe(() => {});
    first.change("Title", "before switch");
    close();
    expect(calls).toHaveLength(1);
    const second = PaperSave.open(session, doc);
    expect(second.writer.body).toBe("before switch");
    second.change("Title", "after switch");
    wait.resolve();
    expect(await second.flush()).toBe(true);
    expect(calls[1]?.expected_revision).toBe("b".repeat(64));
    expect(current.document.body).toBe("after switch");
    expect(store.read("paper:" + id)).toBeUndefined();
  } finally { useDrafts(); }
});

test("failed flush preserves text and the original expected revision across sessions", async () => {
  const session = () => ({ signal: new AbortController().signal, client: {
    async updateNote() { throw new Error("offline"); },
  } } as unknown as Session);
  useDrafts(new DraftStore("synthetic-recovery"));
  try {
    const first = PaperSave.open(session(), doc);
    first.change("Title", "unsent");
    expect(await first.flush()).toBe(false);
    const restored = PaperSave.open(session(), { ...doc, revision: "b".repeat(64) });
    expect(restored.writer.body).toBe("unsent");
    expect(restored.writer.pending?.expected_revision).toBe(doc.revision);
  } finally { useDrafts(); }
});
