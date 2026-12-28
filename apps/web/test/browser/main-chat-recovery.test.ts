import { replyFailure } from "../../src/client/desk/reply-failure.ts";
import { expect, test } from "bun:test";
import { AssistantMessagePage, AssistantTurn } from "@lumio/schema";
import { ApiClientError } from "@lumio/api-client";
import { MainChatRecovery, refusedBeforeStart } from "../../src/client/main-chat-recovery.ts";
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

test("lost acknowledgement checks the original receipt across offline, waiting, running and a newer turn", async () => {
  useDrafts(new DraftStore("concurrent"));
  const seen: string[] = [], ids: string[] = [];
  const newer = {...turn, id:"turn_00000000000000000000000002", request_id:"fixture-newer-002"};
  let step = 0;
  const recovery = new MainChatRecovery({
    async mainInputs(cmd) {
      if (cmd.action !== "list") throw Error("unexpected mutation");
      ids.push(cmd.request_id!);
      if (!step) throw Error("offline");
      return {more:false,items:[{seq:1,request_id,accepted:turn.created,attachments:0,uploaded:[],
        status:step===1?"waiting":step===2?"running":"done",turn:step===1?undefined:turn.id}]};
    },
    async conversationMessages() { return {messages:[],latest_turn: step===2?turn:newer}; },
    async conversation() { return {conversation:{id:conversation,owner:"act_00000000000000000000000001",title:"fixture",
      created:turn.created,updated:turn.created,revision:1}, turns:[done.latest_turn!, newer],messages:[]}; },
    async stopAssistantChat() { throw Error("unexpected stop"); },
  }, conversation, (_, matched, target) => {
    expect(matched).toBe(true);
    seen.push(target!.request_id + "/" + target!.status);
  }, () => seen.push("failure"), state => seen.push(state));
  try {
    const controller = new AbortController();
    recovery.begin(request_id,controller);
    recovery.finish(controller,false);
    await Bun.sleep(0);
    for (step=1; step<=3; step++) {
      expect(recovery.requestId).toBe(request_id);
      recovery.resume();
      await Bun.sleep(0);
    }
    expect(ids).toEqual(Array(4).fill(request_id));
    expect(seen).toEqual(["checking","waiting",request_id+"/running",request_id+"/done"]);
    expect(recovery.requestId).toBeUndefined();
  } finally { recovery.close(); useDrafts(); }
});

test("a different latest turn cannot erase or replace an unresolved request", async () => {
  useDrafts(new DraftStore("no-match"));
  const shown: string[] = [];
  const r = new MainChatRecovery({
    async conversationMessages() { return {messages:[],latest_turn:{...turn, request_id:"fixture-newer-003"}}; },
    async stopAssistantChat(req) { shown.push(req.request_id); return turn; },
  }, conversation, () => shown.push("wrong turn"), () => {}, state=>shown.push(state));
  try {
    const c = new AbortController();
    r.begin(request_id,c); r.finish(c,false);
    await Bun.sleep(0);
    r.accept({messages:[],latest_turn:{...done.latest_turn!,request_id:"fixture-older-004"}});
    r.accept({messages:[]});
    expect(r.requestId).toBe(request_id);
    await r.stop();
    expect(shown).toEqual(["checking","unconfirmed",request_id]);
  } finally { r.close(); useDrafts(); }
});

test("only a confirmed preflight refusal releases a draft, never an ambiguous proxy failure or conflict", () => {
  const error = { code:"INTERNAL" as const, message:"synthetic" };
  expect(refusedBeforeStart(new ApiClientError(error, 502))).toBe(false);
  expect(refusedBeforeStart(new ApiClientError(error, 503))).toBe(false);
  expect(refusedBeforeStart(new ApiClientError(error, 409))).toBe(false);
  expect(refusedBeforeStart(new ApiClientError({...error, reason:"chat-not-admitted"}, 503))).toBe(true);
});

test("an interrupted foreground can continue without certifying previous effects", () => {
  expect(replyFailure("native.interrupted",false,true)).toMatchObject({review:false,resumable:true});
  expect(replyFailure("native.write_uncertain",true,true).text).toContain("继续聊天");
  expect(replyFailure("native.unknown",true,true).review).toBe(true);
});
