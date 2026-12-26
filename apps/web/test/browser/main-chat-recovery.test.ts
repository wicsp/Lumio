import { replyFailure } from "../../src/client/desk/reply-failure.ts";
import { expect, test } from "bun:test";
import { AssistantMessagePage, AssistantTurn } from "@lumio/schema";
import { MainChatRecovery } from "../../src/client/main-chat-recovery.ts";
import { DraftStore, useDrafts } from "../../src/client/drafts.ts";

const conversation = "conv_00000000000000000000000001";
const request_id = "fixture-reconnect-001";
const turn = AssistantTurn.parse({ id: "turn_00000000000000000000000001", conversation, request_id,
  created: "2026-12-15T00:01:00Z", status: "running" });
const done = AssistantMessagePage.parse({ latest_turn: { ...turn, status: "done" },
  messages: [{ id: "amsg_00000000000000000000000001", role: "assistant", content: "Saved final answer" }] });

test("reopening a pending main chat reads saved results, including after losing the original stream", async () => {
  useDrafts(new DraftStore("recovery-fixture"));
  const saved: string[] = [];
  const stops: unknown[] = [];
  let page: AssistantMessagePage = { messages: [], latest_turn: turn };
  const open = () => new MainChatRecovery({
    async conversationMessages(id, query) {
      expect(id).toBe(conversation);
      expect(query).toEqual({ include_latest_turn: true });
      return page;
    },
    async stopAssistantChat(request) { stops.push(request); return turn; },
  }, conversation, (value, recovered) => {
    if (recovered) saved.push(value.messages.at(-1)?.content ?? value.latest_turn!.status);
  }, error => { throw error; });
  const initial = open();
  initial.begin(request_id, new AbortController());
  initial.close();
  const reopened = open();
  try {
    reopened.resume();
    await Bun.sleep(0);
    expect(saved).toEqual(["running"]);
    await reopened.stop();
    expect(stops).toEqual([{ conversation, request_id }]);
    page = done;
    reopened.resume();
    await Bun.sleep(0);
    expect(saved).toEqual(["running", "Saved final answer"]);
    await reopened.stop();
    expect(stops).toHaveLength(1);
  } finally { reopened.close(); useDrafts(); }
});

test("a stale recovery response cannot overwrite a new stream; disconnect and normal completion are distinct", async () => {
  const old = Promise.withResolvers<AssistantMessagePage>();
  const shown: string[] = [];
  let reads = 0;
  const recovery = new MainChatRecovery({
    async conversationMessages() { return ++reads === 1 ? old.promise : done; },
    async stopAssistantChat() { throw new Error("unrequested stop"); },
  }, conversation, (page, recovered) => {
    if (recovered) shown.push(page.messages.at(-1)!.content);
  }, error => { throw error; });
  try {
    recovery.resume();
    const stream = new AbortController();
    recovery.begin(request_id, stream);
    old.resolve(done);
    await Bun.sleep(0);
    expect(stream.signal.aborted).toBe(false);
    expect(shown).toEqual([]);
    recovery.finish(stream, false);
    await Bun.sleep(0);
    expect(shown).toEqual(["Saved final answer"]);
    const next = new AbortController();
    recovery.begin("fixture-reconnect-002", next);
    recovery.finish(next, true);
    expect(reads).toBe(2);
  } finally { recovery.close(); }
});

test("silent background refresh failures keep the pending receipt, explicit stop failures remain visible", async () => {
  useDrafts(new DraftStore("silent-probe"));
  const failures: unknown[] = [];
  const recovery = new MainChatRecovery({
    async conversationMessages() { throw Error("Hub could not process the request"); },
    async stopAssistantChat() { throw Error("stop failed"); },
  }, conversation, () => {}, cause => failures.push(cause));
  try {
    recovery.resume();
    await Bun.sleep(0);
    const controller = new AbortController();
    recovery.begin(request_id, controller);
    recovery.finish(controller, false);
    await Bun.sleep(0);
    expect(failures).toHaveLength(0);
    expect(recovery.requestId).toBe(request_id);
    await recovery.stop();
    expect(failures).toHaveLength(1);
  } finally { recovery.close(); useDrafts(); }
});

test("only a confirmed model failure releases the queue, unknown operations link to review", () => {
  const clean = replyFailure("native.model_failed", false, true);
  expect(clean.resumable).toBe(true);
  expect(clean.text).toContain("自动重建");
  expect(replyFailure("native.unknown")).toMatchObject({review:true,resumable:false});
  expect(replyFailure("native.model_failed", true).resumable).toBe(false);
  expect(replyFailure("Hub 无法处理请求", false, true).text).not.toContain("Hub");
  expect(replyFailure("Invalid file").text).toBe("Invalid file");
});
