import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AGENT_ADMISSION_FEATURE, MANAGED_GIT_FEATURE, PROJECT_OPERATIONS_FEATURE, PROJECT_WORKTREE_FEATURE, ProjectOperationReceipt,
  ProjectDeploymentView, ProjectOperationSettings, Proposal, RuntimeRegistered, RuntimeSync, WorkCommandResult,
  type WorkCommandRequest, type ProjectOperationPolicyUpdate, type ProjectOperationRequest } from "@lumio/schema";
import { readConfig } from "../src/config.ts";
import { startHub } from "../src/server.ts";
import { HubStore } from "../src/store.ts";

test("project operations freeze approval and delivery, require a checked PR and resume the same task", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lumio-operation-hub-"));
  const store = await HubStore.open(temp);
  const roles = { owner: "human", manual: "agent", dev: "runtime", check: "runtime", deploy: "runtime", other: "runtime" } as const;
  const tokens: Record<string, string> = {};
  for (const [name, role] of Object.entries(roles)) {
    store.createActor(name, role);
    tokens[name] = store.createToken(name, name);
  }
  store.close();
  const config = { ...readConfig({ HOME: temp, LUMIO_STATE_DIR: temp }), port: 0 };
  let hub = await startHub(config, { log() {} });
  const client = (token = tokens.owner!) => {
    const request = async <T>(path: string, schema: { parse(value: unknown): T }, data?: unknown, method = data === undefined ? "GET" : "POST"): Promise<T> => {
      const response = await fetch(new URL(path, hub.server.url), {
        method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
      const payload = await response.json() as { error?: { message?: string; code?: string } };
      if (!response.ok) throw Object.assign(new Error(payload.error?.message ?? "Fixture request failed"), { code: payload.error?.code });
      return schema.parse(payload);
    };
    return {
      workCommand: (input: WorkCommandRequest) => request("/v2/work/commands", WorkCommandResult, input),
      requestProjectOperation: (input: ProjectOperationRequest) => request("/v2/work/project-operations", ProjectOperationReceipt, input),
      projectOperationReceipt: (id: string) => request(`/v2/work/project-operations/${id}`, ProjectOperationReceipt),
      updateProjectOperationSettings: (id: string, input: ProjectOperationPolicyUpdate) =>
        request(`/v2/work/projects/${id}/operations`, ProjectOperationSettings, input, "PUT"),
      projectDeployment: (id: string) => request(`/v2/work/project-deployments/${id}`, ProjectDeploymentView),
      proposals: () => request("/v2/approval/proposals", Proposal.array()),
      acceptProposal: (id: string) => request(`/v2/approval/proposals/${id}/accept`, Proposal, {}),
    };
  };
  const json = async (path: string, token: string, body: unknown, features?: string) => {
    const response = await fetch(new URL(path, hub.server.url), {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(features ? { "X-Lumio-Features": features } : {}) },
      body: JSON.stringify(body),
    });
    return { ok: response.ok, body: await response.json(), status: response.status };
  };
  const repository = "https://example.invalid/lumio.git";
  const features = ["job-access", PROJECT_WORKTREE_FEATURE, AGENT_ADMISSION_FEATURE, PROJECT_OPERATIONS_FEATURE, MANAGED_GIT_FEATURE].join(", ");
  const entry = (kind: "commit" | "check" | "deploy" | "publish") => ({ kind, repository, entry: kind, entry_version: "fixture",
    ready: true, ...(kind === "deploy" ? { target: "mio" } : {}), ...(kind === "publish" ? { main: "main" } : {}) });
  const register = async (name: string, operations: Array<ReturnType<typeof entry>> = []) => {
    const result = await json("/v1/runtime/register", tokens[name]!, { protocol_version: 2, name,
      engines: name === "dev" ? [{ name: "codex", version: "0.166.0", sandbox: "os" }] : [], tags: [], max_concurrent: 2,
      ...(operations.length ? { features: [PROJECT_OPERATIONS_FEATURE], project_operations: operations } : {}) }, features);
    return RuntimeRegistered.parse(result.body).actor;
  };
  const sync = async (name: string, capabilities = features) => RuntimeSync.parse((await json("/v1/runtime/sync", tokens[name]!,
    { running: [], queued: [], outbox: 0 }, capabilities)).body);
  const ack = (name: string, id: string) => json("/v1/runtime/ack", tokens[name]!, { accepted: [id] });
  const begin = (name: string, id: string, lease: string) => json("/v2/runtime/project-operations/start", tokens[name]!, { job: id, lease });
  const putWork = async (request_id: string, operation: Parameters<ReturnType<typeof client>["workCommand"]>[0]["operation"]) =>
    WorkCommandResult.parse(await client().workCommand({ request_id, operation }));
  const sha = "a".repeat(40);
  try {
    const developer = await register("dev", [entry("commit")]);
    const checker = await register("check", [entry("check")]);
    const deployer = await register("deploy", [entry("deploy")]);
    await register("other");
    const result = await putWork("fixture-project-ops-create", { op: "work.project.create", args: {
      title: "Fixture operations", auto_worktree: true, workdir: temp,
    } });
    if (result.kind !== "project") throw Error("Expected project");
    const id = result.project.id;
    const policy = { repository, allow_task_commit: true, check: { runtime: checker, entry: "check", entry_version: "fixture" },
      deploy: [{ runtime: deployer, entry: "deploy", entry_version: "fixture", target: "mio" }] };
    await expect(client(tokens.manual).updateProjectOperationSettings(id, { expected_revision: 0, policy })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await client().updateProjectOperationSettings(id, { expected_revision: 0, policy })).policy?.revision).toBe(1);
    await expect(client().updateProjectOperationSettings(id, { expected_revision: 0, policy })).rejects.toMatchObject({ code: "CONFLICT" });
    const task = await putWork("fixture-project-ops-task", { op: "work.task.create", args: { title: "Synthetic task", project: id } });
    if (task.kind !== "task") throw Error("Expected task");
    const delegated = await putWork("fixture-project-ops-job", { op: "work.task.dispatch", args: { task: task.task.id, to: "codex@dev" } });
    if (delegated.kind !== "job") throw Error("Expected job");
    const original = await sync("dev");
    const agent = client(original.access?.[0]?.token);
    expect(original.jobs[0]?.runtime).toBe(developer);
    expect((await ack("dev", delegated.job.spec.id)).ok).toBe(true);

    const check = { request_id: "fixture-request-check", operation: { kind: "check", commit: sha } } as const;
    const deploy = { request_id: "fixture-request-deploy", operation: { kind: "deploy", commit: sha, target: "mio" } } as const;
    await expect(client(tokens.manual).requestProjectOperation(check)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await agent.requestProjectOperation(check)).status).toBe("queued");
    expect((await agent.requestProjectOperation(check)).status).toBe("queued");
    await expect(agent.requestProjectOperation({ ...check, operation: { ...check.operation, commit: "b".repeat(40) } })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await sync("check", AGENT_ADMISSION_FEATURE)).jobs).toEqual([]);
    const checkJob = (await sync("check")).jobs[0]!;
    expect(checkJob.run.kind).toBe("project-operation");
    expect((await ack("check", checkJob.id)).ok).toBe(true);
    expect((await begin("other", checkJob.id, checkJob.lease)).status).toBe(403);
    expect((await begin("check", checkJob.id, checkJob.lease)).ok).toBe(true);
    const checkResult = { job: checkJob.id, lease: checkJob.lease, status: "done", finished: new Date().toISOString(),
      project_operation: { kind: "check", commit: sha, outcome: "passed" } };
    expect((await json("/v1/runtime/results", tokens.check!, checkResult)).ok).toBe(true);
    expect(await agent.projectOperationReceipt(check.request_id)).toMatchObject({ status: "succeeded", result: { outcome: "passed" } });

    const first = ProjectOperationReceipt.parse(await agent.requestProjectOperation(deploy));
    if (first.status !== "waiting_approval") throw Error("Expected approval");
    expect(await agent.requestProjectOperation(deploy)).toEqual(first);
    expect((await sync("deploy")).jobs).toEqual([]);
    expect((await client().proposals()).find(value => value.id === first.proposal)?.operation).toMatchObject({
      op: "project.deploy", args: { commit: sha, check: "passed", target: "mio" },
    });
    await expect(agent.acceptProposal(first.proposal)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await client().projectDeployment(first.proposal)).toMatchObject({ ready: true, receipt: first });
    await client().updateProjectOperationSettings(id, { expected_revision: 1, policy });
    expect((await client().projectDeployment(first.proposal)).ready).toBe(false);
    await expect(client().acceptProposal(first.proposal)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await sync("deploy")).jobs).toEqual([]);

    const second = await agent.requestProjectOperation({ ...deploy, request_id: "fixture-deploy-fresh" });
    if (second.status !== "waiting_approval") throw Error("Expected approval");
    await client().acceptProposal(second.proposal);
    expect((await client().projectDeployment(second.proposal)).receipt.status).toBe("queued");
    const release = (await sync("deploy")).jobs[0]!;
    expect((await ack("deploy", release.id)).ok).toBe(true);
    await hub.stop();
    hub = await startHub(config, { log() {} });
    expect((await begin("deploy", release.id, release.lease)).ok).toBe(true);
    const submission = { job: release.id, lease: release.lease, status: "done", finished: new Date().toISOString(),
      project_operation: { kind: "deploy", commit: sha, target: "mio", running_version: "0.0.0-dev.mio.aaaaaaa" } };
    expect((await json("/v1/runtime/results", tokens.deploy!, { ...submission, project_operation: { ...submission.project_operation, commit: "b".repeat(40) } })).status).toBe(409);
    expect((await json("/v1/runtime/results", tokens.deploy!, submission)).ok).toBe(true);
    expect((await json("/v1/runtime/results", tokens.deploy!, submission)).ok).toBe(true);
    expect((await client().projectDeployment(second.proposal)).receipt).toMatchObject({ status: "succeeded", result: submission.project_operation });
    expect((await sync("deploy")).jobs).toEqual([]);

    const deliveryRunner = await register("other", [entry("publish")]);
    const managed = await putWork("fixture-managed-project", { op: "work.project.create",
      args: { title: "Managed Git", auto_worktree: true, workdir: temp } });
    if (managed.kind !== "project") throw Error("Expected managed project");
    const managedPolicy = { ...policy, delivery: { runtime: deliveryRunner, entry: "publish", entry_version: "fixture", main: "main", auto_merge: true } };
    expect((await client().updateProjectOperationSettings(managed.project.id, { expected_revision: 0, policy: managedPolicy })).policy?.delivery)
      .toEqual(managedPolicy.delivery);
    const followup = await putWork("fixture-managed-task", { op: "work.task.create", args: { title: "Managed task", project: managed.project.id } });
    if (followup.kind !== "task") throw Error("Expected managed task");
    const dispatch = (request_id: string) => putWork(request_id, { op: "work.task.dispatch", args: { task: followup.task.id, to: "codex@dev" } });
    const initial = await dispatch("fixture-managed-round-first");
    if (initial.kind !== "job") throw Error("Expected managed round");
    expect(initial.job.spec.worktree?.managed_git).toBe(true);
    const legacy = await sync("dev", features.replace(", " + MANAGED_GIT_FEATURE, ""));
    expect(legacy.jobs.some(value => value.id === initial.job.spec.id)).toBe(false);
    const deliveryAccess = (await sync("dev")).access?.find(value => value.job === initial.job.spec.id);
    const active = client(deliveryAccess!.token);
    expect((await ack("dev", initial.job.spec.id)).ok).toBe(true);
    const publish = { request_id: "fixture-publish-managed", operation: { kind: "publish", commit: sha, title: "Fixture PR" } } as const;
    expect((await active.requestProjectOperation(publish)).status).toBe("queued");
    const publishedJob = (await sync("other")).jobs[0]!;
    expect((await ack("other", publishedJob.id)).ok).toBe(true);
    expect((await begin("other", publishedJob.id, publishedJob.lease)).ok).toBe(true);
    const branch = "lumio/pr/" + followup.task.id + "/" + sha;
    const head = "c".repeat(40), main = "d".repeat(40);
    const deliveryResult = (job: typeof publishedJob, project_operation: object) => ({
      job: job.id, lease: job.lease, status: "done", finished: new Date().toISOString(), project_operation,
    });
    const published = { kind: "publish", delivery: publishedJob.id, commit: sha, head, base: "b".repeat(40), branch, pull: 1, url: "https://github.com/fixture/repo/pull/1" };
    expect((await json("/v1/runtime/results", tokens.other!, deliveryResult(publishedJob, { ...published, delivery: release.id }))).status).toBe(409);
    expect((await json("/v1/runtime/results", tokens.other!, deliveryResult(publishedJob, published))).ok).toBe(true);
    const merge = { request_id: "fixture-merge-managed", operation: { kind: "merge", commit: head, delivery: publishedJob.id } } as const;
    await expect(active.requestProjectOperation(merge)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await active.requestProjectOperation({ ...check, request_id: "fixture-check-delivery", operation: { kind: "check", commit: head } })).status).toBe("queued");
    const deliveredCheck = (await sync("check")).jobs[0]!;
    expect(deliveredCheck.run).toMatchObject({ check_delivery: branch });
    expect((await ack("check", deliveredCheck.id)).ok).toBe(true);
    expect((await begin("check", deliveredCheck.id, deliveredCheck.lease)).ok).toBe(true);
    expect((await json("/v1/runtime/results", tokens.check!, deliveryResult(deliveredCheck, { kind: "check", commit: head, outcome: "passed" }))).ok).toBe(true);
    expect((await active.requestProjectOperation(merge)).status).toBe("queued");
    const mergeJob = (await sync("other")).jobs[0]!;
    expect((await ack("other", mergeJob.id)).ok).toBe(true);
    expect((await begin("other", mergeJob.id, mergeJob.lease)).ok).toBe(true);
    expect((await json("/v1/runtime/results", tokens.other!, deliveryResult(mergeJob, { kind: "merge", commit: head, delivery: publishedJob.id, main }))).ok).toBe(true);

    expect((await json("/v1/runtime/results", tokens.dev!, { job: initial.job.spec.id, lease: initial.job.spec.lease,
      status: "done", finished: new Date().toISOString(), workspace: {
        path: join(temp, "task"), branch: "lumio/" + followup.task.id, base_commit: sha,
      } })).ok).toBe(true);
    const continued = await dispatch("fixture-managed-round-second");
    if (continued.kind !== "job") throw Error("Expected continuation before acceptance");
    expect(continued.job.spec.worktree).toMatchObject({ task: followup.task.id, managed_git: true, reuse: true });
    await expect(putWork("fixture-managed-wide-grant", { op: "work.task.grant", args: {
      task: followup.task.id, expected_revision: followup.task.revision, permissions: { access: "full" }, scope: "next_round",
    } })).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally { await hub.stop(); await rm(temp, { recursive: true, force: true }); }
}, 15000);
