import { contextSnapshots } from "@lumio/storage";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantModel } from "@lumio/assistant";
import { parseFrontmatter } from "@lumio/knowledge";
import {
  DiscussionPage, MainInputPage, MainInputCommand, AI_NOTE_CAPABILITY_NAMES, AssistantEvaluation, AiNote, ApiError, AssistantChatResult, AssistantConversationDetail, AssistantEvent,
  AssistantMain, AssistantMessagePage, AssistantModelRequest, KnowledgeAiNoteResult, ResourceRef, WorkCommandRequest, WorkCommandResult,
  WorkTaskDetail, toolName, type WorkCommand,
} from "@lumio/schema";
import { authorize } from "../src/authorize.ts";
import { readConfig } from "../src/config.ts";
import { startHub } from "../src/server.ts";

const publicRef = ResourceRef.parse({ module: "knowledge", id: "idea_00000000000000000000000001" });
const privateRef = ResourceRef.parse({ module: "knowledge", id: "ast_00000000000000000000000001" });

async function fixture(model: AssistantModel, authorizeRead = authorize) {
  const root = await mkdtemp(join(tmpdir(), "lumio-a1-3-"));
  const vault = join(root, "vault");
  await cp(new URL("../../../fixtures/k4-ai-notes", import.meta.url), vault, { recursive: true });
  const config = { ...readConfig({ HOME: root, LUMIO_STATE_DIR: join(root, "state"), LUMIO_VAULT: vault }), port: 0 };
  const start = () => startHub(config, {
    authorize: authorizeRead, assistantModel: model, assistantHome: join(root, "assistant"), log() {},
  });
  let hub = await start();
  const credential = (name: string, role: "human" | "agent" | "runtime" = "human") => {
    const actor = hub.store.createActor(name, role);
    return { actor, token: hub.store.createToken(name, name) };
  };
  const owner = credential("owner");
  const api = (path: string, method: string, body?: unknown, token = owner.token, accept = "application/json") =>
    fetch(new URL(path, hub.server.url), {
      method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Accept-Language": "en", Accept: accept },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const ensure = (request_id = randomUUID(), token = owner.token) => api("/v2/assistant/main", "POST", { request_id }, token);
  const chat = (input: object, accept?: string) =>
    api("/v2/assistant/chat", "POST", { request_id: randomUUID(), ...input }, owner.token, accept);
  const task = async (args: object) => {
    const response = await api("/v2/work/commands", "POST", { request_id: randomUUID(), operation: { op: "work.task.create", args } });
    expect(response.status).toBe(200);
    const result = WorkCommandResult.parse(await response.json());
    if (result.kind !== "task") throw new Error("Expected a task");
    return result.task;
  };
  return {
    get hub() { return hub; }, owner, vault, api, ensure, chat, task, credential,
    async restart() { await hub.stop(); hub = await start(); },
    async close() { await hub.stop(); await rm(root, { recursive: true, force: true }); },
  };
}

const reply = { content: "Synthetic reply", tool_calls: [] };

test("evaluation export counts failed turns and omits source text and private identifiers", async () => {
  const f = await fixture({ async complete() { throw new Error("Synthetic private failure reason"); } });
  try {
    const { conversation } = AssistantMain.parse(await (await f.ensure()).json());
    const original = "  Synthetic user's exact words.\n";
    await f.chat({ conversation, message: original });
    const detail = AssistantConversationDetail.parse(await (await f.api(`/v2/assistant/conversations/${conversation}`, "GET")).json());
    expect(detail.messages.find(m => m.role === "user")?.content).toBe(original);
    const path = `/v2/assistant/conversations/${conversation}/evaluation`;
    const response = await f.api(path, "GET");
    expect(response.status).toBe(200);
    const serialized = await response.text();
    const metrics = AssistantEvaluation.parse(JSON.parse(serialized));
    expect(metrics.rows[0]).toMatchObject({ turn: 1, status: "failed", effective_model: null, cost: null });
    for (const omitted of ["Synthetic", conversation, detail.turns[0]!.id]) expect(serialized).not.toContain(omitted);
    expect((await f.api(path, "GET", undefined, f.credential("other").token)).status).toBe(404);
    expect((await f.api(path, "GET", undefined, f.credential("review-agent", "agent").token)).status).toBe(403);
  } finally { await f.close(); }
});

test("message pages bound dock history, preserve insertion order and enforce conversation visibility", async () => {
  const f = await fixture({ async complete() { return reply; } });
  try {
    const conversation = AssistantMain.parse(await (await f.ensure()).json()).conversation;
    const path = `/v2/assistant/conversations/${conversation}/messages`;
    const page = async (search = "") => {
      const response = await f.api(path + search, "GET");
      expect(response.status).toBe(200);
      return AssistantMessagePage.parse(await response.json());
    };
    const id = (n: number) => `amsg_${String(n).padStart(26, "0")}`;
    const add = (n: number, content: string, role: "user" | "assistant" | "tool" = "user") =>
      f.hub.modules.assistantStore.putMessage({ id: id(n), conversation, role, content,
        created: "2026-11-25T00:00:00Z", ...(role === "tool" ? { tool_call: "tool_00000000000000000000000001" } : {}) });
    expect(await page()).toEqual({ messages: [] });
    for (let i = 1; i <= 44; i++) add(i, `Synthetic message ${i}`, i % 2 ? "user" : "assistant");
    add(45, "Fixture tool output ".repeat(60_000), "tool");
    add(46, "\u3000\t\r\n", "assistant");
    const recent = await page();
    expect(recent.messages.map(m => m.id)).toEqual(Array.from({ length: 40 }, (_, i) => id(i + 5)));
    expect(recent.next_before).toBe(id(5));
    expect(JSON.stringify(recent).length).toBeLessThan(8000);
    add(47, "Appended after the first page");
    const older = await page(`?before=${recent.next_before}&limit=2`);
    expect(older.messages.map(m => m.id)).toEqual([id(3), id(4)]);
    expect(await page(`?before=${older.next_before}`)).toEqual({ messages: [
      { id: id(1), role: "user", content: "Synthetic message 1" }, { id: id(2), role: "assistant", content: "Synthetic message 2" },
    ] });
    const detail = AssistantConversationDetail.parse(await (await f.api(`/v2/assistant/conversations/${conversation}`, "GET")).json());
    expect(detail.messages).toHaveLength(47);
    const other = f.credential("other");
    const otherChat = AssistantChatResult.parse(await (await f.chat({ message: "Another conversation" })).json());
    for (const query of ["limit=41", "limit=0", "limit=2.5", "limit=3&limit=4", "extra=1", "before=bad",
      `before=${id(99)}`, `before=${id(45)}`, `before=${id(46)}`, `before=${otherChat.messages[0]!.id}`]) {
      const response = await f.api(`${path}?${query}`, "GET");
      expect(response.status).toBe(400);
      expect(ApiError.parse(await response.json()).error.code).toBe("INVALID");
    }
    expect((await f.api(path, "GET", undefined, other.token)).status).toBe(404);
    expect((await f.api(path, "GET", undefined, f.credential("agent", "agent").token)).status).toBe(403);
    expect((await f.api(path.slice(0, -"/messages".length), "DELETE", { request_id: randomUUID() })).status).toBe(200);
    expect((await f.api(path, "GET")).status).toBe(404);
  } finally { await f.close(); }
});
const events = async (response: Response) => {
  expect(response.status).toBe(200);
  return (await response.text()).trim().split("\n").map(line => AssistantEvent.parse(JSON.parse(line)));
};

test("main ensure creates one durable conversation per human and leaves existing chats ordinary", async () => {
  const f = await fixture({ async complete() { return reply; } });
  try {
    const ordinary = AssistantChatResult.parse(await (await f.chat({ message: "Ordinary chat" })).json()).conversation.id;
    const request = randomUUID();
    const first = await Promise.all(Array.from({ length: 4 }, async () => AssistantMain.parse(await (await f.ensure(request)).json())));
    const id = first[0]!.conversation;
    expect(id).not.toBe(ordinary);
    expect(first.filter(result => result.created)).toHaveLength(1);
    expect(first.every(result => result.conversation === id)).toBe(true);
    const detail = AssistantConversationDetail.parse(await (await f.api("/v2/assistant/conversations/" + id, "GET")).json());
    expect(detail.conversation).toMatchObject({ owner: f.owner.actor.id, revision: 1 });
    expect(detail.messages).toEqual([]);
    expect(detail.turns).toEqual([]);

    const other = f.credential("other");
    expect(AssistantMain.parse(await (await f.ensure(randomUUID(), other.token)).json()).conversation).not.toBe(id);
    expect((await f.api("/v2/assistant/conversations/" + id, "GET", undefined, other.token)).status).toBe(404);
    for (const role of ["agent", "runtime"] as const) {
      const denied = await f.ensure(randomUUID(), f.credential(role, role).token);
      expect(denied.status).toBe(403);
      expect(ApiError.parse(await denied.json()).error.code).toBe("FORBIDDEN");
    }
    expect((await f.api("/v2/assistant/main", "POST", { request_id: randomUUID(), extra: true })).status).toBe(400);
    for (const conversation of [undefined, ordinary]) {
      expect((await f.chat({ conversation, message: "Unexpected focus", focus: { section: "work" } }, "application/x-ndjson")).status).toBe(400);
    }
    await f.restart();
    expect(AssistantMain.parse(await (await f.ensure()).json())).toEqual({ conversation: id, created: false });
  } finally { await f.close(); }
});

test("validates Unicode and byte budgets, snapshots delivered focus, and uses the agent view for anchors and links", async () => {
  const inputs: AssistantModelRequest[] = [];
  const readers: string[] = [];
  let taskRef: ResourceRef;
  const f = await fixture({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    if (input.messages.at(-1)?.content === "What should I do here?") {
      return { content: "", tool_calls: [{ id: "synthetic-read", name: toolName("work.task.show"), args: { task: taskRef.id } }] };
    }
    return reply;
  } }, (actor, request) => {
    if (actor && ["work.read", "show", "links"].includes(request.operation)) readers.push(actor.id);
    return authorize(actor, request);
  });
  try {
    const conversation = AssistantMain.parse(await (await f.ensure()).json()).conversation;
    const dependency = await f.task({ title: "Setup task", description: "Long next-hop detail that must stay out of the model request." });
    const task = await f.task({
      title: "Synthetic primary task", description: "Synthetic task body",
      dependencies: [dependency.id], references: [publicRef, { ...privateRef, label: "Untrusted private link label" }],
    });
    taskRef = ResourceRef.parse({ module: "work", id: task.id });
    const baseFocus = { section: "work", primary: { ...taskRef, label: "Client label must not become context" } };
    const grapheme = "e\u0301";
    for (const focus of [
      { ...baseFocus, selection_text: grapheme.repeat(513) },
      { ...baseFocus, primary: { ...taskRef, label: "界".repeat(3_000) } },
    ]) {
      const bad = await f.chat({ conversation, message: "Invalid focus", focus }, "application/x-ndjson");
      expect(bad.status).toBe(400);
      expect(ApiError.parse(await bad.json()).error.code).toBe("INVALID");
    }
    expect(inputs).toHaveLength(0);

    const selection = grapheme.repeat(512);
    const first = await events(await f.chat({
      conversation, message: "What should I do here?", focus: { ...baseFocus, selection_text: selection },
    }, "application/x-ndjson"));
    expect(first[0]).toMatchObject({ type: "topic", anchors: [taskRef] });
    expect(first.at(-1)?.type).toBe("result");
    expect(inputs).toHaveLength(2);
    const system = inputs[0]!.messages[0]!.content;
    expect(system).toContain(selection);
    expect(system).toContain("Synthetic task body");
    expect(system).toContain("Prerequisite: Setup task");
    expect(system).not.toContain("Client label must not become context");
    expect(system).toContain(privateRef.id);
    expect(readers).toContain(f.hub.store.assistantActor().id);
    expect(readers).not.toContain(f.owner.actor.id);

    const projected = JSON.parse(inputs[1]!.messages.at(-1)!.content);
    expect(projected).toMatchObject({
      item: { id: task.id, revision: task.revision },
      related: expect.arrayContaining([{ ref: { module: "work", id: dependency.id }, summary: "Prerequisite: Setup task" }]),
    });
    expect(JSON.stringify(projected)).not.toContain("Long next-hop detail");
    expect(inputs[1]!.messages.at(-1)!.content).toContain(privateRef.id);

    const rows = [...contextSnapshots(f.hub.store.db, first[0]!.turn)];
    expect(rows.map(row => row.request)).toEqual(inputs);
    expect(rows.every(row => row.tool_actor === f.hub.store.assistantActor().id)).toBe(true);

    await events(await f.chat({
      conversation, message: "Read the open item", focus: {
        section: "knowledge", primary: { ...privateRef, label: "Private focus label" }, selection_text: "Private selected content",
      },
    }, "application/x-ndjson"));
    const privateSystem = inputs.at(-1)!.messages[0]!.content;
    expect(privateSystem).not.toContain("Untrusted private link label");
    expect(privateSystem).toContain("Private selected content");
    expect(privateSystem).not.toContain("Private focus label");
    expect(privateSystem).toContain(privateRef.id);
  } finally { await f.close(); }
});

test("main preflights native profiles and retains the AI note's current message source", async () => {
  let saved: KnowledgeAiNoteResult | undefined;
  const create = AI_NOTE_CAPABILITY_NAMES[0];
  const f = await fixture({ async complete(input) {
    const last = input.messages.at(-1)!;
    if (last.role === "user") return {
      content: "", tool_calls: [{ id: "synthetic-note", name: toolName(create), args: { title: "Conclusion", body: "Synthetic finding" } }],
    };
    saved = KnowledgeAiNoteResult.parse(JSON.parse(last.content));
    return reply;
  } });
  try {
    const conversation = AssistantMain.parse(await (await f.ensure()).json()).conversation;
    const native = f.hub.modules.ai.connection(f.owner.actor.id, { name: "Synthetic Codex", kind: "codex-account", host: "server" });
    const profile = f.hub.modules.ai.profile(f.owner.actor.id, {
      name: "Synthetic Codex", connection: native.id, engine: "codex", model: "default",
    });
    const denied = await f.chat({ conversation, profile: profile.id, message: "Native main" }, "application/x-ndjson");
    expect(denied.status).toBe(400);
    expect(ApiError.parse(await denied.json()).error.reason).toBe("ai-api-profile-required");

    const result = AssistantChatResult.parse(await (await f.chat({ conversation, message: "Save the synthetic conclusion" })).json());
    expect(result.turn.status).toBe("done");
    expect(saved).toBeDefined();
    const note = AiNote.parse(parseFrontmatter(await readFile(join(f.vault, saved!.note.path))).data);
    expect(note.derived_from).toEqual([result.messages.find(message => message.role === "user")!.id]);
  } finally { await f.close(); }
});

test("reading a task in the main conversation includes recent discussion and the latest handoff", async () => {
  let taskId: string;
  let toolResult: string | undefined;
  const f = await fixture({ async complete(input) {
    const last = input.messages.at(-1)!;
    if (last.role === "user") return {
      content: "", tool_calls: [{ id: "synthetic-task-read", name: toolName("work.task.show"), args: { task: taskId } }],
    };
    toolResult = last.content;
    return reply;
  } });
  try {
    const task = await f.task({ title: "Synthetic pre-read target" });
    taskId = task.id;
    const agent = f.credential("pre-read-agent", "agent");
    const command = async (operation: WorkCommand, token?: string) => {
      const body = WorkCommandRequest.parse({ request_id: randomUUID(), operation });
      const response = await f.api("/v2/work/commands", "POST", body, token);
      expect(response.status).toBe(200);
      return WorkCommandResult.parse(await response.json());
    };
    for (let index = 0; index < 6; index++) {
      await command({ op: "work.task.comment", args: { task: taskId, body: "Older discussion " + index } });
    }
    const long = "界🙂\\\"\n".repeat(600);
    await command({ op: "work.task.comment", args: { task: taskId, body: long } });
    const preRead = "Pre-read: the result passed the synthetic checks.";
    const saved = await command({ op: "work.task.comment", args: { task: taskId, body: preRead } }, agent.token);
    if (saved.kind !== "comment") throw new Error("Expected a comment");
    await command({ op: "work.task.hand", args: {
      task: taskId, expected_revision: task.revision, to: "external", note: "Waiting for synthetic sign-off",
    } });
    const detail = WorkTaskDetail.parse(await (await f.api("/v2/work/tasks/" + taskId, "GET")).json());

    const conversation = AssistantMain.parse(await (await f.ensure()).json()).conversation;
    const chat = AssistantChatResult.parse(await (await f.chat({ conversation, message: "Read the task status" })).json());
    expect(chat.turn.status).toBe("done");
    const { item } = JSON.parse(toolResult!);
    expect(item.comments.at(-1)).toEqual({
      id: saved.comment.id, author: agent.actor.id, author_role: "agent", created: saved.comment.created, body: preRead,
    });
    const humanComment = item.comments.at(-2);
    expect(humanComment).toMatchObject({ author: f.owner.actor.id, author_role: "human" });
    expect(humanComment.body.length).toBeLessThan(long.length);
    expect(long.startsWith(humanComment.body)).toBe(true);
    expect(humanComment.body.isWellFormed()).toBe(true);
    expect(item.comments.length).toBeLessThanOrEqual(5);
    expect(Buffer.byteLength(JSON.stringify(item.comments))).toBeLessThanOrEqual(1600);
    expect(item.comments.some((comment: { id: string }) => comment.id === detail.comments[0]!.id)).toBe(false);
    expect(item.latest_handoff).toEqual({
      at: detail.turns.at(-1)!.at, from: "human", to: "external", reason: "waiting", note: "Waiting for synthetic sign-off",
    });
  } finally { await f.close(); }
});

test("main chat survives a real reader disconnect, saves the final answer and never replays on reopen", async () => {
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const f = await fixture({ async complete(_, options) {
    calls++;
    options.token("partial");
    await release.promise;
    options.signal?.throwIfAborted();
    options.token(" after disconnect");
    return reply;
  } });
  try {
    const { conversation } = AssistantMain.parse(await (await f.ensure()).json());
    const input = { conversation, request_id: randomUUID(), message: "Continue in background", keep_running: true };
    const path = `/v2/assistant/conversations/${conversation}/messages`;
    const page = async () => AssistantMessagePage.parse(await (await f.api(path + "?include_latest_turn=1", "GET")).json());
    const response = await f.chat(input, "application/x-ndjson");
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await Bun.sleep(40);
    expect((await page()).latest_turn?.status).toBe("running");
    expect(await (await f.api(path, "GET")).json()).not.toHaveProperty("latest_turn");
    release.resolve();
    let saved = await page();
    for (let i = 0; i < 100 && saved.latest_turn?.status === "running"; i++) {
      await Bun.sleep(10);
      saved = await page();
    }
    expect(saved.latest_turn).toMatchObject({ request_id: input.request_id, status: "done" });
    expect(saved.messages.map(m => m.content)).toEqual([input.message, reply.content]);
    expect(AssistantChatResult.parse(await (await f.chat(input)).json()).turn.id).toBe(saved.latest_turn!.id);
    expect(calls).toBe(1);
    expect((await f.api(path + "?include_latest_turn=0", "GET")).status).toBe(400);
    expect((await f.chat({ keep_running: true, message: "Missing conversation" })).status).toBe(400);
    await f.restart();
    expect((await page()).messages).toEqual(saved.messages);
  } finally { release.resolve(); await f.close(); }
});

test("only the owner can explicitly stop the matching background request; stale stops are harmless", async () => {
  const f = await fixture({ async complete(_, { signal, token }) {
    token("waiting");
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    return reply;
  } });
  try {
    const { conversation } = AssistantMain.parse(await (await f.ensure()).json());
    const start = async () => {
      const input = { conversation, request_id: randomUUID() };
      const stream = await f.chat({ ...input, keep_running: true, message: "Wait for stop" }, "application/x-ndjson");
      const reader = stream.body!.getReader();
      await reader.read();
      return { input, reader };
    };
    const stop = (input: object, token?: string) => f.api("/v2/assistant/chat/stop", "POST", input, token);
    const first = await start();
    expect((await stop(first.input, f.credential("agent", "agent").token)).status).toBe(403);
    expect([403, 404]).toContain((await stop(first.input, f.credential("other").token)).status);
    expect((await stop({ ...first.input, request_id: randomUUID() })).status).toBe(404);
    expect((await stop({ ...first.input, extra: true })).status).toBe(400);
    expect((await stop(first.input)).status).toBe(200);
    while (!(await first.reader.read()).done) { /* terminal frame */ }
    const second = await start();
    expect(await (await stop(first.input)).json()).toMatchObject({ status: "cancelled" });
    const page = await f.api(`/v2/assistant/conversations/${conversation}/messages?include_latest_turn=1`, "GET");
    expect(AssistantMessagePage.parse(await page.json()).latest_turn).toMatchObject({ status: "running", request_id: second.input.request_id });
    expect((await stop(second.input)).status).toBe(200);
    while (!(await second.reader.read()).done) { /* terminal frame */ }
  } finally { await f.close(); }
});

test("main inputs survive restart, preserve 20 separate scenes, and claim only the ready head once",async()=>{
  let calls=0;
  const f=await fixture({async complete(){calls++;return reply}});
  try {
    const {conversation}=AssistantMain.parse(await (await f.ensure()).json());
    const path="/v2/assistant/inputs";
    const post=(body:unknown,token?:string)=>f.api(path,"POST",body,token);
    const list={action:"list",conversation,pending:true};
    const read=async(body:unknown)=>MainInputPage.parse(await (await post(body)).json()).items;
    const entries=Array.from({length:20},(_,i)=>MainInputCommand.parse({
      action:"accept",conversation,request_id:randomUUID(), message:"  Synthetic burst "+i+"  ",sent:new Date().toISOString(),
      attachments:i===1?1:0,focus:{scene:{desk:i%2?"desk_00000000000000000000000002":"free",revision:i+1,captured_at:new Date().toISOString(),timezone:"UTC",displayed:[]}}
    }));
    const first=entries[0]!,second=entries[1]!;
    for(const [i,item] of entries.entries()) expect((await read(item))[0]).toMatchObject({seq:i+1,status:"waiting"});
    expect(calls).toBe(0);
    expect((await read(first))[0]?.seq).toBe(1);
    expect((await post({...first,message:"collision"})).status).toBe(409);
    expect((await post(list,f.credential("another").token)).status).toBe(404);
    expect((await post(list,f.credential("robot","agent").token)).status).toBe(403);
    await f.restart();
    expect(JSON.stringify(await read(list))).not.toContain("Synthetic");
    const pending=await read({...list,text:true});
    expect(pending).toHaveLength(20);
    const run=(i:number)=>{
      const {request_id,message,focus}=pending[i]!.input!;
      return {request_id,conversation,message,focus,keep_running:true,workbench_receipts:true};
    };
    expect(pending[0]?.input?.focus?.scene?.desk).toBe("free");
    expect(pending[1]?.input?.focus?.scene?.desk).toBe("desk_00000000000000000000000002");
    expect((await f.chat(run(2))).status).toBe(409);
    expect((await f.chat({...run(0),message:"different"})).status).toBe(409);
    expect((await f.chat(run(0))).status).toBe(200);
    expect((await f.chat(run(0))).status).toBe(200);
    expect(calls).toBe(1);
    expect((await read(first))[0]?.status).toBe("done");
    expect((await f.chat(run(1))).status).toBe(409);
    const upload={name:"sample.pdf",data:Buffer.from("%PDF-synthetic").toString("base64"),index:0,request_id:second.request_id};
    expect((await f.api("/v2/desk/material","POST",upload)).status).toBe(200);
    expect((await read(second))[0]?.uploaded).toEqual([0]);
    expect((await f.chat(run(1))).status).toBe(200);
    const withdraw={action:"withdraw",conversation,request_id:entries[2]!.request_id};
    expect((await read(withdraw))[0]?.status).toBe("withdrawn");
    expect((await f.chat(run(2))).status).toBe(409);
    expect((await post({...withdraw,request_id:first.request_id})).status).toBe(409);
    expect(await read(list)).toHaveLength(17);
    expect(calls).toBe(2);
  } finally {await f.close()}
});

test("fast supplements arrive after a complete tool batch and never replay as normal questions",async()=>{
  let inject:()=>Promise<void>,step=0;
  const f=await fixture({async complete(input){
    if(step++===0){
      await inject();
      return {content:"",tool_calls:[{id:"list",name:toolName("work.task.list"),args:{}}]};
    }
    expect(input.messages.at(-2)?.role).toBe("tool");
    expect(input.messages.at(-1)).toMatchObject({role:"user"});
    expect(input.messages.at(-1)?.content).toContain("verify this");
    return reply;
  }});
  try {
    const {conversation}=AssistantMain.parse(await (await f.ensure()).json());
    const post=async(args:object)=>MainInputPage.parse(await (await f.api("/v2/assistant/inputs","POST",{conversation,...args})).json()).items;
    const input={request_id:randomUUID(),conversation,message:"look up tasks"};
    const base={action:"accept",attachments:0,sent:new Date().toISOString()};
    await post({...base,...input});
    inject=async()=>{
      const extra={...base,message:"verify this",request_id:randomUUID(),reply_to:{role:"user",request_id:input.request_id},route:{kind:"fast"}};
      expect((await post(extra))[0]?.delivery).toBe("pending");
      expect((await post(extra))[0]?.delivery).toBe("pending");
    };
    const result=await f.chat({...input,keep_running:true,workbench_receipts:true});
    expect(AssistantChatResult.parse(await result.json()).turn.status).toBe("done");
    expect(step).toBe(2);
    expect(await post({action:"list",pending:true})).toHaveLength(0);
    expect((await post({action:"list"})).map(x=>x.delivery)).toEqual([undefined,"delivered"]);
  }finally{await f.close()}
});

test("a running stream does not block acceptance or let a late stop affect its successor",async()=>{
  const f=await fixture({async complete(_,opts){
    opts.token("waiting");
    await new Promise<void>(resolve=>opts.signal!.addEventListener("abort",()=>resolve(),{once:true}));
    return reply;
  }});
  try {
    const {conversation}=AssistantMain.parse(await (await f.ensure()).json());
    const post=async(args:object)=>MainInputPage.parse(await (await f.api("/v2/assistant/inputs","POST",{conversation,...args})).json()).items;
    const accept=async(message:string)=>{
      const input={request_id:randomUUID(),conversation,message};
      await post({...input,action:"accept",attachments:0,sent:new Date().toISOString()});
      return input;
    };
    const one=await accept("first");
    const response=await f.chat({...one,keep_running:true,workbench_receipts:true},"application/x-ndjson");
    const reader=response.body!.getReader();
    await reader.read();
    const two=await accept("second");
    expect((await post({action:"list",pending:true})).map(x=>x.status)).toEqual(["running","waiting"]);
    const stop={conversation,request_id:one.request_id};
    expect((await f.api("/v2/assistant/chat/stop","POST",stop)).status).toBe(200);
    while(!(await reader.read()).done) { /* wait for committed terminal state */ }
    expect((await post({action:"list",pending:true})).map(x=>x.request_id)).toEqual([two.request_id]);
    expect((await post({action:"list",request_id:one.request_id}))[0]?.turn).toBeDefined();
  } finally {await f.close()}
});

test("global discussion follows stable origins, paging, replies and a return to the same desk", async()=>{
  const calls:AssistantModelRequest[]=[];
  const f=await fixture({async complete(input){calls.push(input);return {...reply,content:"answer-"+calls.length}}});
  try {
    const {conversation}=AssistantMain.parse(await (await f.ensure()).json());
    const a="desk_00000000000000000000000001",b="desk_00000000000000000000000002";
    const path="/v2/assistant/discussion";
    const get=async(query:object={})=>DiscussionPage.parse(await(await f.api(path,"POST",{conversation,...query})).json());
    async function send(desk:string,ref?:string){
      const request_id=randomUUID();
      const focus={scene:{desk,revision:1,captured_at:new Date().toISOString(),timezone:"UTC",displayed:[]}};
      const data={conversation,request_id,message:"same words",focus,...(ref?{reply_to:{request_id:ref,role:"assistant"}}:{})};
      expect((await f.api("/v2/assistant/inputs","POST",{...data,action:"accept",sent:new Date().toISOString(),attachments:0})).status).toBe(200);
      const r=await f.chat({...data,keep_running:true,workbench_receipts:true});
      expect(AssistantChatResult.parse(await r.json()).turn.status).toBe("done");
      return request_id;
    }
    const first=await send(a);await send(b);await send(a,first);
    const page=await get();
    expect(page.items.map(i=>i.desk)).toEqual([a,b,a]);
    expect(page.items[2]!.reply_to?.request_id).toBe(first);
    expect(page.items[2]!.question.content).toBe("same words");
    expect(JSON.stringify(calls[2]?.messages)).toContain("answer-1");
    expect(JSON.stringify(calls[2]?.messages)).not.toContain("answer-2");
    expect((await get({desk:a})).items).toHaveLength(2);
    expect((await get({before:page.items[1]!.turn})).items[0]!.request_id).toBe(first);
    expect((await f.api(path,"POST",{conversation},f.credential("other").token)).status).toBe(404);
    expect((await f.api(path,"POST",{conversation},f.credential("agent","agent").token)).status).toBe(403);
    expect((await f.api("/v2/assistant/inputs","POST",{action:"accept",conversation,request_id:randomUUID(),
      message:"unknown",sent:new Date().toISOString(),attachments:0,reply_to:{request_id:randomUUID(),role:"assistant"}})).status).toBe(404);
    for(let i=0;i<19;i++)await send(b);
    const last=await get();
    expect(last.items).toHaveLength(20);
    expect((await get({before:last.before})).items).toHaveLength(2);
    expect((await get({desk:a})).items[0]?.request_id).toBe(first);
  } finally {await f.close()}
});

test("deployment drains the admitted stream, rejects new generation and preserves exactly one saved exchange", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let calls = 0;
  const f = await fixture({ async complete(_input, options) {
    calls++;
    options.token("partial");
    started.resolve();
    await release.promise;
    return reply;
  } });
  try {
    const { conversation } = AssistantMain.parse(await (await f.ensure()).json());
    const request_id = randomUUID();
    const stream = f.chat({request_id, conversation, message:"fixture", keep_running:true}, "application/x-ndjson").then(events);
    await started.promise;
    const stopping = f.hub.stop(3000);
    const refused = await f.chat({conversation, message:"second"});
    expect(refused.status).toBe(503);
    expect(ApiError.parse(await refused.json()).error.reason).toBe("chat-not-admitted");
    const alreadySaved = await f.chat({request_id, conversation, message:"fixture", keep_running:true});
    expect(alreadySaved.status).toBe(503);
    expect(await alreadySaved.text()).toBe("");
    release.resolve();
    expect((await stream).at(-1)?.type).toBe("result");
    await stopping;
    await f.restart();
    const saved = AssistantConversationDetail.parse(await (await f.api(`/v2/assistant/conversations/${conversation}`, "GET")).json());
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]).toMatchObject({request_id, status:"done"});
    expect(saved.messages.map(m => m.role)).toEqual(["user", "assistant"]);
    expect(calls).toBe(1);
  } finally { release.resolve(); await f.close(); }
});

test("glasses: independent questions see pending speech as facts, recover by exact owner request, preserve ordinary exclusion", async () => {
  const calls: AssistantModelRequest[] = [];
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const f = await fixture({ async complete(input) {
    calls.push(input);
    if (calls.length === 1) { entered.resolve(); await held.promise; }
    return reply;
  } });
  const glasses = { sent: "2026-12-28T17:00:00Z", timezone: "Asia/Shanghai" };
  const first = { request_id: randomUUID(), glasses, message: "深圳天气", keep_running: true };
  const lookup = (token?: string) => f.api("/v2/assistant/chat/receipt", "POST", { request_id: first.request_id }, token);
  try {
    const pending = f.chat(first);
    await Promise.race([entered.promise, pending.then(r => { throw new Error(String(r.status)); })]);
    const running = AssistantChatResult.parse(await (await lookup()).json());
    expect(running.turn.status).toBe("running");
    expect((await lookup(f.credential("other").token)).status).toBe(404);
    expect((await lookup(f.credential("robot", "agent").token)).status).toBe(403);
    expect((await f.chat({ conversation: running.conversation.id, message: "desktop" })).status).toBe(409);
    const next = AssistantChatResult.parse(await (await f.chat({ glasses, keep_running: true, message: "明天呢" })).json());
    expect(next.turn.status).toBe("done");
    expect(next.conversation.id).toBe(running.conversation.id);
    const messages = calls[1]!.messages;
    const users = messages.filter(m => m.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]!.content).toContain("Respond only to the current utterance");
    expect(users[0]!.content).toContain("Earlier unanswered utterances");
    expect(users[0]!.content).toContain("深圳天气");
    expect(users[0]!.content.endsWith(JSON.stringify("明天呢"))).toBe(true);
    expect(next.messages[0]!.content).toBe("明天呢");
    expect(JSON.stringify(messages)).toContain("深圳天气");
    expect(JSON.stringify(messages)).toContain("2026-12-29");
    expect((await f.chat({ glasses, keep_running: true, message: "另一个问题" })).status).toBe(200);
    held.resolve();
    const result = AssistantChatResult.parse(await (await pending).json());
    expect(AssistantChatResult.parse(await (await lookup()).json()).turn).toEqual(result.turn);
    expect((await f.chat(first)).status).toBe(200);
    expect(calls.length).toBe(3);
    expect((await f.chat({ glasses, keep_running: true, message: "你好" })).status).toBe(200);
    expect(calls[3]!.messages.at(-1)!.content).not.toContain("Earlier unanswered utterances");
  } finally { held.resolve(); await f.close(); }
});

test("glasses: four active requests maximum, stopping one leaves the other three running", async () => {
  const gate = Promise.withResolvers<void>();
  const f = await fixture({ async complete(_, { signal, token }) {
    token("waiting");
    await Promise.race([gate.promise, new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }))]);
    return reply;
  } });
  try {
    const input = { keep_running: true, message: "fixture",
      glasses: { sent: "2026-12-29T11:00:00Z", timezone: "Asia/Shanghai" } };
    const ids = Array.from({ length: 4 }, () => randomUUID());
    const streams = [];
    for (const request_id of ids) {
      const response = await f.chat({ ...input, request_id }, "application/x-ndjson");
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      streams.push(reader);
    }
    expect((await f.chat(input)).status).toBe(409);
    const { conversation } = AssistantMain.parse(await (await f.ensure()).json());
    expect((await f.api("/v2/assistant/chat/stop", "POST", { conversation, request_id: ids[1] })).status).toBe(200);
    while (!(await streams[1]!.read()).done) { /* stopped */ }
    for (const request_id of ids.filter(id => id !== ids[1])) {
      const response = await f.api("/v2/assistant/chat/receipt", "POST", { request_id });
      expect(AssistantChatResult.parse(await response.json()).turn.status).toBe("running");
    }
    gate.resolve();
    for (const stream of streams) while (!(await stream.read()).done) { /* drain */ }
  } finally { gate.resolve(); await f.close(); }
});

test("glasses overlap at most two adjacent web reads and return tool messages in call order", async () => {
  let active = 0, peak = 0;
  const finished: string[] = [];
  const inputs: AssistantModelRequest[] = [];
  const model: AssistantModel & { searchWeb(query: string): Promise<unknown> } = {
    async searchWeb(query) {
      peak = Math.max(peak, ++active);
      await Bun.sleep(query === "first" ? 50 : 1);
      finished.push(query);
      active--;
      return { results: [{ title: query, url: "https://example.org/" + query, excerpt: query }] };
    },
    async complete(input) {
      inputs.push(input);
      if (inputs.length > 1) return reply;
      return { content: "", tool_calls: ["first","second","third"].map(query =>
        ({ name: "web__search", id: query, args: { query } })) };
    },
  };
  const f = await fixture(model);
  try {
    const result = AssistantChatResult.parse(await (await f.chat({ message: "Compare", keep_running: true,
      glasses: { sent: "2026-12-29T11:00:00Z", timezone: "Asia/Shanghai" } })).json());
    expect(result.turn.status).toBe("done");
    expect(peak).toBe(2);
    expect(finished).toEqual(["second","first","third"]);
    const ordered = inputs[1]!.messages.filter(m => m.role === "tool");
    expect(ordered.map(m => JSON.parse(m.content).results[0].title)).toEqual(["first","second","third"]);
    expect(result.messages.filter(m => m.role === "tool").map(m => m.tool_call)).toEqual(ordered.map(m => m.tool_call_id));
  } finally { await f.close(); }
});

test("ordinary main keeps sequential web reads and a failed lookup does not suppress the next", async () => {
  let active = 0, peak = 0, step = 0;
  const model = {
    async searchWeb(query: string) {
      peak = Math.max(peak, ++active);
      await Bun.sleep(5);
      active--;
      if (query === "bad") throw new Error("synthetic outage");
      return { results: [{ title: query, url: "https://example.org/test", excerpt: query }] };
    },
    async complete() {
      if (++step > 1) return reply;
      return { content: "", tool_calls: ["bad","good"].map(query =>
        ({ name: "web__search", id: query, args: { query } })) };
    },
  };
  const f = await fixture(model);
  try {
    const { conversation } = AssistantMain.parse(await (await f.ensure()).json());
    const result = AssistantChatResult.parse(await (await f.chat({ conversation, message: "Compare" })).json());
    const outputs = result.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content));
    expect(result.turn.status).toBe("done");
    expect(peak).toBe(1);
    expect(outputs[0].error).toBeDefined();
    expect(outputs[1].results[0].title).toBe("good");
  } finally { await f.close(); }
});

test("glasses bound batched recalls and clarify on a malformed final reply without dispatch", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = await fixture({ async complete(input) {
    inputs.push(input);
    if (inputs.length === 1) return { content: "", tool_calls: ["one","two","three"].map(query =>
      ({ id: query, name: "history__recall", args: { query } })) };
    return { content: "", tool_calls: [{ id: "unwanted", name: "work__delegate", args: {} }] };
  } });
  try {
    const result = AssistantChatResult.parse(await (await f.chat({ message: "Any one of them", keep_running: true,
      glasses: { sent: "2026-12-29T11:00:00Z", timezone: "Asia/Shanghai" } })).json());
    expect(result.turn.status).toBe("done");
    expect(inputs.length).toBe(2);
    expect(inputs[1]!.tools).toHaveLength(0);
    expect(inputs[0]!.messages.at(-1)!.content).toContain("without tools");
    expect(result.messages.at(-1)!.content).toContain("What would you like");
    expect(f.hub.modules.assistantStore.calls(result.turn.id).map(c => [c.name, c.status])).toEqual([
      ["history__recall","succeeded"], ["history__recall","succeeded"], ["history__recall","failed"],
    ]);
  } finally { await f.close(); }
});

test("glasses check proposed delegation against only the current speech before dispatch", async () => {
  for (const [action, verdict] of [
    ["work__delegate", "UNCLEAR"], ["work__delegate", "DIRECT"], ["work__delegate", ""],
    ["work__task__dispatch", "UNCLEAR"], ["writing__save", "UNCLEAR"],
  ] as const) {
    const inputs: AssistantModelRequest[] = [];
    const f = await fixture({ async complete(input) {
      inputs.push(input);
      if (inputs.length === 1) return { content: "", tool_calls: [{ id: "job", name: action,
        args: { title: "Inspect the browser", brief: "unrelated history", to: "codex@test" } }] };
      return inputs.length === 2 ? { content: verdict, tool_calls: [] } : reply;
    } });
    try {
      const message = verdict === "DIRECT" ? "Inspect the browser" : "It froze";
      const result = AssistantChatResult.parse(await (await f.chat({ message, keep_running: true,
        glasses: { sent: "2026-12-29T11:00:00Z", timezone: "Asia/Shanghai" } })).json());
      expect(result.turn.status).toBe("done");
      expect(inputs[1]!.tools).toEqual([]);
      expect(inputs[1]!.messages).toHaveLength(2);
      expect(JSON.parse(inputs[1]!.messages[1]!.content)).toEqual({
        utterance: message, actions: [action === "work__delegate" ? {name: action, title: "Inspect the browser"} : {name:action}],
      });
      expect(f.hub.modules.assistantStore.calls(result.turn.id)).toHaveLength(verdict === "DIRECT" ? 1 : 0);
      if (verdict !== "DIRECT") expect(result.messages.at(-1)!.content).toContain("Which item");
    } finally { await f.close(); }
  }
});
