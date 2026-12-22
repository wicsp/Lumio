import { beforeEach as beforeLocale, afterEach as afterLocale } from "bun:test";
let previousLocale: string | undefined;
beforeLocale(() => { previousLocale = process.env.LUMIO_LANG; process.env.LUMIO_LANG = "zh"; });
afterLocale(() => { if (previousLocale === undefined) delete process.env.LUMIO_LANG; else process.env.LUMIO_LANG = previousLocale; });
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionOverview, AssistantMemory, AssistantMemoryCommandResult, ApiError, WorkCommandResult, WorkTaskDetail, AssistantChatResult, AssistantEvent, Job, ExecutionRoutine, ExecutionRoutineInfo, RuntimeSync, StoredArtifact, type RuntimeRegistration } from "@lumio/schema";
import { createHash } from "node:crypto";
import { routineJobId } from "@lumio/execution";
import { startHub } from "../src/server.ts";
import { readConfig } from "../src/config.ts";
import { HubStore } from "../src/store.ts";
import { V2_ROUTES } from "../src/v2.ts";

let temp: string, hub: Awaited<ReturnType<typeof startHub>>, human: string, agent: string, runtime: string, runtimeActor: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "lumio-v2-"));
  const store = await HubStore.open(temp);
  store.createActor("owner", "human"); store.createActor("agent", "agent");
  runtimeActor = store.createActor("server", "runtime").id;
  human = store.createToken("owner", "owner"); agent = store.createToken("agent", "agent"); runtime = store.createToken("server", "server");
  const registration: RuntimeRegistration = { protocol_version: 2, name: "server", engines: [{ name: "pi", version: "0.50.1", sandbox: "none" }], tags: [], max_concurrent: 1 };
  store.registerRuntime(runtimeActor, registration, new Date()); store.close();
  hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), localRuntime: "server", port: 0 }, { log() {},
    assistantModel: { async complete(input, options) { options.token("合成回答"); return { content: `合成回答：${input.messages.at(-1)?.content}`, tool_calls: [] }; } },
  });
});
afterEach(async () => { await hub?.stop(); await rm(temp, { recursive: true, force: true }); });
function request(path: string, body?: unknown, token = human) {
  return fetch(`http://127.0.0.1:${hub.server.port}${path}`, { method: body === undefined ? "GET" : "POST",
    headers: { "Accept-Language": "zh", Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
test("Runtime update downloads survive a slow proxy without extending the health timeout", async () => {
  const version = hub.store.runtimeVersion;
  const folder = join(temp, "updates", version);
  const archive = "lumio-darwin-arm64.tar.gz";
  const bytes = Buffer.alloc(8 * 1024 * 1024, 0x5a);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "manifest.json"), "{}");
  await writeFile(join(folder, archive), bytes);

  const relay = createServer(client => {
    const upstream = createConnection(hub.server.port!, "127.0.0.1");
    let resume: ReturnType<typeof setTimeout> | undefined;
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.once("close", () => { clearTimeout(resume); upstream.destroy(); });
    client.pipe(upstream);
    upstream.once("data", first => {
      upstream.pause();
      client.write(first);
      // Fill the upstream connection's buffers until after Bun's 10-second default expires.
      resume = setTimeout(() => upstream.pipe(client), 16_000);
    });
  });
  const timeout = spyOn(hub.server, "timeout");
  try {
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const { port } = relay.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/v2/execution/updates/${version}/${archive}`, {
      headers: { Authorization: `Bearer ${runtime}`, Connection: "close" }, signal: AbortSignal.timeout(25_000),
    });
    expect(response.status).toBe(200);
    expect(createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex"))
      .toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(timeout).toHaveBeenCalledWith(expect.any(Request), 120);
    expect((await request("/health")).status).toBe(200);
    expect(timeout).toHaveBeenCalledTimes(1);
  } finally {
    relay.close();
    timeout.mockRestore();
  }
});
test("a second Hub cannot own the same business directory; stopping releases the OS lease", async () => {
  await expect(startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), port: 0 }, { log() {} })).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await request("/v2/work/tasks")).status).toBe(200);
  await hub.stop(); hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), port: 0 }, { log() {} });
  expect((await request("/v2/work/tasks")).status).toBe(200);
});
let sequence = 0;
async function command(op: string, args: Record<string, unknown>, requestId = `synthetic-command-${++sequence}`) {
  const response = await request("/v2/work/commands", { request_id: requestId, operation: { op, args } });
  expect(response.status).toBe(200); return WorkCommandResult.parse(await response.json());
}
test("Hub manages Work without a Knowledge directory, uses explicit dispatch and keeps v1 objects distinct", async () => {
  expect(hub.modules.work.tasks()).toEqual([]);
  expect(await (await request("/v2/system/status")).json()).toMatchObject({ watching: false });
  const created = await command("work.task.create", { title: "合成工作", description: "固定输入" });
  if (created.kind !== "task") throw new Error("task expected");
  expect(hub.store.db.query("SELECT * FROM jobs").all()).toEqual([]);
  expect("path" in created.task).toBe(false);
  const old = await request("/v2/approval/privileged", { operation: { op: "task.dispatch", args: { task: created.task.id, trigger: "cli" } } });
  expect(old.status).toBe(400); expect(ApiError.parse(await old.json()).error.code).toBe("INVALID");
  const first = await command("work.task.dispatch", { to: "pi@server", task: created.task.id }, "synthetic-dispatch-0001");
  const repeated = await command("work.task.dispatch", { to: "pi@server", task: created.task.id }, "synthetic-dispatch-0001");
  expect(repeated).toEqual(first); expect(hub.store.db.query("SELECT * FROM jobs").all()).toHaveLength(1);
  if (first.kind !== "job") throw new Error("job expected");
  await request("/v1/runtime/ack", { accepted: [first.job.spec.id] }, runtime);
  const result = { job: first.job.spec.id, lease: first.job.spec.lease, status: "done", finished: new Date().toISOString(), report: "合成结果" };
  expect((await request("/v1/runtime/results", result, runtime)).status).toBe(200);
  expect((await request("/v1/runtime/results", result, runtime)).status).toBe(200);
  const detail = WorkTaskDetail.parse(await (await request(`/v2/work/tasks/${created.task.id}`)).json());
  expect(detail.task.outcome).toBe("open"); expect(detail.task.turn).toMatchObject({holder:"nobody",reason:"idle"});
  expect(detail.comments).toHaveLength(1); expect(detail.executions[0]!.applied).toBe(true);
  expect(Job.parse(first.job).spec.protocol_version).toBe(2);
  await hub.stop();
  hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), port: 0 }, { log() {} });
  expect(hub.modules.work.detail(created.task.id).comments).toHaveLength(1);
});

test("v2 retains shared authorization, request validation, revision conflicts and actor-owned dialogue", async () => {
  const denied = await request("/v2/work/commands", { request_id: "synthetic-denied-0001", operation: { op: "work.task.create", args: { title: "允许" } } }, agent);
  expect(denied.status).toBe(200); expect(hub.modules.work.tasks()).toHaveLength(1);
  const created = await command("work.task.create", { title: "合成工作" });
  if (created.kind !== "task") throw new Error("task expected");
  const saved = await command("work.task.update", { task: created.task.id, expected_revision: 1, patch: { description: "已保存" } });
  expect(saved.kind).toBe("task");
  const conflict = await request("/v2/work/commands", { request_id: "synthetic-conflict-0001", operation: { op: "work.task.update", args: { task: created.task.id, expected_revision: 1, patch: { description: "陈旧" } } } });
  expect(conflict.status).toBe(409); expect(ApiError.parse(await conflict.json()).error.code).toBe("CONFLICT");
  const chat = AssistantChatResult.parse(await (await request("/v2/assistant/chat", { request_id: "synthetic-chat-0001", message: "你好" })).json());
  expect(chat.turn.status).toBe("done"); expect(chat.messages.at(-1)?.content).toContain("你好");
  expect((await request("/v2/assistant/chat", { request_id: "synthetic-chat-0002", message: "越权" }, agent)).status).toBe(403);
  const stranger = hub.store.createActor("stranger", "human");
  const strangerToken = hub.store.createToken("stranger", stranger.name);
  expect((await request(`/v2/assistant/conversations/${chat.conversation.id}`, undefined, strangerToken)).status).toBe(404);
  expect((await request(`/v2/work/tasks?status=bad`)).status).toBe(400);
});

test("all v2 routes obey the shared deny policy before reading bodies or exposing objects", async () => {
  await hub.stop(); hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), port: 0 }, { log() {}, authorize: () => ({ result: "deny", reason: "synthetic denial" }) });
  const prefixes = {
    "/glances/": "gln", "/inbox/captures/": "cap", "/collections/": "col", "/proposals/": "prop", "/push/devices/": "pdev", "/tools/": "tool",
    "/conversations/": "conv", "/projects/": "prj", "/routines/": "rtn", "/explorations/": "xpl", "/project-deployments/": "prop",
  };
  const id = (prefix: string) => `${prefix}_00000000000000000000000001`;
  for (const route of V2_ROUTES) {
    const prefix = Object.entries(prefixes).find(([path]) => route.path.includes(path))?.[1] ?? "task";
    const path = route.path.replace("<job>", id("job")).replace("<artifact>", id("art")).replace("<id>", id(prefix));
    const response = await fetch(`http://127.0.0.1:${hub.server.port}${path}`, { method: route.method, headers: { "Accept-Language": "zh", Authorization: `Bearer ${human}` } });
    expect(response.status, `${route.method} ${path}`).toBe(403);
    expect(ApiError.parse(await response.json()).error.reason).toBe("synthetic denial");
  }
});

test("v2 Routine plans and historical results work without Knowledge or Task, preserve protocol 2 and refuse agent writes", async () => {
  const body = { request_id: "synthetic-routine-0001", operation: { op: "execution.routine.create", args: { title: "合成例行工作", description: "第一版", schedule: "* * * * *", timezone: "UTC", assignee: "pi@server" } } };
  expect((await request("/v2/execution/commands", body, agent)).status).toBe(403);
  const created = ExecutionRoutine.parse(await (await request("/v2/execution/commands", body)).json());
  expect(ExecutionRoutine.parse(await (await request("/v2/execution/commands", body)).json())).toEqual(created);
  const legacy = RuntimeSync.parse(await (await request("/v1/runtime/sync", { running: [], queued: [], outbox: 0 }, runtime)).json());
  expect(legacy.routines).toEqual([]);
  const syncManaged = async () => RuntimeSync.parse(await (await fetch(`http://127.0.0.1:${hub.server.port}/v1/runtime/sync`, {
    method: "POST", headers: { Authorization: `Bearer ${runtime}`, "Content-Type": "application/json", "X-Lumio-Features": "agent_admission" },
    body: JSON.stringify({ running: [], queued: [], outbox: 0 }),
  })).json());
  const device = hub.store.runtimes(new Date()).find(device => device.registration.name === "server")!;
  const { version, platform, install, ...registration } = device.registration;
  hub.store.registerRuntime(device.actor, { ...registration, features: ["agent_admission"],
    version: version ?? undefined, platform: platform ?? undefined, install: install ?? undefined }, new Date());
  const first = await syncManaged();
  expect(first.jobs).toEqual([]); expect(first.routines).toHaveLength(1);
  const old = first.routines[0]!;
  const changed = { request_id: "synthetic-routine-0002", operation: { op: "execution.routine.update", args: { routine: created.id, expected_revision: 1, patch: { description: "第二版" } } } };
  expect((await request("/v2/execution/commands", changed)).status).toBe(200);
  const sync = await syncManaged();
  expect(sync.routines[0]!.lease).not.toBe(old.lease);
  const fired = new Date(Math.floor(Date.now() / 60_000) * 60_000), id = routineJobId(created.id, fired);
  const result = { job: id, lease: old.lease, status: "done", finished: new Date().toISOString(), report: "离线结果" };
  expect((await request("/v1/runtime/results", result, runtime)).status).toBe(200);
  expect((await request("/v1/runtime/results", result, runtime)).status).toBe(200);
  expect(Job.parse(await (await request(`/v2/execution/jobs/${id}`)).json()).spec.run).toEqual(old.template.run);
  const list = ExecutionRoutineInfo.array().parse(await (await request("/v2/execution/routines")).json());
  expect(list[0]!.last?.job).toBe(id); expect(hub.modules.work.tasks()).toEqual([]);
  expect((await request("/v2/approval/privileged", { operation: { op: "routine.followup", args: { routine: created.id, job: id } } })).status).toBe(400);
  await hub.stop(); hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), localRuntime: "server", port: 0 }, { log() {} });
  expect(hub.modules.routines.get(created.id).description).toBe("第二版");
});

test("a failed dispatch audit rolls back Job, Work execution, status and request receipt together", async () => {
  const created = await command("work.task.create", { title: "事务验证" });
  if (created.kind !== "task") throw new Error("task expected");
  const audit = hub.store.audit.bind(hub.store); let fail = true;
  hub.store.audit = (...args) => { if (fail && args[1] === "work.command") { fail = false; throw new Error("synthetic audit failure"); } return audit(...args); };
  const body = { request_id: "synthetic-transaction-0001", operation: { op: "work.task.dispatch", args: { to: "pi@server", task: created.task.id } } };
  expect((await request("/v2/work/commands", body)).status).toBe(500);
  expect(hub.store.db.query("SELECT * FROM jobs").all()).toEqual([]);
  expect(hub.modules.work.detail(created.task.id).executions).toEqual([]);
  expect(hub.modules.work.task(created.task.id).turn.reason).toBe("todo");
  expect((await request("/v2/work/commands", body)).status).toBe(200);
  expect(hub.store.db.query("SELECT * FROM jobs").all()).toHaveLength(1);
});

test("file routes enforce runtime ownership, explicit private reads and staged content verification", async () => {
  const created = await command("work.task.create", { title: "文件边界" }); if (created.kind !== "task") throw new Error("task expected");
  const dispatched = await command("work.task.dispatch", { to: "pi@server", task: created.task.id }); if (dispatched.kind !== "job") throw new Error("job expected");
  await request("/v1/runtime/ack", { accepted: [dispatched.job.spec.id] }, runtime);
  const bytes = Buffer.from("合成私密文件"), id = "art_00000000000000000000000001";
  const metadata = StoredArtifact.parse({ id, owner: { module: "execution", id: dispatched.job.spec.id }, key: `${id}.bin`, size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), media_type: "text/plain", status: "staged", private: true, created: new Date().toISOString() });
  expect((await request("/v2/execution/artifacts", metadata)).status).toBe(403);
  hub.store.createActor("other-runtime", "runtime"); const other = hub.store.createToken("other-runtime", "other-runtime");
  expect((await request("/v2/execution/artifacts", metadata, other)).status).toBe(403);
  expect((await request("/v2/execution/artifacts", metadata, runtime)).status).toBe(200);
  const upload = (data: Uint8Array) => fetch(`http://127.0.0.1:${hub.server.port}/v2/execution/artifacts/${id}`, { method: "PUT", headers: { "Accept-Language": "zh", Authorization: `Bearer ${runtime}` }, body: data });
  expect((await upload(Buffer.from("wrong"))).status).toBe(400); expect(hub.modules.artifacts.get(id).status).toBe("staged");
  expect((await upload(bytes)).status).toBe(200); expect((await upload(bytes)).status).toBe(200);
  expect(await (await request(`/v2/execution/jobs/${dispatched.job.spec.id}/artifacts`)).json()).toEqual([]);
  expect((await request(`/v2/execution/artifacts/${id}/content`)).status).toBe(404);
  expect((await request(`/v2/execution/artifacts/${id}/content?include_private=true`, undefined, agent)).status).toBe(403);
  expect(await (await request(`/v2/execution/artifacts/${id}/content?include_private=true`)).text()).toBe("合成私密文件");
  async function cli(args: string[]) {
    const child = Bun.spawn([process.execPath, new URL("../../cli/src/main.ts", import.meta.url).pathname, ...args], {
      env: { LUMIO_LANG: "zh", HOME: temp, PATH: temp, LUMIO_HUB_URL: `http://127.0.0.1:${hub.server.port}`, LUMIO_TOKEN: human }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]); return { code, stdout, stderr };
  }
  const listed = await cli(["job", "artifacts", dispatched.job.spec.id, "--include-private", "--json"]);
  expect(listed.code).toBe(0); expect(StoredArtifact.array().parse(JSON.parse(listed.stdout))).toHaveLength(1);
  const target = join(temp, "download.bin"), downloaded = await cli(["job", "download", id, "--output", target, "--include-private", "--json"]);
  expect(downloaded.code).toBe(0); expect(StoredArtifact.parse(JSON.parse(downloaded.stdout)).status).toBe("ready"); expect(await readFile(target)).toEqual(bytes);
  expect((await cli(["job", "download", id, "--output", target, "--include-private", "--json"])).code).toBe(1);
  expect(await readFile(target)).toEqual(bytes);
});

test("CLI uses database tasks and projects, preserves conflicting edit files, and exposes assistant JSON and streams", async () => {
  async function cli(args: string[]) {
    const child = Bun.spawn([process.execPath, new URL("../../cli/src/main.ts", import.meta.url).pathname, ...args], {
      env: { LUMIO_LANG: "zh", HOME: temp, PATH: process.env.PATH, LUMIO_HUB_URL: `http://127.0.0.1:${hub.server.port}`, LUMIO_TOKEN: human }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  }
  const projectOutput = await cli(["project", "new", "合成项目", "--json"]);
  expect(projectOutput.code).toBe(0);
  const project = WorkCommandResult.parse(JSON.parse(projectOutput.stdout));
  if (project.kind !== "project") throw new Error("project expected");
  const path = join(temp, "description.md"); await writeFile(path, "第一版正文");
  const output = await cli(["task", "new", "合成任务", "--project", project.project.id, "--file", path, "--json"]);
  expect(output.code).toBe(0);
  const task = WorkCommandResult.parse(JSON.parse(output.stdout)); if (task.kind !== "task") throw new Error("task expected");
  expect((await cli(["task", "hand", task.task.id, "--to", "human", "--json"])).code).toBe(0);
  await writeFile(path, "第二版正文");
  const conflict = await cli(["task", "edit", task.task.id, "--file", path, "--revision", "1", "--json"]);
  expect(conflict.code).toBe(1); expect(ApiError.parse(JSON.parse(conflict.stdout)).error.code).toBe("CONFLICT");
  expect(await readFile(path, "utf8")).toBe("第二版正文");
  expect((await cli(["task", "edit", task.task.id, "--file", path, "--revision", "2", "--json"])).code).toBe(0);
  const shown = await cli(["task", "show", task.task.id, "--json"]);
  expect(WorkTaskDetail.parse(JSON.parse(shown.stdout)).task.description).toBe("第二版正文");
  const memory = AssistantMemoryCommandResult.parse(JSON.parse((await cli(["chat", "memory", "remember", "合成CLI偏好", "--json", "--request-id", "synthetic-cli-memory"])).stdout));
  if (memory.kind !== "memory") throw new Error("memory expected");
  expect(AssistantMemory.array().parse(JSON.parse((await cli(["chat", "memory", "list", "--json"])).stdout))).toHaveLength(1);
  expect((await cli(["chat", "memory", "forget", memory.memory.id, "--json"])).code).toBe(0);
  expect(JSON.parse((await cli(["chat", "memory", "remember", "合成CLI偏好", "--json", "--request-id", "synthetic-cli-memory"])).stdout).kind).toBe("forgotten");
  const chat = await cli(["chat", "你好", "--json"]); expect(chat.code).toBe(0);
  const dialogue = AssistantChatResult.parse(JSON.parse(chat.stdout)); expect(dialogue.turn.status).toBe("done");
  const streamed = await cli(["chat", "继续", "--conversation", dialogue.conversation.id, "--stream"]);
  expect(streamed.code).toBe(0);
  const events = streamed.stdout.trim().split("\n").map((line) => AssistantEvent.parse(JSON.parse(line)));
  expect(events.some((value) => value.type === "token")).toBe(true); expect(events.at(-1)?.type).toBe("result");
  const routineOutput = await cli(["routine", "new", "合成定时工作", "--schedule", "* * * * *", "--to", "pi@server", "--timezone", "UTC", "--file", path, "--json"]);
  expect(routineOutput.code).toBe(0);
  const routine = ExecutionRoutine.parse(JSON.parse(routineOutput.stdout));
  expect(ExecutionRoutineInfo.array().parse(JSON.parse((await cli(["routine", "list", "--json"])).stdout))).toHaveLength(1);
  expect((await cli(["routine", "status", routine.id, "paused", "--json"])).code).toBe(0);
  const routineConflict = await cli(["routine", "edit", routine.id, "--file", path, "--revision", "1", "--json"]);
  expect(routineConflict.code).toBe(1); expect(ApiError.parse(JSON.parse(routineConflict.stdout)).error.code).toBe("CONFLICT");
  expect(await readFile(path, "utf8")).toBe("第二版正文");
  expect((await cli(["routine", "status", routine.id, "active", "--json"])).code).toBe(0);
  const plan = hub.modules.routines.plans(runtimeActor)[0]!;
  const fired = new Date(Math.floor(Date.now() / 60_000) * 60_000), job = routineJobId(routine.id, fired);
  expect((await request("/v1/runtime/results", { job, lease: plan.lease, status: "done", finished: new Date().toISOString(), report: "追问来源" }, runtime)).status).toBe(200);
  const followup = await cli(["routine", "followup", routine.id, job, "--json"]); expect(followup.code).toBe(0);
  const followupTask = WorkCommandResult.parse(JSON.parse(followup.stdout));
  if (followupTask.kind !== "task") throw new Error("task expected");
  expect(followupTask.task.turn.holder).toBe("human"); expect(followupTask.task.description).toContain("追问来源");
  expect(followupTask.task.references).toEqual([{ module: "execution", id: routine.id }, { module: "execution", id: job }]);
});


test("explicit memory API is human-only, owner-scoped, audited and cannot resurrect forgotten content", async () => {
  const path = "/v2/assistant/memory-commands";
  const payload = { request_id: "synthetic-memory-api-001", operation: { op: "assistant.memory.remember", args: { content: "合成偏好" } } };
  expect((await request(path, payload, agent)).status).toBe(403);
  expect((await request(path, { ...payload, owner: "injected" })).status).toBe(400);
  const first = AssistantMemoryCommandResult.parse(await (await request(path, payload)).json());
  if (first.kind !== "memory") throw new Error("memory expected");
  expect(await (await request(path, payload)).json()).toEqual(first);
  expect(AssistantMemory.array().parse(await (await request("/v2/assistant/memories")).json())).toHaveLength(1);
  const stranger = hub.store.createActor("memory-stranger", "human"), token = hub.store.createToken("memory-stranger", stranger.name);
  expect(await (await request("/v2/assistant/memories", undefined, token)).json()).toEqual([]);
  const forget = { request_id: "synthetic-memory-forget", operation: { op: "assistant.memory.forget", args: { memory: first.memory.id } } };
  expect((await request(path, forget, token)).status).toBe(200);
  expect(await hub.modules.assistant.memories(first.memory.owner)).toHaveLength(1);
  expect((await request(path, forget)).status).toBe(200);
  expect(await (await request(path, payload)).json()).toEqual({ kind: "forgotten", memory: first.memory.id });
  expect(await (await request("/v2/assistant/memories")).json()).toEqual([]);
  const source = { ...payload, request_id: "synthetic-memory-source", operation: { op: "assistant.memory.remember", args: { content: "不可访问", sources: [{ module: "knowledge", id: "pap_00000000000000000000000001" }] } } };
  expect((await request(path, source)).status).toBe(404);
  hub.store.db.exec("CREATE TRIGGER fail_memory_audit BEFORE INSERT ON audit WHEN NEW.operation='assistant.memory.command' AND NEW.execution_result='applied' BEGIN SELECT RAISE(FAIL,'synthetic audit'); END");
  expect((await request(path, { ...payload, request_id: "synthetic-memory-rollback" })).status).toBe(500);
  expect(await (await request("/v2/assistant/memories")).json()).toEqual([]);
  expect(hub.store.db.query("SELECT * FROM assistant_memory_requests WHERE request='synthetic-memory-rollback'").all()).toEqual([]);
});

test("injected assistant tools use a persistent agent identity without a credential or owner authority", async () => {
  await hub.stop(); let calls = 0, toolActor = "";
  hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), port: 0 }, { log() {},
    assistantModel: { async complete() { return ++calls === 1 ? { content: "", tool_calls: [{ id: "provider-id", name: "fixture_read", args: {} }] } : { content: "完成", tool_calls: [] }; } },
    assistantTools: [{ spec: { name: "fixture_read", description: "fixture", input_schema: { type: "object" } }, effect: "read", async execute(_args, context) {
      toolActor = context.actor; expect(context.owner).not.toBe(context.actor); expect(hub.store.actors().find(a => a.id === context.actor)?.role).toBe("agent"); return { text: "合成" };
    } }],
  });
  expect(AssistantChatResult.parse(await (await request("/v2/assistant/chat", { request_id: "synthetic-agent-chat", message: "资料" })).json()).turn.status).toBe("done");
  expect(hub.store.assistantActor().id).toBe(toolActor);
  expect(hub.store.db.query("SELECT * FROM tokens WHERE actor_id=?").all(toolActor)).toEqual([]);
  await hub.stop(); hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: temp }), port: 0 }, { log() {} });
  expect(hub.store.assistantActor().id).toBe(toolActor);
});

test("only human clients can read the bounded execution overview", async () => {
  const path = "/v2/execution/overview";
  const overview = ExecutionOverview.parse(await (await request(path)).json());
  expect(overview).toEqual({ activity: [], activity_live_count: 0, execution_count: 0, standalone_attention: { total: 0, items: [] } });
  for (const token of [agent, runtime]) expect((await request(path, undefined, token)).status).toBe(403);
  expect((await request(path + "?before=invalid")).status).toBe(400);
  expect((await request(path + "?limit=1")).status).toBe(400);
});
