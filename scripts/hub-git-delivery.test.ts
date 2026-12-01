import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_ADMISSION_FEATURE, HUB_GIT_DELIVERY_FEATURE, MANAGED_GIT_FEATURE, PROJECT_DELIVERY_SETUP_FEATURE,
  PROJECT_OPERATIONS_FEATURE, PROJECT_WORKTREE_FEATURE, ProjectDeliveryDeviceProbe, ProjectDeliverySetupView,
  ProjectOperationReceipt, RuntimeRegistered, RuntimeSync, WorkCommandResult, type ProjectOperationRequest, type WorkCommandRequest } from "../packages/schema/src/index.ts";
import { startHub } from "../apps/hub/src/server.ts";
import { readConfig } from "../apps/hub/src/config.ts";
import { RuntimeProjectOperations } from "../apps/runtime/src/project-operations.ts";

test("one paired device prepares, supplies a commit, checks and merges through Hub without receiving GitHub credentials", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lumio-one-device-"));
  const checkout = join(root, "work"), remote = join(root, "remote.git");
  await mkdir(checkout);
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (cwd: string, ...args: string[]) => {
    const res = Bun.spawnSync(["git", "-C", cwd, ...args], { env });
    if (!res.success) throw Error(res.stderr.toString());
    return res.stdout.toString().trim();
  };
  const repository = "https://github.com/fixture/sample.git";
  git(checkout, "init", "-b", "main");
  await writeFile(join(checkout, "package.json"), '{"name":"fixture","scripts":{"check":"bun -e \'process.exit(0)\'"}}');
  git(checkout, "add", ".");
  git(checkout, "commit", "-m", "Initial");
  git(root, "clone", "--bare", checkout, remote);
  git(checkout, "remote", "add", "origin", repository);
  git(checkout, "update-ref", "refs/remotes/origin/main", git(checkout, "rev-parse", "HEAD"));
  const appToken = "fixture-github-installation-token";
  let pull: { number: number; head: string; branch: string; base: string; state: string; merged?: boolean; merge_commit_sha?: string } | null = null;
  const hub = await startHub({ ...readConfig({ HOME: root, LUMIO_STATE_DIR: join(root, "hub") }), port: 0 }, {
    log() {}, githubProjectApp: { installationUrl: "https://github.com/apps/fixture/installations/new",
      authorizationUrl: state => "https://github.com/login/oauth/authorize?state=" + state,
      connect: async () => ({ application: "fixture", installation: 1, repository_id: 2, repo: "fixture/sample", main: "main" }),
      credential: async () => ({ token: appToken, expires_at: new Date(Date.now() + 3_600_000).toISOString() }) },
    githubDeliveryProvider: (_repo, token) => {
      expect(token).toBe(appToken);
      return { remote, find: async () => pull, pull: async () => { if (!pull) throw Error("missing PR"); return pull; },
        create: async (branch, base) => (pull = { number: 1, head: git(remote, "rev-parse", "refs/heads/" + branch), branch, base, state: "open" }),
        merge: async (_id, head) => { if (!pull) throw Error("missing PR"); git(remote, "update-ref", "refs/heads/main", head);
          Object.assign(pull, { state: "closed", merged: true, merge_commit_sha: head }); } };
    },
  });
  try {
    const token = (name: string, role: "runtime" | "human") => {
      hub.store.createActor(name, role); return hub.store.createToken(name, name);
    };
    const owner = token("owner", "human"), device = token("mac", "runtime");
    const features = ["job-access", AGENT_ADMISSION_FEATURE, HUB_GIT_DELIVERY_FEATURE, MANAGED_GIT_FEATURE, PROJECT_OPERATIONS_FEATURE,
      PROJECT_DELIVERY_SETUP_FEATURE, PROJECT_WORKTREE_FEATURE].join(", ");
    const http = (path: string, bearer: string, body: unknown) => fetch(new URL(path, hub.server.url), {
      method: "POST", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json", "X-Lumio-Features": features }, body: JSON.stringify(body) });
    const data = async (r: Promise<Response>) => { const response = await r; const value = await response.json();
      if (!response.ok) throw Error(response.status + " " + JSON.stringify(value)); return value; };
    const devicePost = async (path: string, body: unknown) => {
      const response = await http(path, device, body);
      expect(await response.clone().text()).not.toContain(appToken);
      return response;
    };
    const worker = RuntimeProjectOperations.open(undefined, env, join(root, "device"), devicePost)!;
    const register = async () => RuntimeRegistered.parse(await data(devicePost("/v1/runtime/register", {
      protocol_version: 2, name: "mac", engines: [{ name: "codex", version: "test", sandbox: "os" }, { name: "pi", version: "test", sandbox: "none" }],
      tags: [], max_concurrent: 1, features: [PROJECT_OPERATIONS_FEATURE], project_operations: worker.entries.map(e => e.public) }))).actor;
    const runtime = await register();
    const work = async (operation: WorkCommandRequest["operation"]) => WorkCommandResult.parse(await data(http("/v2/work/commands", owner,
      { request_id: crypto.randomUUID(), operation })));
    const project = await work({ op: "work.project.create", args: { title: "Offline test", repo: repository, auto_worktree: true, workdir: checkout, default_target: "codex@mac" } });
    if (project.kind !== "project") throw Error("project required");
    const url = "/v2/work/projects/" + project.project.id + "/delivery-setup";
    const setup = async (command: unknown) => ProjectDeliverySetupView.parse(await data(http(url, owner, command)));
    const login = await setup({ action: "connect" });
    await setup({ action: "finish", code: "fixture-code", state: new URL(login.authorize_url!).searchParams.get("state") });
    expect((await setup({ action: "prepare", device: runtime })).state).toBe("probing");
    const probes = ProjectDeliveryDeviceProbe.array().parse(await data(devicePost("/v2/runtime/delivery-setup/probes", {})));
    expect(probes).toHaveLength(3);
    for (const probe of probes) {
      const result = worker.probe(probe); expect(result).toBe("ready");
      await data(devicePost("/v2/runtime/delivery-setup/report", { id: probe.id, result }));
    }
    const reopened = RuntimeProjectOperations.open(undefined, env, join(root, "device"), devicePost)!;
    expect(reopened.entries.map(e => e.public)).toEqual(worker.entries.map(e => e.public));
    expect(await register()).toBe(runtime);
    expect((await setup({ action: "enable", auto_merge: true })).state).toBe("enabled");
    expect(worker.dedicated).toBe(false);
    const task = await work({ op: "work.task.create", args: { title: "One device", project: project.project.id } });
    if (task.kind !== "task") throw Error("task required");
    const round = await work({ op: "work.task.dispatch", args: { task: task.task.id, to: "codex@mac" } });
    if (round.kind !== "job") throw Error("round required");
    const parent = round.job.spec.id;
    const sync = async (running: string[]) => RuntimeSync.parse(await data(devicePost("/v1/runtime/sync", { running, queued: [], outbox: 0 })));
    const access = (await sync([])).access!.find(a => a.job === parent)!.token;
    const ack = async (id: string) => data(devicePost("/v1/runtime/ack", { accepted: [id] }));
    await ack(parent);
    const branch = "lumio/" + task.task.id;
    git(checkout, "checkout", "-b", branch);
    await writeFile(join(checkout, "result"), "Synthetic result");
    git(checkout, "add", "result"); git(checkout, "commit", "-m", "Experiment");
    const commit = git(checkout, "rev-parse", "HEAD");
    const execute = async (operation: ProjectOperationRequest["operation"]) => {
      const id = crypto.randomUUID();
      expect(ProjectOperationReceipt.parse(await data(http("/v2/work/project-operations", access, { request_id: id, operation }))).status).toBe("queued");
      const spec = (await sync([parent])).jobs.find(j => j.run.kind === "project-operation")!;
      if (!spec || spec.run.kind !== "project-operation") throw Error("operation not delivered with parent occupying one slot");
      await ack(spec.id);
      if (operation.kind === "publish") {
        const early = await devicePost("/v1/runtime/results", { job: spec.id, lease: spec.lease, status: "done", finished: new Date().toISOString() });
        expect(early.status).toBe(409);
      }
      const run = spec.run;
      const runWorker = () => worker.execute(spec, run, { jobs: () => [] }, () => {}, AbortSignal.timeout(25_000));
      const result = await runWorker();
      if (operation.kind === "publish" || operation.kind === "merge") expect(await runWorker()).toEqual(result);
      if (operation.kind === "publish") {
        const different = await devicePost("/v2/runtime/project-operations/hub-delivery",
          { job: spec.id, lease: spec.lease, pack: Buffer.from("different").toString("base64") });
        expect(different.status).toBe(409);
      }
      expect((await devicePost("/v2/runtime/project-operations/github-credential", { job: spec.id, lease: spec.lease })).status).toBe(403);
      await data(devicePost("/v1/runtime/results", { job: spec.id, lease: spec.lease, status: "done", finished: new Date().toISOString(), project_operation: result }));
      return result;
    };
    const published = await execute({ kind: "publish", commit, title: "Synthetic PR" });
    if (published.kind !== "publish") throw Error("expected publication");
    expect(await execute({ kind: "check", commit })).toMatchObject({ kind: "check", outcome: "passed" });
    expect(await execute({ kind: "merge", commit, delivery: published.delivery })).toMatchObject({ kind: "merge", main: commit });
    expect(git(checkout, "branch", "--show-current")).toBe(branch);
    expect(git(remote, "rev-parse", "main")).toBe(commit);
  } finally { await hub.stop(); await rm(root, { recursive: true, force: true }); }
}, 45000);
