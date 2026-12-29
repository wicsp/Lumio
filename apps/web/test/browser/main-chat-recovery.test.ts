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

test("an idle foreground chat picks up another device's turn once and follows it to completion", async () => {
  useDrafts(new DraftStore("foreground-remote"));
  let page: AssistantMessagePage = { latest_turn: turn, messages: [] };
  const shown: string[] = [], limits: (number | undefined)[] = [];
  const recovery = new MainChatRecovery({
    async conversationMessages(id, query) {
      expect(id).toBe(conversation);
      expect(query?.include_latest_turn).toBe(true);
      limits.push(query?.limit);
      return page;
    },
    async stopAssistantChat() { throw new Error("unexpected write"); },
  }, conversation, saved => shown.push(saved.latest_turn!.status), error => { throw error; });
  try {
    await recovery.checkLatest(() => false);
    expect(limits).toEqual([]);
    await recovery.checkLatest(() => true);
    expect(shown).toEqual(["running"]);
    expect(recovery.requestId).toBe(request_id);
    await recovery.checkLatest(() => true);
    expect(limits).toEqual([1, undefined]);
    page = done;
    recovery.resume();
    await Bun.sleep(0);
    expect(shown).toEqual(["running", "done"]);
    expect(recovery.requestId).toBeUndefined();
    await recovery.checkLatest(() => true);
    expect(limits).toEqual([1, undefined, undefined, 1]);
    expect(shown).toEqual(["running", "done"]);
  } finally { recovery.close(); useDrafts(); }
});

test("foreground checks preserve stream cards, coalesce reads and drop late responses", async () => {
  const probe = Promise.withResolvers<AssistantMessagePage>();
  const displayed: AssistantMessagePage[] = [];
  let reads = 0;
  const recovery = new MainChatRecovery({
    async conversationMessages() { return ++reads === 1 ? probe.promise : done; },
    async stopAssistantChat() { throw new Error("unexpected write"); },
  }, conversation, page => displayed.push(page), error => { throw error; });
  try {
    const checking = recovery.checkLatest(() => true);
    await recovery.checkLatest(() => true);
    const stream = new AbortController();
    recovery.begin(request_id, stream);
    probe.resolve(done);
    await checking;
    await recovery.checkLatest(() => true);
    expect(reads).toBe(1);
    expect(stream.signal.aborted).toBe(false);
    recovery.finish(stream, true);
    await recovery.checkLatest(() => true);
    expect(reads).toBe(2);
    expect(displayed).toEqual([]);
    recovery.close();
    await recovery.checkLatest(() => true);
    expect(reads).toBe(2);
  } finally { recovery.close(); }
});

test("a remote answer completed between ticks refreshes once, only while still visible", async () => {
  const displayed: AssistantMessagePage[] = [];
  let reads = 0, visible = true;
  const recovery = new MainChatRecovery({
    async conversationMessages() {
      if (++reads === 1) throw new Error("offline");
      if (reads === 3) visible = false;
      return done;
    },
    async stopAssistantChat() { throw new Error("unexpected write"); },
  }, conversation, page => displayed.push(page), error => { throw error; });
  try {
    await recovery.checkLatest(() => visible);
    await recovery.checkLatest(() => visible);
    expect(displayed).toEqual([]);
    visible = true;
    await recovery.checkLatest(() => visible);
    await recovery.checkLatest(() => visible);
    expect(displayed).toEqual([done]);
    expect(reads).toBe(6);
  } finally { recovery.close(); }
});
