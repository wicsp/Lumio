import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentInfo, AgentTokenIssued, Job, RuntimeSync, WorkAttention, WorkCommandResult, WorkTaskDetail } from "@lumio/schema";
import { startHub } from "../src/server.ts";
import { readConfig } from "../src/config.ts";
import { HubStore } from "../src/store.ts";

let temp: string, hub: Awaited<ReturnType<typeof startHub>>, human: string, runtime: string, manual: string, logs: string[];
let now: Date, seq = 0;
let daemon: ReturnType<typeof Bun.spawn> | undefined;
const url = () => `http://127.0.0.1:${hub.server.port}`;
async function api(path: string, body?: unknown, token = human, features = false) {
  return fetch(url() + path, { method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(features ? { "X-Lumio-Features": "other, job-access" } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function command(op: string, args: object, token = human) {
  const response = await api("/v2/work/commands", { request_id: `synthetic-access-${++seq}`, operation: { op, args } }, token);
  expect(response.status).toBe(200); return WorkCommandResult.parse(await response.json());
}
async function round(timeout_seconds = 120) {
  const created = await command("work.task.create", { title: "Synthetic access" });
  if (created.kind !== "task") throw new Error("Expected task");
  const dispatched = await command("work.task.dispatch", { task: created.task.id, to: "pi@server" });
  if (dispatched.kind !== "job") throw new Error("Expected job");
  if (timeout_seconds !== 120) hub.store.executionStore.save({ ...dispatched.job, spec: { ...dispatched.job.spec, timeout_seconds } });
  return { task: created.task, job: dispatched.job };
}
const heartbeat = { running: [], queued: [], outbox: 0 };
async function delivery() { return RuntimeSync.parse(await (await api("/v1/runtime/sync", heartbeat, runtime, true)).json()); }
async function ack(job: Job) { expect((await api("/v1/runtime/ack", { accepted: [job.spec.id] }, runtime)).status).toBe(200); }

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "lumio-agent-access-")); now = new Date(); logs = [];
  const state = join(temp, "state"), store = await HubStore.open(state);
  store.createActor("owner", "human"); store.createActor("server", "runtime");
  human = store.createToken("human", "owner"); runtime = store.createToken("runtime", "server"); manual = store.issueAgentToken("personal").token;
  const actor = store.actors().find(value => value.name === "server")!;
  store.registerRuntime(actor.id, { protocol_version: 2, name: "server", engines: [{ name: "pi", version: "1.4.0", sandbox: "none" }], tags: [], max_concurrent: 1 }, now);
  store.close();
  await cp(new URL("../../../fixtures/query-vault", import.meta.url), join(temp, "vault"), { recursive: true });
  hub = await startHub({ ...readConfig({ HOME: temp, LUMIO_STATE_DIR: state, LUMIO_VAULT: join(temp, "vault") }), localRuntime: "server", port: 0 }, { now: () => now, log: line => logs.push(line) });
});
afterEach(async () => { daemon?.kill("SIGTERM"); await daemon?.exited; daemon = undefined; await hub?.stop(); await rm(temp, { recursive: true, force: true }); });

test("human manages agent tokens; labels are scoped to the agent; listings and audit contain no plaintext", async () => {
  for (const token of [manual, runtime]) for (const [path, body] of [["/v2/agents", undefined], ["/v2/agents/tokens", { name: "test" }], ["/v2/agents/revoke", { name: "personal" }]] as const) expect((await api(path, body, token)).status).toBe(403);
  const issued = AgentTokenIssued.parse(await (await api("/v2/agents/tokens", { name: "codex@mac", label: "synthetic-first" })).json());
  const second = AgentTokenIssued.parse(await (await api("/v2/agents/tokens", { name: issued.actor.name, label: "synthetic-second" })).json());
  expect(second.actor).toEqual(issued.actor);
  expect((await api("/v2/agents/tokens", { name: "owner" })).status).toBe(409);
  expect((await api("/v2/agents/tokens", { name: "agent", label: "../bad" })).status).toBe(400);
  expect((await api("/v2/work/tasks", undefined, issued.token)).status).toBe(200);
  const listed = AgentInfo.array().parse(await (await api("/v2/agents")).json());
  expect(listed.find(value => value.actor.name === issued.actor.name)?.tokens).toEqual(expect.arrayContaining([expect.objectContaining({ label: issued.label, kind: "manual", last_used: expect.any(String) })]));
  expect(JSON.stringify(listed)).not.toContain(issued.token);
  expect((await api("/v2/agents/revoke", { name: "personal", label: issued.label })).status).toBe(404);
  expect((await api("/v2/agents/revoke", { name: issued.actor.name, label: issued.label })).status).toBe(204);
  expect((await api("/v2/work/tasks", undefined, issued.token)).status).toBe(401);
  expect((await api("/v2/work/tasks", undefined, second.token)).status).toBe(200);
  expect((await api("/v2/agents/revoke", { name: issued.actor.name })).status).toBe(204);
  expect((await api("/v2/work/tasks", undefined, second.token)).status).toBe(401);
  expect(JSON.stringify(hub.store.db.query("SELECT * FROM tokens").all())).not.toContain(issued.token);
  expect(JSON.stringify(hub.store.db.query("SELECT * FROM audit").all()) + logs.join("\n")).not.toContain(issued.token);
});

test("feature negotiation, redelivery rotation, per-round identity, permissions and result invalidation", async () => {
  const { task, job } = await round();
  const legacy = await (await api("/v1/runtime/sync", heartbeat, runtime)).json();
  expect(Object.keys(legacy as object).sort()).toEqual(["cancel", "jobs", "routines"]);
  const first = (await delivery()).access![0]!, access = (await delivery()).access![0]!;
  expect(first.token).not.toBe(access.token); expect((await api("/v2/work/tasks", undefined, first.token)).status).toBe(401);
  await ack(job);
  expect((await delivery()).access).toEqual([]);
  expect((await api("/v2/work/tasks", undefined, access.token)).status).toBe(200);
  const comment = await command("work.task.comment", { task: task.id, body: "Synthetic round comment" }, access.token);
  expect(comment.kind).toBe("comment");
  const denied = await api("/v2/work/commands", { request_id: `synthetic-denied-${++seq}`, operation: { op: "work.task.finish", args: { task: task.id, expected_revision: task.revision, outcome: "done" } } }, access.token);
  expect(denied.status).toBe(403); expect(await denied.json()).toMatchObject({ error: { reason: "agent-operation-not-allowed" } });
  expect((await api("/v2/knowledge/search?q=test&include_private=true", undefined, access.token)).status).toBe(403);
  const agents = AgentInfo.array().parse(await (await api("/v2/agents")).json());
  expect(agents.find(value => value.actor.id === access.actor)).toMatchObject({ actor: { name: "pi@server" }, tokens: [expect.objectContaining({ kind: "job", job: job.spec.id })] });
  expect((await api("/v1/runtime/results", { job: job.spec.id, lease: job.spec.lease, status: "done", finished: now.toISOString(), report: "Synthetic round report" }, runtime)).status).toBe(200);
  expect((await api("/v2/work/tasks", undefined, access.token)).status).toBe(401);
  expect((await api("/v2/work/tasks", undefined, manual)).status).toBe(200);
  expect(JSON.stringify(hub.store.executionStore.get(job.spec.id)) + logs.join("\n")).not.toContain(access.token);
});

for (const condition of ["cancel", "lease", "expires"] as const) test(`job credential immediately fails after ${condition}`, async () => {
  const { job } = await round(1), access = (await delivery()).access![0]!; await ack(job);
  expect((await api("/v2/work/tasks", undefined, access.token)).status).toBe(200);
  if (condition === "cancel") expect((await api(`/v2/execution/jobs/${job.spec.id}/cancel`, {})).status).toBe(200);
  else if (condition === "lease") hub.store.executionStore.save({ ...hub.store.executionStore.get(job.spec.id)!, spec: { ...job.spec, lease: "synthetic-replacement-lease" } });
  else {
    now = new Date(Date.parse(access.expires));
    const listed = AgentInfo.array().parse(await (await api("/v2/agents")).json());
    expect(listed.flatMap(value => value.tokens).some(value => value.job === job.spec.id)).toBe(false);
  }
  expect((await api("/v2/work/tasks", undefined, access.token)).status).toBe(401);
});

test("synthetic runtime agent queries and comments with only its round credential; output is redacted", async () => {
  const { task, job } = await round();
  const bin = join(temp, "bin"); await mkdir(bin);
  await writeFile(join(bin, "pi"), `#!${process.execPath}\n` + await readFile(new URL("./fixtures/access-agent.ts", import.meta.url), "utf8"), { mode: 0o700 });
  daemon = Bun.spawn([process.execPath, new URL("../../runtime/src/main.ts", import.meta.url).pathname], { env: { HOME: temp, PATH: bin, LUMIO_HUB_URL: url(), LUMIO_TOKEN: runtime, LUMIO_RUNTIME_NAME: "server", LUMIO_RUNTIME_POLL_SECONDS: "0.03", LUMIO_RUNTIME_STATE_DIR: join(temp, "runtime"), SYNTHETIC_TASK: task.id }, stdout: "pipe", stderr: "pipe" });
  const deadline = Date.now() + 15000;
  while (!hub.store.executionStore.get(job.spec.id)?.result && Date.now() < deadline) await Bun.sleep(30);
  const result = hub.store.executionStore.get(job.spec.id)?.result;
  expect(result!.status).toBe("done");
  expect(result!.report).toContain("Synthetic access succeeded");
  expect(result!.report).toContain("[REDACTED]");
  expect(hub.modules.work.detail(task.id).comments.some(value => value.body === "Synthetic process comment")).toBe(true);
  expect(await readFile(result!.log!, "utf8")).toContain("[REDACTED]");
  const actor = hub.store.actors().find(value => value.name === "pi@server")!;
  expect(hub.store.agents().find(value => value.actor.id === actor.id)?.tokens).toEqual([]);
});


for (const to of ["human", "external"] as const) test(`real JobAccess can hand its running round to ${to} and still deliver its report`, async () => {
  const { task, job } = await round();
  const access = (await delivery()).access!.find(value => value.job === job.spec.id)!;
  await ack(job);
  await api("/v1/runtime/sync", { ...heartbeat, running: [job.spec.id] }, runtime, true);
  expect(hub.store.executionStore.get(job.spec.id)!.status).toBe("running");
  const current = hub.modules.work.task(task.id);
  const handed = await command("work.task.hand", { task: task.id, expected_revision: current.revision, to,
    ...(to === "external" ? { note: "Waiting for synthetic CI" } : {}) }, access.token);
  if (handed.kind !== "task") throw new Error("Expected task");
  expect(handed.task.turn).toMatchObject({ holder: to, reason: to === "human" ? "todo" : "waiting" });
  expect(hub.store.executionStore.cancelRequested(job.spec.id)).toBe(false);
  expect(hub.store.executionStore.get(job.spec.id)!.status).toBe("running");
  expect(hub.modules.work.detail(task.id).turns.at(-1)!.by).toBe(access.actor);
  const sync = RuntimeSync.parse(await (await api("/v1/runtime/sync", { ...heartbeat, running: [job.spec.id] }, runtime, true)).json());
  expect(sync.cancel).not.toContain(job.spec.id);
  // The executing agent can finish reporting through its own credential after changing turn.
  await command("work.task.comment", { task: task.id, body: "Synthetic post-handoff progress" }, access.token);
  expect((await api("/v1/runtime/results", { job: job.spec.id, lease: job.spec.lease, status: "done", finished: now.toISOString(), report: "Synthetic final handoff report" }, runtime)).status).toBe(200);
  const detail = WorkTaskDetail.parse(hub.modules.work.detail(task.id));
  expect(detail.task).toEqual(handed.task); expect(detail.turns).toHaveLength(3);
  expect(detail.executions[0]!.applied).toBe(true);
  expect(detail.comments.filter(value => value.body.includes("Synthetic final handoff report"))).toHaveLength(1);
  expect((await api("/v2/work/tasks", undefined, access.token)).status).toBe(401);
});

test("foreign agents and other JobAccess tokens for the same actor cannot take over an executing round", async () => {
  const first = await round(), access = (await delivery()).access!.find(value => value.job === first.job.spec.id)!;
  await ack(first.job);
  const second = await round(), otherAccess = hub.store.issueJobAccess(second.job.spec, now)!;
  const sameActorManual = hub.store.issueAgentToken("pi@server");
  expect(otherAccess.actor).toBe(access.actor); expect(sameActorManual.actor.id).toBe(access.actor);
  const reject = async () => {
    const before = hub.modules.work.detail(first.task.id);
    for (const token of [manual, sameActorManual.token, otherAccess.token]) {
      expect((await api("/v2/work/tasks", undefined, token)).status).toBe(200);
      const response = await api("/v2/work/commands", { request_id: `synthetic-other-hand-${++seq}`, operation: { op: "work.task.hand", args: {
        task: first.task.id, expected_revision: before.task.revision, to: "human" } } }, token);
      expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: { code: "CONFLICT" } });
      expect(hub.modules.work.detail(first.task.id)).toEqual(before);
      expect(hub.store.executionStore.cancelRequested(first.job.spec.id)).toBe(false);
    }
  };
  await reject();
  const current = hub.modules.work.task(first.task.id);
  await command("work.task.hand", { task: current.id, expected_revision: current.revision, to: "external", note: "Synthetic CI" }, access.token);
  // The round is still pending even though turn is already external.
  await reject();
});

for (const to of ["human", "external", "nobody"] as const) test(`a human hand to ${to} still requests cancellation and invalidates JobAccess`, async () => {
  const { task, job } = await round(), access = (await delivery()).access!.find(value => value.job === job.spec.id)!;
  await ack(job);
  const current = hub.modules.work.task(task.id);
  const result = await command("work.task.hand", { task: task.id, expected_revision: current.revision, to, ...(to === "external" ? { note: "Synthetic wait" } : {}) });
  expect(hub.store.executionStore.cancelRequested(job.spec.id)).toBe(true);
  expect((await delivery()).cancel).toContain(job.spec.id);
  expect((await api("/v2/work/tasks", undefined, access.token)).status).toBe(401);
  if (result.kind !== "task") throw new Error("Expected task");
  expect(hub.modules.work.detail(task.id).turns.at(-1)).toMatchObject({ by: hub.store.authenticate(`Bearer ${human}`)!.actor.id, to: result.task.turn });
});

test("project grants allow one level of Lumio helpers on a trusted device, including parallel siblings", async () => {
  const device = hub.store.runtimes(now)[0]!.actor;
  hub.store.agentConcurrency.update(hub.store.actors().find(actor => actor.role === "human")!.id,
    { target: { kind: "default", engine: "pi" }, group: null, max_concurrent: 3 });
  const limits = { targets: [{ runtime: device, target: "pi@server" }], max_jobs: 2, max_minutes: 12, gpu_ids: [0], max_gpu_minutes: 6 };
  const created = await command("work.project.create", { title: "Synthetic experiment", workdir: "/synthetic/experiment", max_concurrent: 3, helpers: limits });
  if (created.kind !== "project") throw new Error("Expected project");
  const project = created.project;
  async function child(title: string, token: string, parent?: string) {
    const result = await command("work.task.create", { project: project.id, title, parent, timeout_minutes: 6 }, token);
    if (result.kind !== "task") throw new Error("Expected task");
    return result.task;
  }
  const root = await child("Plan experiment", human);
  const parent = await command("work.task.dispatch", { task: root.id, to: "pi@server" });
  if (parent.kind !== "job") throw new Error("Expected root job");
  if (parent.job.spec.run.kind !== "agent") throw new Error("Expected agent round");
  const { prompt } = parent.job.spec.run;
  expect(prompt).toMatch(/After delegating, continue any work you can do independently\.|派出后，继续推进你能独立完成的工作。/);
  expect(prompt).toMatch(/(?:If you cannot make further progress until the helper results return|如果必须等帮手结果才能继续)[\s\S]*(?:The following task and discussion snapshot|以下是本轮固定的任务与讨论快照)/);
  const access = (await delivery()).access![0]!;
  await ack(parent.job);
  const raw = (op: string, args: object, token: string, id = crypto.randomUUID() as string) =>
    api("/v2/work/commands", { request_id: id, operation: { op, args } }, token);
  const dispatch = (task: string, token: string, id?: string) => raw("work.task.dispatch", { task, to: "pi@server" }, token, id);
  const unrelated = await child("Owner-created task", human, root.id);
  expect((await dispatch(unrelated.id, access.token)).status).toBe(202);
  expect((await raw("work.project.update", { project: project.id, expected_revision: project.revision, patch: { helpers: null } }, access.token)).status).toBe(403);
  const a = await child("Prepare a table", access.token, root.id), b = await child("Check device", access.token, root.id);
  const c = await child("Try another run", access.token, root.id);
  const request = crypto.randomUUID();
  const [left, right] = await Promise.all([dispatch(a.id, access.token, request), dispatch(b.id, access.token)]);
  expect([left.status, right.status]).toEqual([200, 200]);
  const first = WorkCommandResult.parse(await left.json()), second = WorkCommandResult.parse(await right.json());
  if (first.kind !== "job" || second.kind !== "job") throw new Error("Expected helper jobs");
  expect(first.job.spec).toMatchObject({ gpus: [], timeout_seconds: 360, runtime: device });
  expect(WorkCommandResult.parse(await (await dispatch(a.id, access.token, request)).json())).toEqual(first);
  expect((await dispatch(c.id, access.token)).status).toBe(202);
  expect(RuntimeSync.parse(await (await api("/v1/runtime/sync", heartbeat, runtime)).json()).jobs).toEqual([]);
  const helpers = await delivery();
  const helper = helpers.access!.find(item => item.job === first.job.spec.id)!;
  await ack(first.job);
  await command("work.task.comment", { task: root.id, body: "Coordinating agent independently prepared the analysis." }, access.token);
  expect(hub.modules.work.task(root.id).turn).toMatchObject({ reason: "working", job: parent.job.spec.id });
  const grandchild = await child("Record observations", helper.token, a.id);
  for (const task of [grandchild.id, root.id, a.id, c.id]) {
    const denied = await dispatch(task, helper.token);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { reason: "helper-cannot-delegate" } });
  }
  expect((await raw("work.task.plan.set", { task: grandchild.id, expected_revision: grandchild.revision, plan: null }, helper.token)).status).toBe(403);
  await command("work.task.comment", { task: a.id, body: "Synthetic sample table" }, helper.token);
  expect((await api("/v1/runtime/results", { job: first.job.spec.id, lease: first.job.spec.lease, status: "done", finished: now.toISOString(), report: "Synthetic result" }, runtime)).status).toBe(200);
  expect(hub.modules.work.detail(a.id).comments.some(value => value.body.includes("Synthetic result"))).toBe(true);
  expect(hub.modules.work.detail(root.id).comments.filter(value => value.body.includes(first.job.spec.id))).toHaveLength(1);
  expect(hub.modules.work.task(root.id).outcome).toBe("open");
  await command("work.project.update", { project: project.id, expected_revision: project.revision, patch: { helpers: null } });
  const after = await delivery();
  expect(after.jobs.some(job => job.id === second.job.spec.id)).toBe(false);
  expect(after.cancel).toContain(second.job.spec.id);
});

test("a manually authorized helper remains one level deep after human handoff to another round", async () => {
  const { job, task: root } = await round();
  if (job.spec.run.kind !== "agent") throw new Error("Expected agent round");
  expect(job.spec.run.prompt).not.toMatch(/preauthorized Lumio helpers|项目已授权的 Lumio 帮手/);
  const rootAccess = (await delivery()).access![0]!;
  await ack(job);
  const child = await command("work.task.create", { parent: root.id, title: "Synthetic follow-up" }, rootAccess.token);
  if (child.kind !== "task") throw new Error("Expected task");
  const delegate = (task: string, token: string) => api("/v2/work/commands", { request_id: crypto.randomUUID(),
    operation: { op: "work.task.dispatch", args: { task, to: "pi@server" } } }, token);
  const asked = await delegate(child.task.id, rootAccess.token);
  expect(asked.status).toBe(202);
  const proposal = WorkCommandResult.parse(await asked.json());
  if (proposal.kind !== "proposal") throw new Error("Expected one-off proposal");
  expect((await api("/v2/approval/proposals/" + proposal.proposal + "/accept", {})).status).toBe(200);
  // The coordinator returns its current round. One Pi slot is sufficient to run the helper.
  expect((await api("/v1/runtime/results", { job: job.spec.id, lease: job.spec.lease, status: "done", finished: now.toISOString(), report: "Awaiting observations" }, runtime)).status).toBe(200);
  const sync = await delivery();
  expect(sync.jobs).toHaveLength(1);
  const helper = sync.jobs[0]!, token = sync.access![0]!.token;
  expect((await api("/v1/runtime/ack", { accepted: [helper.id] }, runtime)).status).toBe(200);
  expect((await delegate(root.id, token)).status).toBe(403);
  const result = { job: helper.id, lease: helper.lease, status: "done", finished: now.toISOString(), report: "Synthetic observations" };
  for (let replay = 0; replay < 2; replay++) expect((await api("/v1/runtime/results", result, runtime)).status).toBe(200);
  expect(hub.modules.work.detail(root.id).comments.filter(comment => comment.body.includes(helper.id))).toHaveLength(1);
  const resumed = (await delivery()).jobs[0]!;
  expect(resumed.source).toMatchObject({ task: root.id, previous: job.spec.id });
  const resume = Job.parse(hub.store.executionStore.get(resumed.id));
  await ack(resume);
  expect((await api("/v1/runtime/results", { job: resumed.id, lease: resumed.lease, status: "done", finished: now.toISOString(), report: "Reviewed observations" }, runtime)).status).toBe(200);
  const followup = await command("work.task.dispatch", { task: child.task.id, to: "pi@server" });
  if (followup.kind !== "job") throw new Error("Expected another human-authorized round");
  const next = (await delivery()).access![0]!;
  await ack(followup.job);
  expect((await delegate(root.id, next.token)).status).toBe(403);
});

test("a project without a repository or fixed directory can dispatch preauthorized GPU status checks", async () => {
  const gpu = hub.store.createActor("gpu", "runtime").id;
  const gpuToken = hub.store.createToken("synthetic-gpu", "gpu");
  hub.store.registerRuntime(gpu, { protocol_version: 2, name: "gpu",
    engines: [{ name: "pi", version: "test", sandbox: "none" }], tags: [], max_concurrent: 1 }, now);
  const owner = hub.store.actors().find(actor => actor.role === "human")!.id;
  hub.store.agentConcurrency.update(owner, { target: { kind: "default", engine: "pi" }, group: null, max_concurrent: 2 });
  const configured = await command("work.project.create", { title: "GPU status", max_concurrent: 2, helpers: {
    targets: [{ runtime: gpu, target: "pi@gpu" }], max_jobs: 1, max_minutes: 5, gpu_ids: [], max_gpu_minutes: 0,
  } });
  if (configured.kind !== "project") throw new Error("Expected project");
  expect(configured.project.workdir).toBeUndefined();
  expect(configured.project.repo).toBeUndefined();
  const project = configured.project.id;
  const root = await command("work.task.create", { title: "Summarize runtime status", project });
  if (root.kind !== "task") throw new Error("Expected root task");
  const started = await command("work.task.dispatch", { task: root.task.id, to: "pi@server" });
  if (started.kind !== "job") throw new Error("Expected root job");
  const { token } = (await delivery()).access![0]!;
  await ack(started.job);
  const child = await command("work.task.create", { title: "Report the GPU process status", project, parent: root.task.id }, token);
  if (child.kind !== "task") throw new Error("Expected helper task");
  const delegated = await command("work.task.dispatch", { task: child.task.id, to: "pi@gpu" }, token);
  if (delegated.kind !== "job") throw new Error("Expected preauthorized job");
  const sync = RuntimeSync.parse(await (await api("/v1/runtime/sync", heartbeat, gpuToken, true)).json());
  expect(sync.jobs).toEqual([delegated.job.spec]);
  expect(sync.jobs[0]).toMatchObject({ runtime: gpu, workdir: "~", gpus: [], timeout_seconds: 300 });
  expect(sync.jobs[0]?.worktree).toBeUndefined();
});

test("a single-slot coordinator yields, waits for every helper across restart, requests a correction, and is the only task requiring human review", async () => {
  const gpu = hub.store.createActor("gpu", "runtime").id;
  const gpuToken = hub.store.createToken("synthetic-gpu", "gpu");
  hub.store.registerRuntime(gpu, { protocol_version: 2, name: "gpu", engines: [{ name: "pi", version: "test", sandbox: "none" }],
    tags: [], max_concurrent: 1 }, now);
  const projectResult = await command("work.project.create", { title: "Inspect machines", helpers: {
    targets: [{ runtime: gpu, target: "pi@gpu" }], max_jobs: 3, max_minutes: 10, gpu_ids: [], max_gpu_minutes: 0,
  } });
  if (projectResult.kind !== "project") throw new Error("Expected project");
  const project = projectResult.project.id;
  const create = async (title: string, token = human, parent?: string) => {
    const value = await command("work.task.create", { title, project, parent, timeout_minutes: 3 }, token);
    if (value.kind !== "task") throw new Error("Expected task");
    return value.task.id;
  };
  const dispatch = async (task: string, to: string, token = human, comment?: string) => {
    const value = await command("work.task.dispatch", { task, to, comment }, token);
    if (value.kind !== "job") throw new Error("Expected job");
    return value.job.spec;
  };
  const complete = async (spec: Job["spec"], token: string, outcome: object = { status: "done", report: "Synthetic result" }) =>
    expect((await api("/v1/runtime/results", { job: spec.id, lease: spec.lease, finished: now.toISOString(), ...outcome }, token)).status).toBe(200);
  const attention = async () => WorkAttention.array().parse(await (await api("/v2/work/attention")).json());
  const gpuSync = async () => RuntimeSync.parse(await (await api("/v1/runtime/sync", heartbeat, gpuToken, true)).json());
  const gpuAck = async (spec: Job["spec"]) => expect((await api("/v1/runtime/ack", { accepted: [spec.id] }, gpuToken)).status).toBe(200);
  const root = await create("Coordinate two inspections");
  const initial = await dispatch(root, "pi@server");
  const rootAccess = (await delivery()).access![0]!;
  await ack(Job.parse(hub.store.executionStore.get(initial.id)));
  const a = await create("Inspect queue", rootAccess.token, root), b = await create("Inspect logs", rootAccess.token, root);
  const first = await dispatch(a, "pi@gpu", rootAccess.token), second = await dispatch(b, "pi@gpu", rootAccess.token);
  expect((await gpuSync()).jobs).toHaveLength(0);
  await complete(initial, runtime, { status: "done", report: "Inspections dispatched", session_id: "fixture-coordinator" });
  expect(hub.modules.work.task(root).turn).toMatchObject({ holder: "external", reason: "waiting", job: initial.id });
  expect(await attention()).toEqual([]);
  await hub.stop();
  hub = await startHub({ ...readConfig({ HOME: temp, LUMIO_STATE_DIR: join(temp, "state"), LUMIO_VAULT: join(temp, "vault") }), localRuntime: "server", port: 0 },
    { now: () => now, log: line => logs.push(line) });
  expect((await gpuSync()).jobs.map(job => job.id)).toEqual([first.id]);
  await gpuAck(first);
  await complete(first, gpuToken);
  expect((await delivery()).jobs).toEqual([]);
  expect(hub.modules.work.task(a).turn).toMatchObject({ holder: "external", reason: "waiting" });
  expect(await attention()).toEqual([]);
  expect((await gpuSync()).jobs.map(job => job.id)).toEqual([second.id]);
  await gpuAck(second);
  const question = { status: "waiting_for_human", question: "Which log should I read?" };
  await complete(second, gpuToken, question);
  await complete(second, gpuToken, question);
  const review = await delivery();
  expect(review.jobs).toHaveLength(1);
  const coordinator = review.jobs[0]!;
  expect(coordinator.source).toMatchObject({ task: root, previous: initial.id });
  expect(coordinator.run).toMatchObject({ kind: "agent", session: { id: "fixture-coordinator", resume: true } });
  if (coordinator.run.kind !== "agent") throw new Error("Expected agent round");
  expect(coordinator.run.prompt).toContain(first.id);
  expect(coordinator.run.prompt).toContain(second.id);
  expect(hub.modules.work.task(b).turn).toMatchObject({ holder: "external", reason: "waiting" });
  expect(await attention()).toEqual([]);
  await ack(Job.parse(hub.store.executionStore.get(coordinator.id)));
  const coordinatorToken = review.access![0]!.token;
  const finish = (taskId: string, token: string, request_id: string, outcome = "done") => api("/v2/work/commands", {
    request_id, operation: { op: "work.task.finish", args: { task: taskId,
      expected_revision: hub.modules.work.task(taskId).revision, outcome } },
  }, token);
  const denied = await Promise.all([finish(root, coordinatorToken, "no-self-review-fixture"), finish(a, manual, "no-foreign-review"),
    finish(b, coordinatorToken, "no-accept-for-question"), finish(a, coordinatorToken, "no-cancel-rights", "cancelled")]);
  expect(denied.map(response => response.status)).toEqual([403, 403, 403, 403]);
  const acceptance = { request_id: "accept-first-helper-once", operation: { op: "work.task.finish",
    args: { task: a, expected_revision: hub.modules.work.task(a).revision, outcome: "done" } } };
  for (let i = 0; i < 2; i++) {
    const response = await api("/v2/work/commands", acceptance, coordinatorToken);
    expect(response.status).toBe(200);
    expect(WorkCommandResult.parse(await response.json())).toMatchObject({ kind: "task", task: { id: a, outcome: "done" } });
  }
  expect(hub.modules.work.detail(a).turns.filter(turn => turn.outcome === "done")).toHaveLength(1);
  expect((await finish(root, coordinatorToken, acceptance.request_id)).status).toBe(403);
  const retry = await dispatch(b, "pi@gpu", review.access![0]!.token, "Please use the newest log.");
  expect(retry.source).toMatchObject({ task: b, previous: second.id });
  await complete(coordinator, runtime);
  expect((await gpuSync()).jobs.map(job => job.id)).toEqual([retry.id]);
  await gpuAck(retry);
  await complete(retry, gpuToken);
  const final = (await delivery()).jobs[0]!;
  expect(final.source).toMatchObject({ task: root, previous: coordinator.id });
  expect(await attention()).toEqual([]);
  const finalAccess = (await delivery()).access![0]!;
  await ack(Job.parse(hub.store.executionStore.get(final.id)));
  expect((await finish(b, finalAccess.token, "accept-corrected-result")).status).toBe(200);
  await complete(final, runtime, { status: "done", report: "Reviewed both device reports" });
  expect((await attention()).map(value => value.task)).toEqual([root]);
  expect(hub.modules.work.detail(root).executions).toHaveLength(3);
  expect(hub.modules.work.detail(b).executions).toHaveLength(2);
});

test("the coordinator can finish failed same-device work and preserve its execution history", async () => {
  const gpu = hub.store.createActor("gpu", "runtime").id;
  const gpuToken = hub.store.createToken("synthetic-gpu-takeover", "gpu");
  const server = hub.store.runtimes(now).find(device => device.registration.name === "server")!.actor;
  hub.store.registerRuntime(gpu, { protocol_version: 2, name: "gpu", engines: [{ name: "pi", version: "test", sandbox: "none" }],
    tags: [], max_concurrent: 1 }, now);
  const projectResult = await command("work.project.create", { title: "Inspect devices", helpers: {
    targets: [{ runtime: server, target: "pi@server" }, { runtime: gpu, target: "pi@gpu" }],
    max_jobs: 3, max_minutes: 10, gpu_ids: [], max_gpu_minutes: 0,
  } });
  if (projectResult.kind !== "project") throw new Error("Expected project");
  const project = projectResult.project.id;
  const create = async (title: string, token = human, parent?: string) => {
    const result = await command("work.task.create", { title, project, parent, timeout_minutes: 3 }, token);
    if (result.kind !== "task") throw new Error("Expected task");
    return result.task.id;
  };
  const dispatch = async (task: string, to: string, token = human) => {
    const result = await command("work.task.dispatch", { task, to }, token);
    if (result.kind !== "job") throw new Error("Expected job");
    return result.job;
  };
  const complete = async (spec: Job["spec"], result: object, token = runtime) =>
    expect((await api("/v1/runtime/results", { job: spec.id, lease: spec.lease, finished: now.toISOString(), ...result }, token)).status).toBe(200);
  const root = await create("Coordinate inspections");
  const initial = await dispatch(root, "pi@server");
  const initialToken = (await delivery()).access![0]!.token;
  await ack(initial);
  const local = await create("Local failure", initialToken, root);
  const legacy = await create("Legacy empty report", initialToken, root);
  const remote = await create("Remote failure", initialToken, root);
  const localJob = await dispatch(local, "pi@server", initialToken);
  const legacyJob = await dispatch(legacy, "pi@server", initialToken);
  const remoteJob = await dispatch(remote, "pi@gpu", initialToken);
  await complete(initial.spec, { status: "done", report: "Dispatched" });
  const failure = { status: "failed", report: "", error: "Pi could not connect to its model", exit_code: 0 };
  for (const [job, result] of [[localJob, failure], [legacyJob, { status: "done", report: " ", exit_code: 0 }]] as const) {
    expect((await delivery()).jobs.map(value => value.id)).toEqual([job.spec.id]);
    await ack(job);
    await complete(job.spec, result);
  }
  const gpuSync = RuntimeSync.parse(await (await api("/v1/runtime/sync", heartbeat, gpuToken, true)).json());
  expect(gpuSync.jobs.map(value => value.id)).toEqual([remoteJob.spec.id]);
  expect((await api("/v1/runtime/ack", { accepted: [remoteJob.spec.id] }, gpuToken)).status).toBe(200);
  await complete(remoteJob.spec, failure, gpuToken);
  const resumed = await delivery();
  const round = resumed.jobs[0]!;
  if (round.run.kind !== "agent") throw new Error("Expected agent round");
  expect(round.run.prompt).toContain(`lumio task finish ${local}`);
  expect(round.run.prompt).toContain(`lumio task finish ${legacy}`);
  expect(round.run.prompt).not.toContain(`lumio task finish ${remote}`);
  await ack(Job.parse(hub.store.executionStore.get(round.id)));
  const token = resumed.access![0]!.token;
  const finish = (task: string) => ({ request_id: `finish-takeover-${task}`, operation: { op: "work.task.finish",
    args: { task, expected_revision: hub.modules.work.task(task).revision, outcome: "done" } } });
  expect((await api("/v2/work/commands", finish(root), token)).status).toBe(403);
  expect((await api("/v2/work/commands", finish(remote), token)).status).toBe(403);
  expect((await api("/v2/work/commands", finish(local), manual)).status).toBe(403);
  for (const task of [local, legacy]) {
    await command("work.task.comment", { task, body: "Verified locally using existing permissions." }, token);
    const request = finish(task);
    for (let i = 0; i < 2; i++) {
      const response = await api("/v2/work/commands", request, token);
      expect(response.status).toBe(200);
      expect(WorkCommandResult.parse(await response.json())).toMatchObject({ kind: "task", task: { id: task, outcome: "done" } });
    }
    const detail = hub.modules.work.detail(task);
    expect(detail.comments.filter(comment => comment.body.includes(`lumio:${round.id}`))).toHaveLength(1);
    expect(detail.executions).toHaveLength(1);
  }
  expect(hub.store.executionStore.get(localJob.spec.id)?.result).toMatchObject(failure);
  await complete(round, { status: "done", report: "Local results verified; remote inspection remains blocked." });
  const attention = WorkAttention.array().parse(await (await api("/v2/work/attention")).json());
  expect(attention.map(value => value.task)).toEqual([root]);
});

test("a late helper result after the owner cancels the coordinating task remains in history", async () => {
  const { task: root, job: parent } = await round();
  const { token } = (await delivery()).access![0]!;
  await ack(parent);
  const child = await command("work.task.create", { parent: root.id, title: "Synthetic helper" }, token);
  if (child.kind !== "task") throw new Error("Expected task");
  const proposal = WorkCommandResult.parse(await (await api("/v2/work/commands", { request_id: crypto.randomUUID(),
    operation: { op: "work.task.dispatch", args: { task: child.task.id, to: "pi@server" } } }, token)).json());
  if (proposal.kind !== "proposal") throw new Error("Expected proposal");
  expect((await api("/v2/approval/proposals/" + proposal.proposal + "/accept", {})).status).toBe(200);
  const finishRound = async (spec: Job["spec"]) => expect((await api("/v1/runtime/results", {
    job: spec.id, lease: spec.lease, finished: now.toISOString(), status: "done", report: "Synthetic report",
  }, runtime)).status).toBe(200);
  await finishRound(parent.spec);
  const helper = (await delivery()).jobs[0]!;
  await ack(Job.parse(hub.store.executionStore.get(helper.id)));
  await command("work.task.finish", { task: root.id, expected_revision: hub.modules.work.task(root.id).revision, outcome: "cancelled" });
  await finishRound(helper);
  expect(hub.modules.work.task(root.id).outcome).toBe("cancelled");
  expect(hub.modules.work.detail(root.id).executions).toHaveLength(1);
  expect(hub.modules.work.detail(child.task.id).executions[0]?.applied).toBe(true);
  expect((await delivery()).jobs).toEqual([]);
  expect(WorkAttention.array().parse(await (await api("/v2/work/attention")).json())).toEqual([]);
});
