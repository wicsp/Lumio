import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DeskState, DeskBrief, MainInputPage, DiscussionPage, AssistantMain, TurnDiagnostics, ContextTimeline, ContextInspectorResponse, Actor, ApiError, AssistantChatResult, AssistantConfigView, AssistantToolCall, CAPABILITIES, WorkAttention,
  WorkCommandResult, WorkTask, WorkTaskDetail, Job, NoteDetail, ORIGINAL_CAPABILITY_NAME, Source, toolName } from "@lumio/schema";
import { entityDirectory, parseFrontmatter } from "@lumio/knowledge";
import { writeOriginal } from "@lumio/storage";
import { AssistantError, type AssistantModel } from "@lumio/assistant";
import { startHub } from "../src/server.ts";
import { readConfig } from "../src/config.ts";
import { HubStore } from "../src/store.ts";
import { authorize } from "../src/authorize.ts";
import { AssistantConfiguration } from "../src/assistant-config.ts";
import { assistantConfiguration } from "../src/assistant-setup.ts";
import { modelConfiguration } from "../src/assistant-model.ts";

let temp: string, hub: Awaited<ReturnType<typeof startHub>>, human: string, agent: string, runtime: string, logs: string[];
let model: AssistantModel;
let config: ReturnType<typeof readConfig>;
let sequence = 0;
const requestId = () => `synthetic-r3-request-${++sequence}`;
const url = () => `http://127.0.0.1:${hub.server.port}`;
async function checked<T>(path: string, schema: { parse(value: unknown): T }, body?: unknown, method?: string): Promise<T> {
  const response = await api(path, body, human, method); const value = await response.json();
  if (!response.ok) throw Object.assign(new Error("HTTP failure"), ApiError.parse(value).error);
  return schema.parse(value);
}
const client = () => ({
  assistantChat: (body: unknown) => checked("/v2/assistant/chat", AssistantChatResult, body),
  assistantTools: (id: string) => checked(`/v2/assistant/conversations/${id}/tools`, AssistantToolCall.array()),
  workTask: (id: string) => checked(`/v2/work/tasks/${id}`, WorkTaskDetail),
  undoAssistantTool: (id: string, request_id: string) => checked(`/v2/assistant/tools/${id}/undo`, WorkCommandResult, { request_id }),
  workAttention: () => checked("/v2/work/attention", WorkAttention.array()),
  job: (id: string) => checked(`/v2/execution/jobs/${id}`, Job),
  assistantConfig: () => checked("/v2/assistant/config", AssistantConfigView),
  updateAssistantConfig: (body: unknown) => checked("/v2/assistant/config", AssistantConfigView, body, "PUT"),
  clearAssistantConfig: () => checked("/v2/assistant/config", AssistantConfigView, undefined, "DELETE"),
});
async function api(path: string, body?: unknown, token = human, method = body === undefined ? "GET" : "POST") {
  return fetch(url() + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function command(op: string, args: object, token = human, id = requestId()) {
  const response = await api("/v2/work/commands", { request_id: id, operation: { op, args } }, token);
  expect(response.status).toBe(200); return WorkCommandResult.parse(await response.json());
}
async function task(args: object = {}) {
  const result = await command("work.task.create", { title: "Synthetic task", ...args });
  if (result.kind !== "task") throw new Error("task expected"); return result.task;
}
async function dispatch(id: string, args: object = {}) {
  const result = await command("work.task.dispatch", { to: "pi@server", task: id, ...args });
  if (result.kind !== "job") throw new Error("job expected"); return result.job;
}
async function finish(job: Job, status: "done" | "waiting_for_human" | "failed" | "unknown") {
  expect((await api("/v1/runtime/ack", { accepted: [job.spec.id] }, runtime)).status).toBe(200);
  expect((await api("/v1/runtime/results", { job: job.spec.id, lease: job.spec.lease, status, finished: new Date().toISOString(),
    report: "Synthetic report ".repeat(60), ...(status === "waiting_for_human" ? { question: "Which synthetic input?" } : {}) }, runtime)).status).toBe(200);
}
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "lumio-r3-")); logs = [];
  const vault = join(temp, "vault"); await cp(new URL("../../../fixtures/query-vault", import.meta.url), vault, { recursive: true });
  const store = await HubStore.open(join(temp, "state"));
  store.createActor("owner", "human"); store.createActor("agent", "agent"); const actor = store.createActor("server", "runtime");
  human = store.createToken("human", "owner"); agent = store.createToken("agent", "agent"); runtime = store.createToken("runtime", "server");
  store.registerRuntime(actor.id, { protocol_version: 2, name: "server", engines: [{ name: "pi", version: "synthetic", sandbox: "none" }], tags: [], max_concurrent: 1 }, new Date());
  store.close();
  model = { async complete() { return { content: "Synthetic reply", tool_calls: [] }; } };
  config = { ...readConfig({ HOME: temp, LUMIO_STATE_DIR: join(temp, "state"), LUMIO_VAULT: vault }), localRuntime: "server", port: 0 };
  hub = await startHub(config, {
    log: line => logs.push(line), assistantModel: { complete: (input, options) => model.complete(input, options) },
  });
});
afterEach(async () => { await hub?.stop(); await rm(temp, { recursive: true, force: true }); });

const actor = Actor.parse({ id: "act_00000000000000000000000001", name: "fixture", role: "agent", created: "2026-01-01T00:00:00Z" });
for (const [op, args, reason] of [
  ["work.task.finish", {}, "agent-operation-not-allowed"],
  ["work.task.reopen", {}, "agent-operation-not-allowed"],
  ["work.task.checkpoint", {}, "agent-operation-not-allowed"],
  ["work.task.hand", { to: "nobody" }, "agent-cannot-hand-to-nobody"],
  ["execution.routine.create", {}, "agent-cannot-change-routines"],
  ["execution.routine.update", {}, "agent-cannot-change-routines"],
  ["approval.proposal.accept", {}, "agent-cannot-decide-proposals"],
  ["approval.proposal.reject", {}, "agent-cannot-decide-proposals"],
  ["work.task.delete", {}, "agent-cannot-delete-or-archive"],
  ["work.project.archive", {}, "agent-cannot-delete-or-archive"],
  ["work.task.acknowledge", {}, "agent-operation-not-allowed"],
] as const) test(`agent refusal: ${op} ${JSON.stringify(args)}`, () => {
  expect(authorize(actor, { operation: op, args })).toEqual({ result: "deny", reason });
  expect(authorize(actor, { operation: "work.command", command: op, args })).toEqual({ result: "deny", reason });
});

test("catalog tools validate arguments, preserve identity, expose todo/create/comment, and return a clear denial to the model", async () => {
  let step = 0, created = "";
  model = { async complete(input) {
    const names = input.tools.map(value => value.name);
    expect(names).toContain(toolName("work.task.list"));
    expect(names).toContain(toolName("work.task.create"));
    expect(names).toContain(toolName("work.task.comment"));
    expect(names).toContain(toolName("work.task.update"));
    expect(names).toContain("web__search");
    expect(names).toContain("tools__list");
    expect(names).toContain("tools__invoke");
    expect(names.length).toBeLessThan(CAPABILITIES.length);
    if (step++ === 0) return { content: "", tool_calls: [{ id: "provider-1", name: toolName("work.task.list"), args: { status: "todo" } }] };
    if (step === 2) { expect(JSON.parse(input.messages.at(-1)!.content)).toEqual([]); return { content: "", tool_calls: [{ id: "provider-2", name: toolName("work.task.create"), args: { title: "From conversation" } }] }; }
    if (step === 3) { created = JSON.parse(input.messages.at(-1)!.content).task.id; return { content: "", tool_calls: [{ id: "provider-3", name: toolName("work.task.comment"), args: { task: created, body: "Synthetic comment" } }] }; }
    if (step === 4) return { content: "", tool_calls: [{ id: "provider-4", name: toolName("work.task.update"), args: { task: created, expected_revision: 1, patch: { status: "done" } } }] };
    const failure = JSON.parse(input.messages.at(-1)!.content); expect(failure.code).toBe("INVALID");
    return { content: "Only you can mark a task done.", tool_calls: [] };
  } };
  const chat = await client().assistantChat({ request_id: requestId(), message: "Make a todo and comment" });
  expect(AssistantChatResult.parse(chat).turn.status).toBe("done");
  const calls = await client().assistantTools(chat.conversation.id);
  expect(calls).toHaveLength(4); expect(calls[1]?.change).toMatchObject({ capability: "work.task.create", target: created, after_revision: 1 });
  expect(calls[2]?.change?.target).toBe(created);
  const detail = await client().workTask(created); expect(detail.task.created_by).toBe(hub.store.assistantActor().id);
  expect(detail.comments[0]?.author).toBe(hub.store.assistantActor().id); expect(detail.task.turn.reason).toBe("todo");
  await expect(hub.modules.capabilities.execute("work.task.create", { title: "x", injected: true }, hub.store.authenticate(`Bearer ${agent}`)! , requestId())).rejects.toMatchObject({ code: "INVALID" });
  await expect(hub.modules.capabilities.execute("work.task.create", { title: "x" }, hub.store.authenticate(`Bearer ${agent}`)!)).rejects.toMatchObject({ code: "INVALID" });
});

test("HTTP agents can read and write low-risk fields but cannot dispatch, approve, acknowledge or set terminal statuses", async () => {
  const created = await command("work.task.create", { title: "Agent created" }, agent);
  if (created.kind !== "task") throw new Error("task expected");
  expect(created.task.created_by).toBe(hub.store.authenticate(`Bearer ${agent}`)!.actor.id);
  for (const to of ["external", "human"] as const) {
    const current = hub.modules.work.task(created.task.id);
    await command("work.task.hand", { task: current.id, expected_revision: current.revision, to, ...(to === "external" ? { note: "Synthetic wait" } : {}) }, agent);
  }
  for (const op of ["work.task.finish", "work.task.reopen", "work.task.hand", "work.task.checkpoint"]) {
    const args = op.endsWith("hand") ? { task: created.task.id, expected_revision: 3, to: "nobody" } : op.endsWith("checkpoint") ? { task: created.task.id, stage: "end", action: "finish" }
      : { task: created.task.id, expected_revision: 3, ...(op.endsWith("finish") ? { outcome: "cancelled" } : {}) };
    const response = await api("/v2/work/commands", { request_id: requestId(), operation: { op, args } }, agent);
    expect(response.status).toBe(403); expect(ApiError.parse(await response.json()).error.reason).toMatch(/^agent-/);
  }
  const proposal = hub.store.createProposal({ op: "exec.privileged", args: { runtime: "act_00000000000000000000000001", job: "job_00000000000000000000000001", argv: ["/bin/true"] } }, "synthetic", hub.store.authenticate(`Bearer ${human}`)!.actor.id);
  const denied = await api(`/v2/approval/proposals/${proposal.id}/accept`, {}, agent); expect(denied.status).toBe(403);
  expect(ApiError.parse(await denied.json()).error.reason).toBe("agent-cannot-decide-proposals");
  for (const path of ["/v2/work/tasks", "/v2/work/projects", "/v2/work/attention", "/v2/execution/routines", "/v2/execution/jobs"]) expect((await api(path, undefined, agent)).status).toBe(200);
  for (const def of CAPABILITIES.filter(value => value.kind === "write")) expect(def.result).toBeDefined();
});

test("assistant can adjust prerequisites through the task update tool while cycles are rejected", async () => {
  const prerequisite = await task({ title: "Existing prerequisite" });
  const added = await task({ title: "New prerequisite" });
  const dependent = await task({ title: "Dependent task", dependencies: [prerequisite.id] });
  let step = 0;
  model = { async complete(input) {
    const update = input.tools.find(tool => tool.name === toolName("work.task.update"));
    expect(update?.description).toContain("patch.dependencies");
    const last = input.messages.at(-1);
    if (step++ === 0) return { content: "", tool_calls: [
      { id: "read", name: toolName("work.task.show"), args: { task: dependent.id } },
    ] };
    if (step === 2) {
      const current = WorkTaskDetail.parse(JSON.parse(last!.content)).task;
      return { content: "", tool_calls: [{ id: "add", name: update!.name, args: {
        task: current.id, expected_revision: current.revision, patch: { dependencies: [...current.dependencies, added.id] },
      } }] };
    }
    if (step === 3) return { content: "", tool_calls: [{ id: "cycle", name: update!.name, args: {
      task: added.id, expected_revision: added.revision, patch: { dependencies: [dependent.id] },
    } }] };
    if (step === 4) {
      expect(JSON.parse(last!.content).code).toBe("CONFLICT");
      return { content: "", tool_calls: [{ id: "remove", name: update!.name, args: {
        task: dependent.id, expected_revision: dependent.revision + 1, patch: { dependencies: [added.id] },
      } }] };
    }
    return { content: "Adjusted prerequisites", tool_calls: [] };
  } };
  const chat = await client().assistantChat({ request_id: requestId(), message: "Adjust these synthetic prerequisites" });
  expect(chat.turn.status).toBe("done");
  const calls = await client().assistantTools(chat.conversation.id);
  expect(calls.map(call => call.status)).toEqual(["succeeded", "succeeded", "failed", "succeeded"]);
  expect(calls[1]?.change?.before).toEqual({ dependencies: [prerequisite.id] });
  const current = (await client().workTask(dependent.id)).task;
  expect(current.dependencies).toEqual([added.id]);
  expect(current.outcome).toBe(dependent.outcome);
  expect((await client().workTask(added.id)).task.dependencies).toEqual([]);
});

test("semantic ranking differences on public notes cannot mark the API turn private", async () => {
  const rank = spyOn(hub.modules.semantic, "search").mockImplementation(async (_owner, lexical) =>
    ({ ...lexical, total: lexical.total + 1 }));
  let step = 0;
  model = { async complete() {
    return step++ === 0 ? { content: "", tool_calls: [{ id:"synthetic", name:"knowledge__note__search",
      args:{query:"English Index",type:"paper"} }] } : {content:"Synthetic answer",tool_calls:[]};
  }};
  const chat = await client().assistantChat({ request_id: requestId(), message: "Search shared fixture" });
  const [call] = await client().assistantTools(chat.conversation.id);
  expect(call?.status).toBe("succeeded");
  expect(call?.private_read).not.toBe(true);
  expect(call?.result).toMatchObject({total:2});
  expect(rank).toHaveBeenCalledTimes(1);
});

test("private reads require the in-process tool closure and a human owner; each read is marked and audited", async () => {
  for (const name of ["knowledge.note.show", "knowledge.note.search", "knowledge.note.links"]) {
    let step = 0;
    model = { async complete() { return step++ === 0 ? { content: "", tool_calls: [{ id: "synthetic", name: toolName(name), args: name.endsWith("search") ? { query: "privateonly" } : { ref: "Private" } }] } : { content: "Synthetic private answer", tool_calls: [] }; } };
    const chat = await client().assistantChat({ request_id: requestId(), message: "Read private fixture" });
    const calls = await client().assistantTools(chat.conversation.id);
    expect(AssistantToolCall.parse(calls[0]).private_read).toBe(true);
    expect(hub.store.db.query("SELECT * FROM audit WHERE operation=? AND execution_result='private-read'").all(name)).toHaveLength(1);
    step = 0;
    const agentOwner = hub.store.authenticate(`Bearer ${agent}`)!.actor.id;
    const agentChat = await hub.modules.assistant.chat({ request_id: requestId(), message: "Read private fixture" }, agentOwner);
    const agentCalls = hub.modules.assistantStore.calls(agentChat.turn.id);
    expect(agentCalls[0]?.private_read).not.toBe(true);
    expect(JSON.stringify(agentCalls)).not.toContain("私密发现");
  }
  expect((await api("/v2/knowledge/notes/Private", undefined, agent)).status).toBe(404);
  expect((await api("/v2/knowledge/notes/Private?include_private=true", undefined, agent)).status).toBe(403);
  const injection = await api("/v2/work/tasks?humanConversation=true", undefined, agent); expect(injection.status).toBe(400);
  // Private reads never become implicit memory.
  expect(await hub.modules.assistant.memories(hub.store.authenticate(`Bearer ${human}`)!.actor.id)).toEqual([]);
});

test("explicit discussion save retains owner statements after an audited personal read", async () => {
  const read = "Read the private fixture";
  const create = "Save this discussion as an Idea and create a public keyboard task.";
  const toolResponse = (name: string, args: Record<string, unknown>) => ({ content: "",
    tool_calls: [{ id: "synthetic", name: toolName(name), args }] });
  let step = 0;
  model = { async complete() {
    switch (step++) {
      case 0: return toolResponse("knowledge.note.show", { ref: "Private" });
      case 1: return { content: "Synthetic private answer for provenance", tool_calls: [] };
      case 2: return toolResponse("knowledge.idea.save_discussion", {});
      case 3: return toolResponse("work.task.create", { title: "Public keyboard task" });
      default: return { content: "Task created", tool_calls: [] };
    }
  } };
  const prior = await client().assistantChat({ request_id: requestId(), message: read });
  expect((await client().assistantTools(prior.conversation.id))[0]?.private_read).toBe(true);
  const current = await client().assistantChat({ request_id: requestId(), message: create, conversation: prior.conversation.id });
  const result = WorkCommandResult.parse((await client().assistantTools(prior.conversation.id)).at(-1)?.result);
  if (result.kind !== "task") throw new Error("Expected a task");
  const note = await checked(`/v2/knowledge/notes/${result.task.references[0]?.id}`, NoteDetail);
  expect(note.frontmatter.derived_from).toEqual([prior.messages[0]!.id,prior.messages.at(-1)!.id,current.messages[0]!.id]);
  expect(note.body).toContain(create);
  expect(note.body).toContain(read);
  expect(note.body).toContain("Synthetic private answer for provenance");
});

test("update changes record nullable before fields; undo uses revision checks, survives retries and refuses conflicts", async () => {
  const created = await task();
  let step = 0;
  model = { async complete() { return step++ === 0 ? { content: "", tool_calls: [{ id: "update", name: toolName("work.task.update"), args: { task: created.id, expected_revision: 1, patch: { title: "Changed", due: "2027-01-01T00:00:00Z" } } }] } : { content: "Updated", tool_calls: [] }; } };
  const chat = await client().assistantChat({ request_id: requestId(), message: "Change task" });
  const call = (await client().assistantTools(chat.conversation.id))[0]!;
  expect(call.change).toMatchObject({ before: { title: created.title, due: null }, after_revision: 2 });
  const undoId = requestId(); const undone = await client().undoAssistantTool(call.id, undoId);
  expect(await client().undoAssistantTool(call.id, undoId)).toEqual(undone);
  const restored = (await client().workTask(created.id)).task; expect(restored.title).toBe(created.title); expect(restored.due).toBeUndefined(); expect(restored.revision).toBe(3);
  expect((await client().assistantTools(chat.conversation.id))[0]?.change?.undone?.by).toBe(hub.store.authenticate(`Bearer ${human}`)!.actor.id);
  await command("work.task.update", { task: created.id, expected_revision: 3, patch: { title: "Human edit" } });
  await expect(client().undoAssistantTool(call.id, requestId())).rejects.toMatchObject({ code: "CONFLICT" });
  expect(hub.modules.work.task(created.id).title).toBe("Human edit");
});

for (const status of ["waiting_for_human", "done", "failed", "unknown"] as const) test(`attention shows ${status} only after application and only for the latest round`, async () => {
  const created = await task(), job = await dispatch(created.id);
  expect(await client().workAttention()).toEqual([]);
  await finish(job, status);
  const attention = WorkAttention.array().parse(await client().workAttention());
  if (status === "done") {
    expect(attention).toEqual([]);
    expect(hub.modules.work.task(created.id)).toMatchObject({outcome:"open",turn:{holder:"nobody",reason:"idle"}});
    await dispatch(created.id);
    return;
  }
  expect(attention).toHaveLength(1); expect(attention[0]?.kind).toBe(status === "waiting_for_human" ? "question" : "failed");
  expect(attention[0]?.summary?.length).toBe(500); expect(attention[0]?.agent).toBe("pi@server");
  if (status === "waiting_for_human") expect(attention[0]?.question).toBe("Which synthetic input?");
  const identity = hub.store.authenticate(`Bearer ${agent}`)!;
  expect((await hub.modules.capabilities.execute("work.attention.list", {}, identity)).result).toEqual(attention);
  await dispatch(created.id); expect(await client().workAttention()).toEqual([]);
});
for (const status of ["done", "cancelled", "paused"] as const) test(`attention disappears when task becomes ${status}`, async () => {
  const created = await task(), job = await dispatch(created.id); await finish(job, "done");
  const current = hub.modules.work.task(created.id);
  await command(status === "paused" ? "work.task.hand" : "work.task.finish", { task: current.id, expected_revision: current.revision, ...(status === "paused" ? { to: "nobody" } : { outcome: status }) });
  expect(await client().workAttention()).toEqual([]);
});
test("hand to human clears attention and records the change; later successful rounds stay open", async () => {
  const created = await task(), job = await dispatch(created.id); await finish(job, "failed");
  const prior = hub.modules.work.task(created.id);
  await command("work.task.hand", { task: created.id, expected_revision: prior.revision, to: "human" }); expect(await client().workAttention()).toEqual([]);
  expect(hub.modules.work.task(created.id)).toMatchObject({ outcome: prior.outcome, turn: { holder: "human", reason: "todo" }, revision: prior.revision + 1 });
  expect(hub.modules.work.detail(created.id).turns.at(-1)?.by).toBe(hub.store.authenticate(`Bearer ${human}`)!.actor.id);
  await hub.stop();
  hub = await startHub({ ...readConfig({ HOME: temp, LUMIO_STATE_DIR: join(temp, "state") }), localRuntime: "server", port: 0 }, { log() {} });
  expect(await client().workAttention()).toEqual([]);
  expect(hub.modules.work.task(created.id).created_by).toBe(hub.store.authenticate(`Bearer ${human}`)!.actor.id);
  const next = await dispatch(created.id); await finish(next, "done"); expect(await client().workAttention()).toEqual([]); expect(hub.modules.work.task(created.id).turn.round).toBe(2);
});
test("answer and continue commits once; failure rolls back the comment, job, execution and receipt", async () => {
  const created = await task();
  const audit = hub.store.audit.bind(hub.store); let fail = true;
  hub.store.audit = (...args) => { if (args[1] === "work.command" && fail) { fail = false; throw new Error("synthetic audit failure"); } return audit(...args); };
  const payload = { request_id: requestId(), operation: { op: "work.task.dispatch", args: { task: created.id, to: "pi@server", comment: "Synthetic answer" } } };
  expect((await api("/v2/work/commands", payload)).status).toBe(500);
  expect(hub.modules.work.detail(created.id)).toMatchObject({ comments: [], executions: [], task: { turn: { holder: "human", reason: "todo" } } });
  expect(hub.store.db.query("SELECT * FROM jobs").all()).toEqual([]);
  expect((await api("/v2/work/commands", payload)).status).toBe(200);
  expect((await api("/v2/work/commands", payload)).status).toBe(200);
  const detail = await client().workTask(created.id); expect(detail.comments).toHaveLength(1); expect(detail.executions).toHaveLength(1);
  expect(detail.executions[0]?.input_snapshot).toContain("Synthetic answer");
  const job = await client().job(detail.executions[0]!.job);
  if (job.spec.run.kind !== "agent") throw new Error("agent job expected");
  expect(job.spec.run.prompt).toContain("start the report with one short plain-text sentence before any headings");
  expect(job.spec.run.prompt).toContain("Result / Changes / Verification");
  const bad = { ...payload, request_id: requestId() }; expect((await api("/v2/work/commands", bad)).status).toBe(409); expect((await client().workTask(created.id)).comments).toHaveLength(1);
});

test("config API validates before writing, reloads the next conversation immediately, and never exposes the key", async () => {
  const key = "synthetic-model-private-credential"; const seen: unknown[] = [];
  const modelServer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
    const body = await request.json() as Record<string, unknown>; seen.push(body);
    return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: `model:${body.model}` } }] });
  } });
  try {
    expect(await client().assistantConfig()).toEqual({ api_key_set: false, managed: true });
    expect((await api("/v2/assistant/config", undefined, agent)).status).toBe(403);
    const input = { base_url: `${modelServer.url}v1`, model: "synthetic-new-model", api_key: key };
    const view = AssistantConfigView.parse(await client().updateAssistantConfig(input)); expect(view.api_key_set).toBe(true); expect(JSON.stringify(view)).not.toContain(key);
    const path = join(temp, ".config/lumio/hub.env"); expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).toContain(key);
    const chat = await client().assistantChat({ request_id: requestId(), message: "Which model?" }); expect(chat.messages.at(-1)?.content).toBe("model:synthetic-new-model");
    expect(seen).toHaveLength(2); expect(JSON.stringify(logs)).not.toContain(key); expect(JSON.stringify(hub.store.db.query("SELECT * FROM audit").all())).not.toContain(key);
    const preserved = await readFile(path, "utf8");
    const invalid = await api("/v2/assistant/config", { ...input, base_url: "http://user:password@invalid", check: false }, human, "PUT");
    expect(invalid.status).toBe(400); expect(ApiError.parse(await invalid.json()).error.reason).toBe("assistant-config-address"); expect(await readFile(path, "utf8")).toBe(preserved);
    await client().updateAssistantConfig({ ...input, api_key: undefined, model: "retained-key" });
    expect((await client().assistantConfig()).api_key_set).toBe(true);
    await hub.stop();
    hub = await startHub({ ...readConfig({ HOME: temp, LUMIO_STATE_DIR: join(temp, "state") }), port: 0 }, { log: line => logs.push(line) });
    expect((await client().assistantConfig()).model).toBe("retained-key");
    expect((await client().assistantChat({ request_id: requestId(), message: "After restart" })).messages.at(-1)?.content).toBe("model:retained-key");
    await client().clearAssistantConfig(); expect(await client().assistantConfig()).toEqual({ api_key_set: false, managed: true });
    // 重启时旧设置已迁成账号的 API Profile；清除旧设置后，不带 Profile 的对话改用这个 Profile（ADR 0083）。
    const afterClear = await client().assistantChat({ request_id: requestId(), message: "After clear" });
    expect(afterClear.turn.status).toBe("done"); expect(afterClear.messages.at(-1)?.content).toBe("model:retained-key");
  } finally { await modelServer.stop(true); }
});

for (const [status, reason] of [[401, "auth"], [403, "auth"], [400, "model"], [404, "model"], [500, "address"], [200, "response"]] as const) test(`config ${status} failure is sanitized and never writes (${reason})`, async () => {
  const key = "synthetic-key-not-for-errors";
  const manager = new AssistantConfiguration({ home: temp, fetch: (async () => new Response(key, { status })) as unknown as typeof fetch });
  await manager.load();
  await expect(manager.update({ base_url: "https://synthetic.invalid/v1", model: "fake", api_key: key })).rejects.toMatchObject({ code: "INVALID", details: { reason: `assistant-config-${reason}` } });
  expect(manager.view()).toEqual({ api_key_set: false, managed: true });
  expect(await Bun.file(manager.path).exists()).toBe(false);
});
test("externally injected model configuration is read-only; skip-check, key clearing and timeout use the shared implementation", async () => {
  const external = modelConfiguration({ LUMIO_ASSISTANT_BASE_URL: "http://127.0.0.1:1/v1", LUMIO_ASSISTANT_MODEL: "external", LUMIO_ASSISTANT_API_KEY: "synthetic" })!;
  const manager = new AssistantConfiguration({ home: temp, external }); await manager.load();
  expect(manager.view()).toMatchObject({ managed: false, api_key_set: true });
  await expect(manager.update({ base_url: external.baseUrl, model: "other", check: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(manager.clear()).rejects.toMatchObject({ code: "FORBIDDEN" });
  const local = new AssistantConfiguration({ home: temp, fetch: (async (_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("synthetic private failure"))))) as unknown as typeof fetch, timeoutMs: 5 });
  await expect(local.update({ base_url: external.baseUrl, model: "other" })).rejects.toMatchObject({ details: { reason: "assistant-config-timeout" } });
  await local.update({ base_url: external.baseUrl, model: "other", api_key: "fixture-key", check: false });
  await local.update({ base_url: external.baseUrl, model: "other", clear_api_key: true, check: false }); expect(local.view().api_key_set).toBe(false);
});

test("CLI setup/status/clear use the running Hub with no service restart", async () => {
  await mkdir(join(temp, ".config/lumio"), { recursive: true });
  await writeFile(join(temp, ".config/lumio/config.json"), JSON.stringify({ hub_url: url(), token: human }));
  const lines: string[] = [], options = { home: temp, log: (line: string) => lines.push(line), stdin: async () => "synthetic-cli-key", run: async () => { throw new Error("must not restart"); } };
  await assistantConfiguration(["setup", "--base-url", "http://127.0.0.1:1/v1", "--model", "cli-fake", "--api-key-stdin", "--skip-check"], options);
  expect(await client().assistantConfig()).toMatchObject({ model: "cli-fake", api_key_set: true });
  await assistantConfiguration(["status"], options); expect(lines.join(" ")).toContain("cli-fake"); expect(lines.join(" ")).not.toContain("synthetic-cli-key");
  await assistantConfiguration(["clear"], options); expect((await client().assistantConfig()).api_key_set).toBe(false);
});


test("CLI attention, answer-and-continue and hand expose contract JSON", async () => {
  async function cli(args: string[]) {
    const child = Bun.spawn([process.execPath, new URL("../../cli/src/main.ts", import.meta.url).pathname, ...args], {
      env: { HOME: temp, PATH: process.env.PATH, LUMIO_LANG: "zh", LUMIO_HUB_URL: url(), LUMIO_TOKEN: human }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(stderr).toBe(""); expect(code).toBe(0); return JSON.parse(stdout);
  }
  const created = await task();
  const job = Job.parse(await cli(["task", "continue", created.id, "--to", "pi@server", "--comment", "Synthetic CLI answer", "--json", "--request-id", "synthetic-cli-continue"]));
  expect(hub.modules.work.detail(created.id).comments[0]?.body).toBe("Synthetic CLI answer");
  await finish(job, "done"); expect(WorkAttention.array().parse(await cli(["attention", "--json"]))).toHaveLength(0);
  WorkCommandResult.parse(await cli(["task", "hand", created.id, "--to", "human", "--json"]));
  expect(await cli(["attention", "--json"])).toEqual([]);
});

test("HTTP config from outside environment reports unmanaged and refuses both update and clear", async () => {
  await hub.stop();
  hub = await startHub({ ...readConfig({ HOME: temp, LUMIO_STATE_DIR: join(temp, "state"), LUMIO_ASSISTANT_BASE_URL: "http://127.0.0.1:1/v1", LUMIO_ASSISTANT_MODEL: "injected", LUMIO_ASSISTANT_API_KEY: "synthetic-external-key" }), port: 0 }, { log: line => logs.push(line) });
  expect(await client().assistantConfig()).toMatchObject({ model: "injected", managed: false, api_key_set: true });
  await expect(client().updateAssistantConfig({ base_url: "http://127.0.0.1:1/v1", model: "other", check: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(client().clearAssistantConfig()).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(JSON.stringify(logs)).not.toContain("synthetic-external-key");
});


test("catalog read endpoints validate their results, and project writes preserve their actors", async () => {
  const project = await command("work.project.create", { title: "Synthetic project", goal: "Original goal" }, agent);
  if (project.kind !== "project") throw new Error("project expected");
  const update = await command("work.project.update", { project: project.project.id, expected_revision: 1, patch: { goal: null } });
  if (update.kind !== "project") throw new Error("project expected");
  const created = await task({ project: project.project.id }); const job = await dispatch(created.id);
  const identity = hub.store.authenticate(`Bearer ${agent}`)!;
  const vault = join(temp, "vault");
  const fixture = new URL("../../../fixtures/i1-inbox/", import.meta.url);
  const sourceBytes = await readFile(new URL("source.md", fixture));
  const source = Source.parse(parseFrontmatter(sourceBytes).data);
  await mkdir(join(vault, entityDirectory("source")), { recursive: true });
  await writeFile(join(vault, entityDirectory("source"), "Synthetic article.md"), sourceBytes);
  await writeOriginal(vault, {
    of: source.id, title: source.title, captured: source.created, extractor: "pasted@1",
    body: await readFile(new URL("original.md", fixture), "utf8"),
  });
  const args: Record<string, object> = {
    [ORIGINAL_CAPABILITY_NAME]: { ref: source.id },
    "knowledge.note.search": { query: "index" }, "knowledge.note.show": { ref: "Main" }, "knowledge.note.links": { ref: "Main" },
    "work.task.list": {}, "work.task.show": { task: created.id }, "work.project.list": {}, "work.project.show": { project: project.project.id },
    "execution.target.list": {}, "execution.job.list": {}, "execution.job.show": { job: job.spec.id }, "execution.routine.list": {}, "approval.proposal.list": {}, "work.attention.list": {},
  };
  for (const def of CAPABILITIES.filter(value => value.kind === "read")) {
    const result = await hub.modules.capabilities.execute(def.name, args[def.name], identity);
    expect(def.result.safeParse(result.result).success).toBe(true);
  }
  const latest = await checked(`/v2/execution/jobs?limit=1`, Job.array()); expect(latest[0]?.spec.id).toBe(job.spec.id);
  expect(await checked(`/v2/execution/jobs/${job.spec.id}`, Job)).toEqual(job);
  const stored = hub.modules.work.project(project.project.id);
  expect(stored.created_by).toBe(identity.actor.id); expect(stored.updated_by).toBe(hub.store.authenticate(`Bearer ${human}`)!.actor.id); expect(stored.goal).toBeUndefined();
});

test("an intervening human edit conflicts with the first undo without overwriting it", async () => {
  const created = await task(); let step = 0;
  model = { async complete() { return step++ === 0 ? { content: "", tool_calls: [{ id: "synthetic", name: toolName("work.task.update"), args: { task: created.id, expected_revision: 1, patch: { title: "Assistant edit" } } }] } : { content: "Updated", tool_calls: [] }; } };
  const chat = await client().assistantChat({ request_id: requestId(), message: "Update" });
  const call = (await client().assistantTools(chat.conversation.id))[0]!;
  await command("work.task.update", { task: created.id, expected_revision: 2, patch: { title: "Human edit wins" } });
  await expect(client().undoAssistantTool(call.id, requestId())).rejects.toMatchObject({ code: "CONFLICT" });
  expect(hub.modules.work.task(created.id).title).toBe("Human edit wins");
  expect((await client().assistantTools(chat.conversation.id))[0]?.change?.undone).toBeUndefined();
});

test("a model attempting unavailable approval and acknowledge tools receives explicit failure reasons", async () => {
  let step = 0;
  const names = ["approval.proposal.accept", "work.task.acknowledge"];
  model = { async complete(input) {
    if (step) { const result = JSON.parse(input.messages.at(-1)!.content); expect(result.code).toBe("INVALID"); expect(result.reason).toContain("not provided"); }
    return step < names.length ? { content: "", tool_calls: [{ id: "synthetic", name: toolName(names[step++]!), args: {} }] } : { content: "Those operations require the user.", tool_calls: [] };
  } };
  const result = await client().assistantChat({ request_id: requestId(), message: "Attempt forbidden tools" });
  expect(result.turn.status).toBe("done"); expect((await client().assistantTools(result.conversation.id)).every(call => call.status === "failed")).toBe(true);
});


async function enableOwnerWork(overrides: Partial<typeof config> = {}) {
  const owner = hub.store.authenticate(`Bearer ${human}`)!.actor.id;
  await hub.stop();
  hub = await startHub({ ...config, ...overrides, assistantWorkOwner: readConfig({ LUMIO_ASSISTANT_WORK_OWNER: owner }).assistantWorkOwner },
    { log: line => logs.push(line), assistantModel: { complete: (input, options) => model.complete(input, options) } });
  return owner;
}

test("owner work resumes a reviewed task once, preserves the comment and never shares the job lease", async () => {
  const owner = await enableOwnerWork();
  const initial = await task();
  await finish(await dispatch(initial.id), "done");
  const { task: reviewed } = await client().workTask(initial.id);
  const args = { task: reviewed.id, to: "pi@server", expected_revision: reviewed.revision, comment: "Implement the diagnosis" };
  const tool = hub.modules.capabilities.tools().find(t => t.spec.name === "work__task__dispatch")!;
  const context = { owner, actor: hub.store.assistantActor().id, request: requestId(), signal: new AbortController().signal };
  const result = WorkCommandResult.parse(await tool.execute(args, context));
  if (result.kind !== "job") throw Error(JSON.stringify(result.kind));
  const job = await client().job(result.job.spec.id);
  expect(JSON.stringify(result)).not.toContain(job.spec.lease);
  expect(await tool.execute(args, context)).toEqual(result);
  const detail = await client().workTask(reviewed.id);
  expect(detail.executions).toHaveLength(2);
  expect(detail.comments.filter(c => c.body === args.comment)).toHaveLength(1);
  expect(detail.task.updated_by).toBe(context.actor);
  expect(hub.store.proposals("pending")).toHaveLength(0);
  await expect(tool.execute(args, { ...context, request: requestId() })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(tool.execute({ task: reviewed.id }, { ...context, request: requestId() })).rejects.toMatchObject({ code: "INVALID" });
});

test("the owner opt-in cannot be borrowed by another owner, external agent or privileged plan", async () => {
  const owner = await enableOwnerWork();
  const other = hub.store.createActor("other", "human");
  const initial = await task();
  const args = { task: initial.id, to: "pi@server", expected_revision: initial.revision };
  const tools = hub.modules.capabilities.tools();
  const invoke = (name: string, args: Record<string,unknown>, id = owner) =>
    tools.find(t => t.spec.name === toolName(name))!.execute(args, {
      owner: id, actor: hub.store.assistantActor().id, request: requestId(), signal: new AbortController().signal });
  const external = await api("/v2/work/commands", { request_id: requestId(), operation: { op: "work.task.dispatch", args } }, agent);
  expect(external.status).toBe(202);
  expect(WorkCommandResult.parse(await external.json()).kind).toBe("proposal");
  expect(await invoke("work.task.dispatch", args, other.id)).toMatchObject({ kind: "proposal" });
  const plan = (extra: object) => invoke("work.task.plan.set", { task: initial.id, expected_revision: initial.revision,
    plan: { stages: [{ kind:"agent", id:"test", agent:"pi@server", instruction:"Test", ...extra }] } });
  expect(await plan({ access: "full" })).toMatchObject({ kind: "proposal" });
  expect(await plan({})).toMatchObject({ kind: "task" });
  expect((await client().workTask(initial.id)).executions).toHaveLength(0);
});

test("assistant task tools create proposals that take effect only after human approval", async () => {
  const delegation = await task({ title: "Synthetic delegation" });
  const planned = await task({ title: "Synthetic plan" });
  const operations = [
    { name: "work.task.dispatch", args: { task: delegation.id, expected_revision: delegation.revision, to: "pi@server" } },
    { name: "work.task.plan.set", args: { task: planned.id, expected_revision: planned.revision,
      plan: { stages: [{ kind: "agent", id: "implement", agent: "pi@server", instruction: "Synthetic implementation" }] } } },
  ];
  const results: WorkCommandResult[] = [];
  model = { async complete(input) {
    const last = input.messages.at(-1)!;
    if (last.role === "tool") {
      results.push(...input.messages.filter(message => message.role === "tool").map(message => WorkCommandResult.parse(JSON.parse(message.content))));
      return { content: "Submitted for approval.", tool_calls: [] };
    }
    return { content: "", tool_calls: operations.map(({ name, args }, index) => {
      const tool = input.tools.find(value => value.name === toolName(name));
      expect(tool?.description).toContain("approv");
      return { id: "synthetic-proposal-" + index, name: toolName(name), args };
    }) };
  } };
  const chat = await client().assistantChat({ request_id: requestId(), message: "Propose a delegation and a plan" });
  expect(chat.turn.status, JSON.stringify(chat)).toBe("done");
  const calls = await client().assistantTools(chat.conversation.id);
  const author = hub.store.assistantActor().id;
  expect(calls).toHaveLength(operations.length);
  expect(results).toHaveLength(operations.length);
  for (const { name, args } of operations) {
    const call = calls.find(value => value.capability === name)!;
    expect(call.status).toBe("succeeded");
    expect(call.change).toBeUndefined();
    const result = WorkCommandResult.parse(call.result);
    if (result.kind !== "proposal") throw new Error("proposal expected");
    expect(results).toContainEqual(result);
    expect(hub.store.proposal(result.proposal)).toMatchObject({ status: "pending", author,
      operation: { op: "work.command", args: { request_id: call.id, operation: { op: name, args } } } });
    const before = await client().workTask(args.task);
    expect(before.executions).toEqual([]);
    expect(before.task.revision).toBe(args.expected_revision);
    expect(before.task.plan).toBeUndefined();
    expect((await api("/v2/approval/proposals/" + result.proposal + "/accept", {}, agent)).status).toBe(403);
    expect((await api("/v2/approval/proposals/" + result.proposal + "/accept", {})).status).toBe(200);
  }
  const returned = hub.modules.assistantWork.replies(hub.store.authenticate(`Bearer ${human}`)!.actor.id, chat.conversation.id);
  expect(returned).toMatchObject([{request_id:chat.turn.request_id,task:delegation.id}]);
  const dispatched = await client().workTask(delegation.id);
  expect(dispatched.executions).toHaveLength(1);
  expect(dispatched.task).toMatchObject({ updated_by: author, turn: { holder: "pi@server", reason: "working" } });
  const saved = await client().workTask(planned.id);
  expect(saved.executions).toEqual([]);
  expect(saved.task).toMatchObject({ updated_by: author, plan: { stage: "implement", rounds: 0 } });
});

test("answer-and-continue defaults to the previous agent even if the task owner has changed", async () => {
  const created = await task(), first = await dispatch(created.id); await finish(first, "waiting_for_human");
  const current = hub.modules.work.task(created.id);
  await command("work.task.hand", { task: current.id, expected_revision: current.revision, to: "human" });
  const next = await dispatch(created.id, { comment: "Synthetic answer for the same agent" });
  expect(next.spec.run.kind === "agent" && next.spec.run.engine).toBe("pi"); expect(next.spec.runtime).toBe(first.spec.runtime);
  expect(hub.modules.work.task(created.id).turn.holder).toBe("pi@server");
});


test("local setup before CLI pairing is refreshed by the running Hub without a restart", async () => {
  await assistantConfiguration(["setup", "--base-url", "http://127.0.0.1:1/v1", "--model", "local-before-pairing", "--api-key-stdin", "--skip-check"], {
    home: temp, stdin: async () => "synthetic-local-key", log() {},
  });
  expect(await client().assistantConfig()).toMatchObject({ model: "local-before-pairing", api_key_set: true, managed: true });
  await assistantConfiguration(["clear"], { home: temp, log() {} });
  expect(await client().assistantConfig()).toEqual({ api_key_set: false, managed: true });
});

test("agent delegation proposes once; human approval executes as author with the original request ID and records both actors", async () => {
  const created = await task(), request_id = requestId();
  const payload = { request_id, operation: { op: "work.task.dispatch", args: { task: created.id, to: "pi@server", comment: "Synthetic proposed answer" } } };
  const first = await api("/v2/work/commands", payload, agent);
  expect(first.status).toBe(202);
  const proposed = WorkCommandResult.parse(await first.json());
  if (proposed.kind !== "proposal") throw new Error("proposal expected");
  expect(WorkCommandResult.parse(await (await api("/v2/work/commands", payload, agent)).json())).toEqual(proposed);
  expect(hub.modules.work.detail(created.id).executions).toEqual([]);
  expect(hub.modules.work.detail(created.id).comments).toEqual([]);
  const before = hub.store.proposal(proposed.proposal)!;
  expect(before.operation).toMatchObject({ op: "work.command", args: { request_id, operation: { args: { expected_revision: 1 } } } });
  expect((await api(`/v2/approval/proposals/${proposed.proposal}/accept`, {}, agent)).status).toBe(403);
  expect((await api(`/v2/approval/proposals/${proposed.proposal}/accept`, {})).status).toBe(200);
  const identity = hub.store.authenticate(`Bearer ${agent}`)!, humanId = hub.store.authenticate(`Bearer ${human}`)!.actor.id;
  const detail = WorkTaskDetail.parse(await client().workTask(created.id));
  expect(detail.executions).toHaveLength(1); expect(detail.task.turn).toMatchObject({ holder: "pi@server", reason: "working" });
  expect(detail.task.updated_by).toBe(identity.actor.id); expect(detail.comments[0]!.author).toBe(identity.actor.id);
  expect(detail.turns.at(-1)!.by).toBe(identity.actor.id);
  expect(hub.modules.workStore.receipt(identity.actor.id, request_id)?.result.kind).toBe("job");
  expect(hub.modules.workStore.receipt(humanId, request_id)).toBeUndefined();
  const audits = hub.store.db.query<{ actor_id: string; operation: string }, [string]>("SELECT actor_id,operation FROM audit WHERE proposal_id=?").all(proposed.proposal);
  expect(audits.some(row => row.actor_id === identity.actor.id && row.operation.includes(humanId))).toBe(true);
  expect(audits.some(row => row.actor_id === humanId && row.operation === "proposal.accept")).toBe(true);
  expect((await api(`/v2/approval/proposals/${proposed.proposal}/accept`, {})).status).toBe(409);
  expect(WorkCommandResult.parse(await (await api("/v2/work/commands", payload, agent)).json())).toEqual(proposed);
  expect(hub.modules.work.detail(created.id).executions).toHaveLength(1);
});

test("changed revisions conflict on delegation and plan approval; rejected or failed proposals produce no side effects", async () => {
  const created = await task();
  for (const op of ["work.task.dispatch", "work.task.plan.set"] as const) {
    const revision = hub.modules.work.task(created.id).revision;
    const operation = op === "work.task.dispatch" ? { op, args: { task: created.id, to: "pi@server", comment: "Must not be saved" } }
      : { op, args: { task: created.id, expected_revision: revision, plan: { stages: [{ kind: "agent", id: "implement", agent: "pi@server", instruction: "Synthetic implementation" }] } } };
    const proposed = WorkCommandResult.parse(await (await api("/v2/work/commands", { request_id: requestId(), operation }, agent)).json());
    if (proposed.kind !== "proposal") throw new Error("proposal expected");
    await command("work.task.update", { task: created.id, expected_revision: revision, patch: { title: `Synthetic revision ${revision}` } });
    const response = await api(`/v2/approval/proposals/${proposed.proposal}/accept`, {});
    expect(response.status).toBe(409); expect(ApiError.parse(await response.json()).error.code).toBe("CONFLICT");
    expect(hub.store.proposal(proposed.proposal)!.status).toBe("pending");
    expect((await api(`/v2/approval/proposals/${proposed.proposal}/reject`, {})).status).toBe(200);
  }
  const detail = hub.modules.work.detail(created.id);
  expect(detail.executions).toEqual([]); expect(detail.comments).toEqual([]); expect(detail.task.plan).toBeUndefined();
});

test("plan approval stores the approved plan without starting a round and keeps author attribution", async () => {
  const created = await task(), request_id = requestId();
  const operation = { op: "work.task.plan.set", args: { task: created.id, expected_revision: 1,
    plan: { stages: [{ kind: "agent", id: "implement", agent: "pi@server", instruction: "Synthetic instructions" }] } } };
  const result = WorkCommandResult.parse(await (await api("/v2/work/commands", { request_id, operation }, agent)).json());
  if (result.kind !== "proposal") throw new Error("proposal expected");
  expect((await api(`/v2/approval/proposals/${result.proposal}/accept`, {})).status).toBe(200);
  const detail = hub.modules.work.detail(created.id), humanId = hub.store.authenticate(`Bearer ${human}`)!.actor.id;
  expect(detail.task.plan).toMatchObject({ stage: "implement", rounds: 0, approved: { by: humanId, proposal: result.proposal } });
  expect(detail.task.updated_by).toBe(hub.store.authenticate(`Bearer ${agent}`)!.actor.id);
  expect(detail.executions).toEqual([]); expect(detail.task.turn.holder).toBe("human");
});

test("attention membership comes only from turn even when the latest execution suggests review", async () => {
  const created = await task(), job = await dispatch(created.id); await finish(job, "done");
  expect(await client().workAttention()).toEqual([]);
  await command("work.task.hand", { task: created.id, expected_revision: hub.modules.work.task(created.id).revision, to: "external", note: "Synthetic external wait" });
  expect(await client().workAttention()).toEqual([]);
  expect(hub.modules.work.detail(created.id).executions.at(-1)!.applied).toBe(true);
});

test("T1 readiness reaches HTTP, agent and assistant capabilities; deletion, restoration and purge unblock safely", async () => {
  const seed = await Bun.file(new URL("../../../fixtures/work/readiness.json", import.meta.url)).json();
  const a = await task({ title: seed.title }), child = await task({ title: "Synthetic blocked child", dependencies: [a.id], parent: a.id, tags: seed.tags });
  expect(child.blocked_by).toEqual([a.id]);
  const schema = WorkTask.array();
  const query = `readiness=blocked&tag=infra&parent=${a.id}&q=blocked`;
  expect(await checked(`/v2/work/tasks?${query}`, schema)).toMatchObject([{ id: child.id, blocked_by: [a.id] }]);
  expect((await client().workTask(a.id))).toMatchObject({ dependents: [child.id], children: [child.id] });
  const identity = hub.store.authenticate(`Bearer ${agent}`)!;
  expect((await hub.modules.capabilities.execute("work.task.list", { readiness: "blocked", tag: "infra", parent: a.id }, identity)).result).toMatchObject([{ id: child.id, blocked_by: [a.id] }]);
  const tool = hub.modules.capabilities.tools().find(value => value.capability === "work.task.show")!;
  const assistant = hub.store.assistantActor(), owner = hub.store.authenticate(`Bearer ${human}`)!.actor.id;
  expect(await tool.execute({ task: child.id }, { actor: assistant.id, owner, request: requestId(), signal: new AbortController().signal })).toMatchObject({ task: { blocked_by: [a.id] } });
  for (const language of ["en", "zh-CN"]) {
    const response = await fetch(url() + "/v2/work/commands", { method: "POST", headers: { Authorization: `Bearer ${human}`, "Content-Type": "application/json", "Accept-Language": language },
      body: JSON.stringify({ request_id: requestId(), operation: { op: "work.task.dispatch", args: { task: child.id, to: "pi@server" } } }) });
    expect(response.status).toBe(409);
    const error = ApiError.parse(await response.json()).error;
    expect(error.message).toContain(a.id); expect(error.message).toContain(a.title);
    expect(error.message).toContain(language === "en" ? "Unfinished prerequisites" : "前置未完成");
  }
  expect(await client().workAttention()).toEqual([]);
  await command("work.task.delete", { task: a.id, expected_revision: 1 });
  expect((await client().workTask(child.id)).task.blocked_by).toEqual([]);
  expect((await api(`/v2/trash/${a.id}/restore`, { request_id: requestId() })).status).toBe(200);
  expect((await client().workTask(child.id)).task.blocked_by).toEqual([a.id]);
  await command("work.task.delete", { task: a.id, expected_revision: 2 });
  expect((await api(`/v2/trash/${a.id}`, { request_id: requestId() }, human, "DELETE")).status).toBe(200);
  expect((await client().workTask(child.id)).task).toMatchObject({ dependencies: [a.id], blocked_by: [] });
  expect((await checked("/v2/work/tasks?readiness=ready", schema))).toMatchObject([{ id: child.id }]);
  await dispatch(child.id);
  await command("work.task.finish", { task: child.id, expected_revision: 2, outcome: "done" });
});

const createName = "work__project__create";
const issueCall = (args: Record<string, unknown>, name = createName) => ({ id: "provider", name, args });
const openMain = async () => (await checked("/v2/assistant/main", AssistantMain, { request_id: requestId() })).conversation;

test("authorized Mac dispatch comes back to the originating discussion and into scoped evidence", async () => {
  const device = hub.store.authenticate(`Bearer ${runtime}`)!.actor.id;
  const owner = await enableOwnerWork({ assistantWorkRuntime: device, assistantWorkEngine: "pi" });
  hub.store.registerRuntime(device, { protocol_version: 2, name: "server", engines: [{ name: "pi", version: "synthetic", sandbox: "os" }],
    features: ["stage_permissions"], tags: [], max_concurrent: 1 }, new Date());
  const initial = await task(), conversation = await openMain(), request_id = requestId();
  let step = 0, next = "";
  model = { async complete(input) {
    if (++step === 1) return { content: "", tool_calls: [issueCall({name:"work__task__dispatch",
      args:{task:initial.id, expected_revision:initial.revision, to:"pi@server"}}, "tools__invoke")] };
    next = JSON.stringify(input);
    return { content: "I started the task.", tool_calls: [] };
  } };
  const chat = await client().assistantChat({ conversation, request_id, message:"Run the synthetic task" });
  const discussion = (only = false) => checked("/v2/assistant/discussion", DiscussionPage,
    { conversation, ...(only && {research_only:true}) });
  const first = (await discussion(true)).work?.[0];
  expect(first).toMatchObject({task:initial.id,request_id,round:1,status:"queued"});
  const job = await client().job(first!.job);
  expect(job.spec.run).toMatchObject({permissions:{access:"full",git:true}});
  expect(hub.modules.assistantWork.replies("wrong",conversation)).toEqual([]);
  expect(hub.modules.assistantWork.replies(owner,conversation,[])).toEqual([]);
  await client().assistantChat({conversation,request_id:requestId(),message:"A later question"});
  await finish(job,"done");
  const page = await discussion();
  expect(page.items[0]?.answer?.content).toBe("I started the task.");
  expect(page.items[0]?.work).toHaveLength(1);
  expect(page.items[0]?.work?.[0]).toMatchObject({status:"done",job:first!.job, request_id:chat.turn.request_id});
  expect(page.items[0]?.work?.[0]?.summary).toHaveLength(480);
  expect(page.items[1]?.work).toBeUndefined();
  expect((await discussion(true)).work).toEqual(page.items[0]?.work);
  expect(JSON.stringify(page)).not.toContain(job.spec.lease);
  await client().assistantChat({conversation,request_id:requestId(),message:"What was the outcome?"});
  expect(next).toContain("recent_work_results");
  expect(next).toContain("Synthetic report");
  await hub.stop();
  hub = await startHub(config);
  expect((await discussion()).items[0]?.work).toEqual(page.items[0]?.work);
  const again = await dispatch(initial.id, {comment:"Human follow-up"});
  expect(again.spec.run).not.toHaveProperty("permissions");
  await finish(again,"waiting_for_human");
  const replies = (await discussion()).items[0]?.work;
  expect(replies?.map(x=>x.status)).toEqual(["done","waiting_for_human"]);
  expect(replies?.[1]?.summary).toBe("Which synthetic input?");
});

test("research routes failures by the server turn, and an unpinned runtime stays restricted", async () => {
  const owner = await enableOwnerWork({ assistantWorkRuntime: "act_00000000000000000000000001", assistantWorkEngine: "pi" });
  const conversation = await openMain(), initial = await task();
  const chat = await client().assistantChat({conversation,request_id:requestId(),message:"Investigate"});
  const tool = hub.modules.capabilities.tools(chat.turn.id).find(t=>t.spec.name==="work__task__dispatch")!;
  const result=WorkCommandResult.parse(await tool.execute({task:initial.id,expected_revision:initial.revision,to:"pi@server"},
    {owner,actor:hub.store.assistantActor().id,request:requestId(),signal:new AbortController().signal}));
  if(result.kind!=="job") throw Error(result.kind);
  const job=await client().job(result.job.spec.id);
  expect(job.spec.run).not.toHaveProperty("permissions");
  await finish(job,"failed");
  expect(hub.modules.assistantWork.replies(owner,conversation)).toMatchObject([{status:"failed",request_id:chat.turn.request_id}]);
  expect((await client().workTask(initial.id)).executions).toHaveLength(1);
});

test("main desk fixes the real create arguments, rejects repeats and reuses the turn receipt on reconnect", async () => {
  const conversation = await openMain();
  const input = { conversation, request_id: requestId(), message: "请新建一个持久工程项目，长上下文与有效记忆" };
  const title = "Synthetic project";
  let round = 0;
  model = { async complete(request) {
    const previous = request.messages.at(-1)!;
    if (++round === 1) {
      expect(request.tools.map(t => t.name)).toEqual(["web__search","history__recall","skill__load","tools__list","tools__invoke"]);
      expect(request.messages[0]!.content).not.toContain('work__project__create({"title"');
      return { content:"", tool_calls:[issueCall({skill:"desk"},"skill__load")] };
    }
    if (round === 2) {
      expect(JSON.parse(previous.content).example).toEqual({name:"topic__manage",args:{op:"open",title:"<topic title>"}});
      expect(JSON.parse(previous.content).names).toContain(createName);
      return { content: "", tool_calls: [issueCall({ name:createName, args:{ title, status: "bad-secret", "private-user-key": 3 } }, "tools__invoke")] };
    }
    if (round === 3) {
      expect(previous.content).not.toContain("bad-secret");
      expect(previous.content).not.toContain("private-user-key");
      expect(JSON.parse(previous.content)).toMatchObject({ attempt: 1, validation: { kind: "unknown", path: "status" }, example: { title: "<project title>" } });
      return { content: "", tool_calls: [issueCall({ name: createName, args: { title } }, "tools__invoke")] };
    }
    if (round === 4) {
      expect(WorkCommandResult.parse(JSON.parse(previous.content)).kind).toBe("project");
      return { content: "", tool_calls: [issueCall({ title })] };
    }
    expect(request.tools).toEqual([]);
    expect(JSON.parse(previous.content).code).toBe("CONFLICT");
    return { content: "Created once.", tool_calls: [] };
  } };
  const result = await client().assistantChat(input);
  expect(result.turn.status, JSON.stringify(result.turn)).toBe("done");
  expect((await client().assistantChat(input)).turn.id).toBe(result.turn.id);
  expect(round).toBe(5);
  expect(hub.modules.work.projects().filter(p => p.title === title)).toHaveLength(1);
  const url = "/v2/desk/context-inspector?conversation=" + conversation;
  const legacy = await checked(url, ContextInspectorResponse);
  expect(legacy.entries.some(e => e.activity)).toBe(false);
  const { entries } = await checked(url + "&activity=1", ContextInspectorResponse);
  expect(entries.filter(e => e.activity)).toHaveLength(1);
  const calls = entries[0]!.activity!.filter(c => c.name !== "skill__load");
  expect(calls.map(c => c.name)).toEqual([createName, createName, createName]);
  expect(calls.map(c => c.status)).toEqual(["failed", "succeeded", "failed"]);
  const stored = hub.modules.assistantStore.calls(result.turn.id).filter(c => c.name !== "skill__load");
  const path = "/v2/assistant/conversations/" + conversation + "/presentations";
  const receipt = { tool: stored[1]!.id, turn: result.turn.id, client: requestId(), outcome: "presented" };
  expect((await api(path, { ...receipt, tool: stored[0]!.id })).status).toBe(409);
  expect((await api(path, { ...receipt, turn: "turn_00000000000000000000000001" })).status).toBe(409);
  expect((await api(path, receipt)).status).toBe(200);
  const updated = await checked(url + "&activity=1", ContextInspectorResponse);
  expect(updated.entries[0]!.activity!.filter(c => c.name !== "skill__load")[1]?.presentations).toEqual(["presented"]);
  const report = await checked("/v2/desk/context-inspector?export=turns", TurnDiagnostics);
  expect(report.turns.at(-1)!.calls[0]).toMatchObject({skill:"desk", first_result_step:1});
  expect(report.turns.at(-1)!.calls[2]?.presentations).toEqual(["presented"]);
  expect(JSON.stringify(report)).not.toMatch(/private-user-key|bad-secret|Synthetic project|长上下文/);
  expect(calls[0]?.validation).toEqual({ attempt: 1, kind: "unknown", path: "status" });
  expect(JSON.stringify(calls)).not.toContain("private-user-key");
  expect(JSON.stringify(calls)).not.toContain(title);
  expect(entries.some(e => e.blocks.some(b => b.id === "tail:skill_plan"))).toBe(true);
});

test("three invalid attempts stop only that target, including wrapped calls, and keep the final failure", async () => {
  const conversation = await openMain();
  const title = "Blocked fixture";
  let index = 0;
  model = { async complete(input) {
    const last = input.messages.at(-1)!;
    const args = [{ title, status: "active" }, { request_id: "invalid", title }, { args: { title } }];
    if (index === 2) expect(JSON.parse(last.content).input_schema.properties.title).toBeDefined();
    if (index < 3) return { content: "", tool_calls: [issueCall(args[index++]!)] };
    if (index++ === 3) {
      expect(JSON.parse(last.content).attempt).toBe(3);
      return { content: "", tool_calls: [issueCall({ name: createName, args: { title } }, "tools__invoke"),
        { ...issueCall({ title: "Other fixture" }), id: "another" }] };
    }
    throw new Error("Synthetic disconnect after last batch");
  } };
  const result = await client().assistantChat({ conversation, request_id: requestId(), message: "Create a project" });
  expect(result.turn.status).toBe("failed");
  const titles = hub.modules.work.projects().map(p => p.title);
  expect(titles).not.toContain(title);
  expect(titles).toContain("Other fixture");
  const { entries } = await checked("/v2/desk/context-inspector?activity=1&conversation=" + conversation, ContextInspectorResponse);
  expect(entries[0]?.activity?.map(c => c.status)).toEqual(["failed","failed","failed","failed","succeeded"]);
});

test("only an actual original in a completed request gets read evidence, never private data or an unattached result", async () => {
  const vault = join(temp, "vault");
  const fixture = new URL("../../../fixtures/i1-inbox/", import.meta.url);
  const sourceBytes = await readFile(new URL("source.md", fixture));
  const source = Source.parse(parseFrontmatter(sourceBytes).data);
  await mkdir(join(vault, entityDirectory("source")), { recursive: true });
  await writeFile(join(vault, entityDirectory("source"), "Synthetic article.md"), sourceBytes);
  await writeOriginal(vault, {
    of: source.id, title: source.title, captured: source.created, extractor: "pasted@1",
    body: await readFile(new URL("original.md", fixture), "utf8"),
  });
  const conversation = await openMain();
  let step = 0;
  model = { async complete() {
    if (++step === 1) return { content: "", tool_calls: [issueCall({ query: "index" }, "knowledge__note__search")] };
    if (step === 2) return { content: "", tool_calls: [issueCall({ ref: source.id }, toolName(ORIGINAL_CAPABILITY_NAME))] };
    return { content: "Synthetic reply.", tool_calls: [] };
  } };
  const result = await client().assistantChat({ conversation, request_id: requestId(), message: "Search and read the paper" });
  const store = hub.modules.assistantStore;
  const id = result.turn.id;
  expect(result.turn.status).toBe("done");
  const inspect = () => store.inspectorActivity(id);
  expect(inspect().map(c => c.evidence)).toEqual(["searched","read"]);
  const output = await checked("/v2/desk/context-inspector?conversation=" + conversation + "&activity=1", ContextInspectorResponse);
  expect(output.entries[0]!.activity![1]?.source_id).toBe(source.id);
  const original = store.calls(id)[1]!;
  store.putCall({ ...original, result: { ...original.result as object, body: "different fixture" } });
  expect(inspect()[1]?.evidence).toBe("retrieved");
  store.putCall({ ...original, result: { ...original.result as object, body: " " } });
  expect(inspect()[1]?.evidence).toBeUndefined();
  store.putCall({ ...original, private_read: true });
  expect(inspect()[1]).toEqual({ name: "private", status: "succeeded", fields: [] });
});

test("turn diagnostics keep whole turns beyond 30 steps, isolate private calls and require the owner's main desk", async () => {
  const conversation = await openMain();
  const endpoint = "/v2/desk/context-inspector?export=turns";
  for (const invalid of ["&turns=0", "&turns=21", "&turns=2.1", "&text=true", "&conversation=" + conversation])
    expect((await api(endpoint + invalid)).status).toBe(400);
  expect((await api(endpoint, undefined, agent)).status).toBe(403);
  const store = hub.modules.assistantStore;
  const created = "2026-12-15T10:00:00Z";
  for (let n = 1; n <= 8; n++) {
    const id = "turn_0000000000000000000000000" + n;
    const request_id = requestId();
    store.putTurn({ id, conversation, request_id, created, status: n === 8 ? "failed" : "done" });
    store.putReceipt(store.conversation(conversation)!.owner, request_id, JSON.stringify({
      request_id, conversation, message: "question-" + n, ...(n === 5 && {glance:"gln_00000000000000000000000005"}),
    }), id);
    store.putMessage({ id: "amsg_0000000000000000000000000" + n, conversation, turn:id, created,
      role:"user", content: "question-" + n });
    store.putMessage({ id: "amsg_0000000000000000000000001" + n, conversation, turn:id, created,
      role:"assistant", content: "answer-" + n });
    if (n === 7) store.putCall({ turn:id, id:"tool_00000000000000000000000007", name:"fixture_private", created,
      args:{query:"sensitive"}, private_read:true, status:"failed", result:{ code:"FORBIDDEN" } });
    if (n < 8) for (let step = 0; step < 6; step++) store.putContext(id, step, { tools: [], messages:[
      { role:"system", content:"sensitive system" }, { role:"user", content:"question-" + n },
    ] }, created);
  }
  const response = await api(endpoint);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-disposition")).toContain("attachment");
  const report = TurnDiagnostics.parse(await response.json());
  expect(report.turns.map(t => t.steps.length)).toEqual([6,6,6,6,6,6,0]);
  expect(report.turns[1]!.steps[0]?.prefix_matched).toBe(true);
  expect(JSON.stringify(report)).not.toMatch(/sensitive|question-|answer-|fixture_private|FORBIDDEN/);
  expect((await checked(endpoint + "&turns=4&text=1", TurnDiagnostics)).turns[0]?.transcript).toBe("omitted");
  const withText = await checked(endpoint + "&turns=3&text=1", TurnDiagnostics);
  expect(withText.turns[0]).toMatchObject({ question:"question-6", answer:"answer-6" });
  expect(withText.turns[1]?.transcript).toBe("omitted");
  expect(withText.turns[2]).toMatchObject({ status:"failed", snapshots:0, question:"question-8" });
  expect(JSON.stringify(withText)).not.toMatch(/sensitive|answer-8|question-7|answer-7/);
});

test("turn timeline reconstructs complete append chains and distinguishes changed input and cross-turn reuse", async () => {
  const conversation = await openMain();
  const store = hub.modules.assistantStore;
  const route = "/v2/desk/context-inspector?view=turns";
  expect((await api(route, undefined, agent)).status).toBe(403);
  for (const suffix of ["&turns=0", "&export=turns", "&conversation="+conversation])
    expect((await api(route+suffix)).status).toBe(400);
  const created = "2026-12-15T10:00:00Z";
  const first = "turn_00000000000000000000000201", second = "turn_00000000000000000000000202";
  const messages = [{ role:"system" as const, content:"initial".repeat(300) }, { role:"user" as const, content:"fixture" }];
  for (const id of [first,second]) {
    store.putTurn({ id, conversation, request_id:requestId(), created, status:"done" });
    store.putContext(id,0,{model:"fixture",messages,tools:[]},created);
  }
  for (let step=1;step<=9;step++) store.putContext(second,step,{
    model:step === 9 ? "different" : "fixture",
    messages:[...messages.map(m => m.role === "system" && step >= 8 ? {...m,content:"changed"} : m),
      ...Array.from({length:step},(_,i)=>({role:"assistant" as const,content:"item"+i}))],
    tools:[],
  },created);
  const response = await api(route);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const data = ContextTimeline.parse(await response.json());
  expect(data.turns.map(t=>t.steps.length)).toEqual([1,10]);
  const steps = data.turns[1]!.steps;
  expect(steps[0]?.comparison.scope).toBe("cross_turn");
  for (let i=1;i<=7;i++) {
    expect(steps[i]?.comparison).toEqual({ scope:"within_turn",change:"append",lost_tokens:0 });
    expect(steps[i]?.matched_prefix_tokens).toBe(steps[i-1]!.total_tokens);
    expect(steps[i]?.blocks.map(b=>b.content)).toEqual(["item"+(i-1)]);
  }
  expect(steps[8]?.comparison.change).toBe("messages");
  expect(steps[8]?.comparison.lost_tokens).toBeGreaterThan(100);
  expect(steps[8]?.blocks[0]?.content).toBe("changed");
  expect(steps[9]?.comparison.change).toBe("settings");
  expect(steps[9]?.matched_prefix_tokens).toBe(0);
  const legacy = await checked("/v2/desk/context-inspector?limit=3",ContextInspectorResponse);
  expect(legacy.entries.at(-1)!.blocks).toHaveLength(9);
  const report = await checked("/v2/desk/context-inspector?export=turns&turns=1",TurnDiagnostics);
  expect(report.turns[0]!.steps[7]!.matched_prefix_tokens).toBe(steps[6]!.total_tokens);
  expect(JSON.stringify(report)).not.toContain("item6");
});

test("Lumio publishes one synthesized task result despite repeated delivery and restart",async()=>{
  const owner=await enableOwnerWork();
  const conversation=await openMain(), initial=await task();
  const ask = (desk: string, message: string) => client().assistantChat({
    conversation, request_id: requestId(), message,
    focus: {scene:{desk, revision:1, captured_at:new Date().toISOString(), timezone:"UTC", displayed:[]}},
  });
  const a = await openTopic("Report"), b = await openTopic("Other");
  const chat = await ask(a, "Verify the synthetic report");
  const tool=hub.modules.capabilities.tools(chat.turn.id).find(t=>t.spec.name==="work__task__dispatch")!;
  const result=WorkCommandResult.parse(await tool.execute({task:initial.id,expected_revision:initial.revision,to:"pi@server"},
    {owner,actor:hub.store.assistantActor().id,request:requestId(),signal:new AbortController().signal}));
  if (result.kind!=="job") throw Error(result.kind);
  const job=await client().job(result.job.spec.id);
  const { native, ai } = hub.modules;
  const conn = ai.connection(owner, {name:"Other", kind:"openai-compatible", host:"hub", base_url:"https://fixture.example/v1"});
  const profile = ai.profile(owner, { name:"Second", connection:conn.id, engine:"lumio", model:"second" });
  const update = {profile:profile.id, request_id:crypto.randomUUID(), expected_revision:0};
  await expect(native.setForeground(owner, {...update,tool_protocol:"pi"})).rejects.toThrow();
  await ask(a, "Use the corrected figure.");
  for (let n=0; n<8; n++) await ask(b, "Unrelated conversation " + n);
  await native.setForeground(owner, update);
  const selected = ai.model(owner,profile.id);
  spyOn(ai,"model").mockReturnValue(selected);
  spyOn(selected.model,"complete").mockImplementation((input,options)=>model.complete(input,options));
  let calls=0, packet="";
  model={async complete(input) {
    calls++;
    packet=JSON.stringify(input.messages);
    return {content:JSON.stringify({action:"say",content:"I checked the result."}),tool_calls:[]};
  }};
  // The periodic delivery worker may run as soon as the job finishes. Establish the pending input first.
  const pending = {action:"accept", conversation, request_id:requestId(), message:"Still typing", attachments:0, sent:new Date().toISOString()};
  await checked("/v2/assistant/inputs",MainInputPage,pending);
  await finish(job,"done");
  await hub.modules.delivery.drain();
  const db=hub.store.db;
  expect(db.query("SELECT attempts,outcome FROM assistant_findings WHERE job=?").get(job.spec.id)).toEqual({attempts:0,outcome:null});
  expect(db.query("SELECT event FROM note_maintenance_events WHERE job=?").get(job.spec.id)).toEqual({event:job.spec.id});
  await checked("/v2/assistant/inputs",MainInputPage,{action:"withdraw",conversation,request_id:pending.request_id});
  db.query("UPDATE assistant_findings SET due=0 WHERE job=?").run(job.spec.id);
  await Promise.all([hub.modules.delivery.drain(),hub.modules.delivery.drain()]);
  const page=()=>checked("/v2/assistant/discussion",DiscussionPage,{conversation,research_only:true});
  expect((await page()).utterances).toMatchObject([{job:job.spec.id,content:"I checked the result."}]);
  expect(packet).toContain("Synthetic report");
  expect(packet).toContain("Use the corrected figure.");
  expect(packet).not.toContain("Unrelated conversation");
  expect(packet).not.toContain(job.spec.lease);
  expect(calls).toBe(1);
  expect(hub.modules.delivery.recent("other",conversation)).toEqual([]);
  await hub.stop();
  hub=await startHub(config);
  await hub.modules.delivery.drain();
  expect((await page()).utterances).toHaveLength(1);
});

test("main input survives an abandoned browser and only the original receipt runs",async()=>{
  const conversation=await openMain();
  const request_id=requestId();
  const body={action:"accept" as const,conversation,request_id,message:"Synthetic orphan",attachments:0,sent:new Date().toISOString()};
  const accept=async()=>MainInputPage.parse(await (await fetch(url()+"/v2/assistant/inputs",{
    method:"POST",headers:{Authorization:`Bearer ${human}`,"Content-Type":"application/json","X-Lumio-Resume":"1"},body:JSON.stringify(body)
  })).json());
  const accepted=await accept();
  expect(accepted.items[0]?.status).toBe("waiting");
  const owner=hub.store.authenticate(`Bearer ${human}`)!.actor.id;
  let starts=0;
  model={async complete(){starts++;return {content:"Recovered",tool_calls:[]}}};
  hub.store.db.exec("UPDATE main_recovery SET due=0");
  await hub.modules.recovery.drain();
  expect(hub.modules.assistantStore.receipt(owner,request_id)).toBeDefined();
  await accept();
  await hub.modules.recovery.drain();
  expect(starts).toBe(1);
  expect(hub.store.db.query("SELECT 1 FROM main_recovery").get()).toBeNull();
});

async function piForeground(direct = true) {
  const device = hub.store.authenticate(`Bearer ${runtime}`)!.actor.id;
  const owner = direct ? await enableOwnerWork({ assistantWorkRuntime: device, assistantWorkEngine: "pi" })
    : hub.store.authenticate("Bearer " + human)!.actor.id;
  hub.store.registerRuntime(device, { protocol_version: 2, name: "server", engines: [{ name: "pi", version: "synthetic", sandbox: "os" }],
    features: ["stage_permissions"], tags: [], max_concurrent: 1 }, new Date());
  const {ai, native} = hub.modules;
  const connection = ai.connection(owner, {
    name: "Fixture", kind: "openai-compatible", host: "hub", base_url: "https://fixture.example/v1",
  });
  const profile = ai.profile(owner, { name:"Fast", connection:connection.id, engine:"lumio", model:"fast" });
  await native.setForeground(owner, {profile:profile.id, request_id:crypto.randomUUID(), expected_revision:0, tool_protocol:"pi"});
  const selected = ai.model(owner,profile.id);
  spyOn(ai,"model").mockReturnValue(selected);
  spyOn(selected.model,"complete").mockImplementation((input,options)=>model.complete(input,options));
  return await openMain();
}

const handoff = (to = "pi@server") => issueCall({
  command:"delegate", args:{ title:"Synthetic deck", to, brief:"Fixture facts", method:"typst" }
}, "exec");
const brokenResponse = () => new AssistantError("INVALID", {key:"assistant-model.invalid_tool_response",args:[]}, "model_protocol");

test("Pi foreground retries the same inference after discovery and confirms one atomic handoff without another completion", async () => {
  const conversation = await piForeground();
  const request = {conversation, request_id:requestId(), message:"Create an independent synthetic deck"};
  const seen:string[] = [];
  model = {async complete(input) {
    seen.push(JSON.stringify(input));
    if (seen.length === 1) return {content:"", tool_calls:[issueCall({command:"targets"},"exec")]};
    if (seen.length === 2) throw brokenResponse();
    return {content:"", tool_calls:seen.length === 3 ? [handoff()] : []};
  }};
  const chat = await client().assistantChat(request);
  const calls = hub.modules.assistantStore.calls(chat.turn.id);
  expect(calls.map(c=>[c.name,c.status,c.result]).at(-1)).toMatchObject(["work__delegate","succeeded",{kind:"job"}]);
  expect(calls).toHaveLength(2);
  expect(calls[0]?.status).toBe("succeeded");
  expect(seen).toHaveLength(3);
  expect(seen[1]).toEqual(seen[2]);
  expect(chat.turn.status).toBe("done");
  const receipt = calls[1]?.result as {task:string;job:string};
  expect(chat.messages.at(-1)?.content).toContain("lumio:"+receipt.task);
  expect(JSON.stringify(receipt)).not.toContain("lease");
  const task = (await client().workTask(receipt.task)).task;
  expect(task.description).toContain(request.message);
  expect(task.description).toContain("Fixture facts");
  expect(task.description).toContain("lumio runtime typst");
  const {spec} = await client().job(receipt.job);
  if (spec.run.kind !== "agent") throw new Error("expected an agent job");
  expect(spec.run.prompt).toContain(request.message);
  expect(spec.run.prompt).toContain("lumio runtime typst");
  expect((await client().assistantChat(request)).turn.id).toBe(chat.turn.id);
  const page = await checked("/v2/assistant/discussion", DiscussionPage, {conversation});
  expect(page.items[0]?.work).toHaveLength(1);
  expect(page.items[0]?.work?.[0]).toMatchObject({job:receipt.job,task:receipt.task,request_id:request.request_id});
});

test("Pi foreground reports a persistent response error to discussion after one retry", async () => {
  const conversation = await piForeground();
  let attempts = 0;
  model = {async complete() { attempts++; throw brokenResponse(); }};
  const chat = await client().assistantChat({ conversation, request_id:requestId(), message:"Synthetic question" });
  expect(attempts).toBe(2);
  expect(chat.turn.status).toBe("failed");
  expect(chat.turn.error).toBeTruthy();
  const page = await checked("/v2/assistant/discussion", DiscussionPage, {conversation});
  expect(page.items[0]?.error).toBe(chat.turn.error);
});

test("Pi foreground rolls back a failed dispatch and never retries after attempting a write", async () => {
  const conversation = await piForeground();
  let attempts = 0;
  model = {async complete() {
    if (++attempts === 1) return {content:"", tool_calls:[handoff("pi@missing")]};
    throw brokenResponse();
  }};
  const chat = await client().assistantChat({conversation,request_id:requestId(),message:"Synthetic job"});
  expect(attempts).toBe(2);
  expect(chat.turn.status).toBe("failed");
  expect(hub.modules.workStore.tasks()).toHaveLength(0);
});


test("Typst handoff saves a verified pair once, survives retry and leaves the task open", async () => {
  const { deviceFiles } = await import("../src/device-files.ts");
  const { createHash } = await import("node:crypto");
  const { FileHeartbeat, TypstDelivery } = await import("@lumio/schema");
  const conversation = await piForeground();
  const owner = hub.store.authenticate("Bearer "+human)!.actor.id;
  const device = hub.store.authenticate("Bearer "+runtime)!.actor.id;
  const broker = deviceFiles(hub.store);
  model = {async complete() { return {content:"", tool_calls:[handoff()]}; }};
  const chat = await client().assistantChat({conversation,request_id:requestId(),message:"Build fixture presentation"});
  const id = (hub.modules.assistantStore.calls(chat.turn.id)[0]!.result as {job:string}).job;
  const job = await client().job(id);
  const scanned = new Date().toISOString();
  const sha = (bytes: Buffer|string) => createHash("sha256").update(bytes).digest("hex");
  const pdf = Buffer.from("%PDF-1.7"), zip = Buffer.from("PK\x03\x04package");
  const receipt = TypstDelivery.parse({format:"lumio-typst-1",edition:"V1",compiler:"typst 0.15.1",
    entry:"main.typ",pdf:sha(pdf),zip:sha(zip),inputs:["main.typ","sources.md"].map(path=>({path,sha256:sha(path)}))});
  const parts = [Buffer.from(JSON.stringify(receipt)),pdf,zip].map((bytes,i)=>{
    const name="V1/V1."+["lumio.json","pdf","zip"][i];
    return {hit:{source:"Lab",name,key:sha(name),revision:sha(bytes),modified:scanned,verification:"content",bytes:bytes.length},bytes};
  });
  const inventory = {owner,roots:["Lab"],revision:sha("inventory"),scanned,
    files:3,bytes:1024,hashed:3,types:[],unreadable:0,truncated:false,duplicateFiles:0,duplicateBytes:0};
  const heartbeat = FileHeartbeat.parse({inventory,replies:[]});
  broker.sync(device,heartbeat,true);
  let corrupt = true;
  const timer = setInterval(()=>{
    const q = broker.sync(device,heartbeat,true);
    if (!q) return;
    const op = q.operation;
    const part = parts.find(p=>op.op==="search" ? p.hit.name.endsWith(op.query) : p.hit.key===op.key)!;
    const content = (corrupt && part.bytes===zip ? Buffer.from("PK\x03\x04changed") : part.bytes).toString("base64");
    broker.sync(device,FileHeartbeat.parse({inventory,replies:[{id:q.id,state:"ok",hits:op.op==="search" && part===parts[0]
      ? [part.hit, {...part.hit,key:sha("copy"),name:"backup/"+part.hit.name}] : [part.hit],...(op.op==="content"&&{content})}]}),true);
  },10);
  try {
    const { TypstPublished } = await import("@lumio/schema");
    await api("/v1/runtime/ack", { accepted: [id] }, runtime);
    const result = await api("/v1/runtime/results", { job:id, lease:job.spec.lease, status:"done",
      finished:new Date().toISOString(),report:"| \`V1.lumio.json\` |\nAdded figures." }, runtime);
    expect(result.status).toBe(200);
    expect(hub.modules.publications.state(owner,id)).toBe("pending");
    expect((await api("/v2/assistant/typst",{job:id},agent)).status).toBe(403);
    await expect(hub.modules.publications.save(owner,id)).rejects.toThrow();
    expect(hub.modules.publications.state(owner,id)).toBe("pending");
    corrupt=false;
    hub.store.db.query("UPDATE assistant_findings SET due=0 WHERE job=?").run(id);
    await hub.modules.delivery.drain();
    const state = TypstPublished.parse(hub.modules.publications.state(owner,id));
    const page = await checked("/v2/assistant/discussion", DiscussionPage,{conversation});
    expect(page.utterances?.[0]?.typst).toEqual(state);
    expect(page.utterances?.[0]?.content).toContain("V1");
    expect(page.utterances?.[0]?.content).toContain("Added figures.");
    expect(await checked("/v2/assistant/typst",TypstPublished,{job:id})).toEqual(state);
    const doc = await import("@lumio/storage").then(m=>m.readKnowledgeDocument(config.vault!,state.note,{stateDir:config.stateDir}));
    expect(doc.document.body).toContain("lumio:"+state.pdf);
    expect(doc.document.body).toContain("lumio:"+state.zip);
    expect(await client().workAttention()).toEqual([]);

    const task = job.spec.source!.task!;
    const revision = await dispatch(task, {comment:"Make a second edition"});
    for (const part of parts) {
      part.hit.name = part.hit.name.replaceAll("V1","V2");
      part.hit.key = sha(part.hit.name);
    }
    parts[0]!.bytes = Buffer.from(JSON.stringify({
      edition:"V2", pdf:"V2.pdf", source_zip:"V2.zip", pdf_sha256:receipt.pdf,
      zip_sha256:receipt.zip, title:"Synthetic export", inputs:[{file:"external record"}],
    }));
    parts[0]!.hit.bytes = parts[0]!.bytes.length;
    parts[0]!.hit.revision = sha(parts[0]!.bytes);
    await api("/v1/runtime/ack", { accepted: [revision.spec.id] }, runtime);
    await api("/v1/runtime/results", {job:revision.spec.id, lease:revision.spec.lease, status:"done",
      finished:new Date().toISOString(), report:"V2.lumio.json"},runtime);
    await hub.modules.delivery.drain();
    const updated = await hub.modules.publications.save(owner,revision.spec.id);
    expect(updated.note).toBe(state.note);
    const second = await import("@lumio/storage").then(m=>m.readKnowledgeDocument(config.vault!,state.note,{stateDir:config.stateDir}));
    expect(second.document.body).toContain("V2.pdf");
    expect(second.document.body).toContain("V1.pdf");
    const trash = await api("/v2/knowledge/notes/"+state.note, {request_id:requestId(),expected_revision:second.revision},human,"DELETE");
    expect(trash.ok).toBe(true);
    const third = await dispatch(task, {comment:"Publish a fresh copy"});
    await api("/v1/runtime/ack", {accepted:[third.spec.id]},runtime);
    await api("/v1/runtime/results", {job:third.spec.id,lease:third.spec.lease,status:"done",
      finished:new Date().toISOString(),report:"V2.lumio.json"},runtime);
    const replacement = await hub.modules.publications.save(owner, third.spec.id);
    expect(replacement.note).not.toBe(state.note);
    expect(hub.store.db.query("SELECT 1 FROM knowledge_trash WHERE id=?").get(state.note)).toBeTruthy();
  } finally { clearInterval(timer); }
});

test("Typst record requires a single complete manifest filename", async () => {
  const {manifestName} = await import("../src/typst-publications.ts");
  expect(manifestName("A.lumio.json B.lumio.json")).toBeUndefined();
  expect(manifestName("A.lumio.json.old")).toBeUndefined();
  expect(manifestName("V-2.lumio.json")).toBe("V-2.lumio.json");
});

async function openTopic(title: string) {
  const owner = hub.store.authenticate(`Bearer ${human}`)!.actor.id;
  const state = await checked("/v2/desk?topics=command", DeskState, {
    request_id: requestId(), expected_revision: hub.modules.deskStore.get(owner).revision,
    action: { op: "open", title, home: "idea_00000000000000000000000004" },
  }, "PUT");
  return state.active_desk!;
}
const sceneFor = (desk: string) => ({ scene: { desk, revision: 1, captured_at: new Date().toISOString(), timezone: "UTC", displayed: [] } });
const signalsFor = async (desk: string) => (await checked("/v2/desk/brief?desk=" + desk, DeskBrief)).signals;

test("Pi resolves explicit topics on free desk and shows one live task even when homes are shared", async () => {
  const conversation = await piForeground();
  const a = await openTopic("One"), b = await openTopic("Two"), c = await openTopic("Three");
  let step = 0, listed = "";
  model = { async complete(input) {
    if (++step === 1) return { content: "", tool_calls: [issueCall({command:"topics", args:{}}, "exec")] };
    listed = input.messages.at(-1)!.content;
    return { content: "", tool_calls: [issueCall({ command:"delegate", args: {
      title:"Shared", to:"pi@server", topic_ids:[a,b,a],
    }}, "exec")] };
  }};
  const chat = await client().assistantChat({conversation, request_id:requestId(), message:"Work on One and Two", focus:sceneFor("free")});
  expect(listed).toContain(a);
  expect(listed).toContain("Two");
  const receipt = hub.modules.assistantStore.calls(chat.turn.id).at(-1)?.result as {task:string;job:string};
  const detail = await client().workTask(receipt.task);
  expect(detail.task.topic_ids).toEqual([a,b]);
  expect(detail.task.references).toEqual([{module:"assistant", id:chat.messages.find(m => m.role === "user")!.id}]);
  expect((await api("/v1/runtime/ack", {accepted:[receipt.job]}, runtime)).status).toBe(200);
  expect((await signalsFor(a))?.[0]?.runs[0]?.status).toBe("assigned");
  expect((await api("/v1/runtime/sync", {running:[receipt.job],queued:[],outbox:0}, runtime)).status).toBe(200);
  for (const desk of [a,b]) expect(await signalsFor(desk)).toEqual([
    {task:receipt.task, reason:"owner", runs:[{id:receipt.job,status:"running"}]},
  ]);
  expect(await signalsFor(c)).toEqual([]);
});

test("creation inherits the sent scene, explicit IDs override it, adjustments preserve provenance", async () => {
  const conversation = await openMain();
  const a = await openTopic("Original"), b = await openTopic("Now");
  const create = async (desk: string, topic_ids?: string[]) => {
    let sent = false;
    model = { async complete() {
      if (sent) return { content:"Created", tool_calls:[] };
      sent = true;
      return { content:"", tool_calls:[issueCall({title:"Test", topic_ids,
        references:[{module:"knowledge",id:"idea_00000000000000000000000004"}]}, "work__task__create")] };
    }};
    const chat = await client().assistantChat({conversation, request_id:requestId(), message:"Create a task", focus:sceneFor(desk)});
    const result = WorkCommandResult.parse(hub.modules.assistantStore.calls(chat.turn.id).at(-1)?.result);
    if (result.kind !== "task") throw Error(result.kind);
    return result.task;
  };
  const first = await create(a);
  expect(first.topic_ids).toEqual([a]);
  expect((await create(a,[b,b])).topic_ids).toEqual([b]);
  expect((await create("free")).topic_ids).toEqual([]);
  expect((await signalsFor(a))?.map(s => s.task)).toEqual([first.id]);
  await command("work.task.update", {task:first.id,expected_revision:1,patch:{topic_ids:[]}});
  const updated = (await client().workTask(first.id)).task;
  expect(updated.topic_ids).toEqual([]);
  expect(updated.references.map(r => r.module)).toEqual(["knowledge","assistant"]);
  expect(await signalsFor(a)).toEqual([]);
  for (const [token, ids] of [[agent,[b]], [human,[a,"desk_00000000000000000000000001"]]] as const) {
    expect((await api("/v2/work/commands", {request_id:requestId(),operation:{op:"work.task.create",
      args:{title:"Rejected",topic_ids:ids}}}, token)).status).toBe(403);
  }
});

test("approval freezes the sent topic, checks it again and never switches to the current topic", async () => {
  const owner = hub.store.authenticate(`Bearer ${human}`)!.actor.id, conversation = await openMain();
  const a = await openTopic("Sent");
  const chat = await client().assistantChat({conversation, request_id:requestId(), message:"Delegate", focus:sceneFor(a)});
  const propose = async () => {
    const initial = await task();
    const tool = hub.modules.capabilities.tools(chat.turn.id).find(t => t.spec.name === "work__task__dispatch")!;
    const res = WorkCommandResult.parse(await tool.execute({task:initial.id,expected_revision:1,to:"pi@server"},
      {owner,actor:hub.store.assistantActor().id,request:requestId()}));
    if (res.kind !== "proposal") throw Error(res.kind);
    expect((await client().workTask(initial.id)).task.topic_ids).toEqual([]);
    return {id:initial.id, accept:()=>api("/v2/approval/proposals/"+res.proposal+"/accept",{})};
  };
  const first = await propose();
  const b = await openTopic("Switched");
  expect((await first.accept()).status).toBe(200);
  expect((await client().workTask(first.id)).task.topic_ids).toEqual([a]);
  expect(await signalsFor(b)).toEqual([]);
  const second = await propose();
  await checked("/v2/desk?topics=command", DeskState, {request_id:requestId(),expected_revision:hub.modules.deskStore.get(owner).revision,
    action:{op:"archive",id:a,archived:true}}, "PUT");
  expect((await second.accept()).status).toBe(403);
  expect((await client().workTask(second.id)).executions).toHaveLength(0);
});

test("manual dispatch replaces topics atomically, replays one job and live edits keep the same round", async () => {
  const a = await openTopic("Old"), b = await openTopic("New");
  const refs = [{module:"knowledge",id:"idea_00000000000000000000000004"}];
  const initial = await task({topic_ids:[a],references:refs});
  const request_id = requestId();
  const args = {task:initial.id,expected_revision:1,to:"pi@server",topic_ids:[b,b]};
  const send = () => command("work.task.dispatch",args,human,request_id);
  const result = await send();
  if (result.kind !== "job") throw Error(result.kind);
  expect(await send()).toEqual(result);
  const after = await client().workTask(initial.id);
  expect(after.task.topic_ids).toEqual([b]);
  expect(after.executions).toHaveLength(1);
  expect(await signalsFor(a)).toEqual([]);
  const patch = (expected_revision:number) => api("/v2/work/commands", {request_id:requestId(),operation:{
    op:"work.task.update",args:{task:initial.id,expected_revision,patch:{topic_ids:[a,b,a]}}
  }});
  expect((await patch(initial.revision)).status).toBe(409);
  expect((await patch(after.task.revision)).status).toBe(200);
  const edited = await client().workTask(initial.id);
  expect(edited.task).toMatchObject({topic_ids:[a,b],references:refs,turn:{job:result.job.spec.id,reason:"working"}});
  expect(edited.executions).toHaveLength(1);
  for (const desk of [a,b]) expect((await signalsFor(desk))?.map(s => s.task)).toEqual([initial.id]);
});

test("a second human cannot attach the first owner's topic, even when both can read its home", async () => {
  const topic = await openTopic("Owner only");
  hub.store.createActor("second-owner","human");
  const second = hub.store.createToken("secondary","second-owner");
  const before = hub.modules.work.tasks().length;
  const response = await api("/v2/work/commands", {request_id:requestId(),operation:{
    op:"work.task.create",args:{title:"Forbidden",topic_ids:[topic]}
  }},second);
  expect(response.status).toBe(403);
  expect(hub.modules.work.tasks()).toHaveLength(before);
});

test("Pi delegate inherits the original desk before approval and keeps it on acceptance", async () => {
  const conversation = await piForeground(false);
  const a = await openTopic("Original");
  const b = await openTopic("Current");
  model = {async complete() { return {content:"",tool_calls:[handoff()]}; }};
  const chat = await client().assistantChat({conversation,request_id:requestId(),message:"Make a deck",focus:sceneFor(a)});
  const result = hub.modules.assistantStore.calls(chat.turn.id).at(-1)?.result as {kind:string;task:string;proposal:string};
  expect(result.kind).toBe("proposal");
  const created = await client().workTask(result.task);
  expect(created.task.topic_ids).toEqual([a]);
  expect(created.executions).toEqual([]);
  expect((await api("/v2/approval/proposals/"+result.proposal+"/accept",{})).status).toBe(200);
  const approved = await client().workTask(result.task);
  expect(approved.executions).toHaveLength(1);
  expect(approved.task.topic_ids).toEqual([a]);
  expect(await signalsFor(b)).toEqual([]);
});

for (const running of [false, true]) test("Pi task pause preserves the task and requires a confirmed stop, running=" + running, async () => {
  const conversation = await piForeground();
  const chat = (message:string) => client().assistantChat({conversation,request_id:requestId(),message});
  model = {async complete() {return {content:"",tool_calls:[handoff()]};}};
  const start = await chat("Delegate fixture");
  const {task,job} = hub.modules.assistantStore.calls(start.turn.id)[0]!.result as {task:string;job:string};
  if (running) {
    expect((await api("/v1/runtime/ack",{accepted:[job]},runtime)).status).toBe(200);
    expect((await api("/v1/runtime/sync",{running:[job],queued:[],outbox:0},runtime)).status).toBe(200);
  }
  const invoke = async (command:string,args:Record<string,unknown>) => {
    let sent = false;
    model = {async complete() {
      if (sent) return {content:"Receipt checked",tool_calls:[]};
      sent = true;
      return {content:"",tool_calls:[issueCall({command,args},"exec")]};
    }};
    const reply = await chat(command);
    expect(reply.turn.status).toBe("done");
    return hub.modules.assistantStore.calls(reply.turn.id)[0]!;
  };
  const before = (await client().workTask(task)).task;
  expect((await invoke("task hand",{task,to:"human",expected_revision:before.revision})).status).toBe("failed");
  expect((await client().workTask(task)).task.revision).toBe(before.revision);
  expect(hub.store.executionStore.cancelRequested(job)).toBe(false);
  expect((await invoke("task pause",{job:"job_00000000000000000000000000"})).status).toBe("failed");
  expect(hub.store.executionStore.cancelRequested(job)).toBe(false);
  for (let attempt=0;attempt<2;attempt++) {
    const receipt = await invoke("task pause",{job});
    expect(receipt).toMatchObject({status:"succeeded",result:{job,task,terminal:!running,
      status:running?"running":"cancelled",cancellation_requested:running,stopped:!running}});
    expect(JSON.stringify(receipt.result)).not.toContain("lease");
  }
  expect(hub.store.executionStore.cancelRequested(job)).toBe(running);
  expect((await client().workTask(task)).task.outcome).toBe("open");
});
