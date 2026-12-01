import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANAGED_GIT_FEATURE, PROJECT_DELIVERY_SETUP_FEATURE, PROJECT_OPERATIONS_FEATURE, PROJECT_WORKTREE_FEATURE,
  ProjectDeliveryDeviceProbe, ProjectDeliverySetupView, ProjectGitHubCredential, ProjectOperationReceipt,
  ProjectOperationSettings, ProjectOperationStartResult, RuntimeRegistered, RuntimeSync, WorkCommandResult,
  type WorkCommandRequest,
} from "@lumio/schema";
import { readConfig } from "../src/config.ts";
import { createGitHubProjectApp, projectGitHubAppSource, type GitHubProjectApp } from "../src/github-project-app.ts";
import { startHub } from "../src/server.ts";
import { HubStore } from "../src/store.ts";

const repository = "https://github.com/fixture/repo";
const binding = { application: "fixture-app", installation: 42, repository_id: 123, repo: "fixture/repo", main: "main" };

test("GitHub proves ownership and mints grants for the verified repository with operation-specific permissions", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { format: "pem", type: "pkcs1" },
    publicKeyEncoding: { format: "pem", type: "pkcs1" } });
  const permissions: Array<{ repository_ids: number[]; permissions: object }> = [];
  const requests: string[] = [];
  let isAdmin = true;
  const app = createGitHubProjectApp({
    client: binding.application, secret: "fictional-client-secret", privateKey, slug: "test-app", callback: "https://example.invalid/",
  }, async (input, options) => {
    const url = new URL(String(input));
    requests.push(url.href);
    expect(options?.redirect).toBe("error");
    const authorization = new Headers(options?.headers).get("Authorization");
    if (url.href === "https://github.com/login/oauth/access_token") {
      expect(JSON.parse(String(options?.body))).toMatchObject({ code: "fixture-code", code_verifier: "fixture-verifier", redirect_uri: "https://example.invalid/" });
      return Response.json({ access_token: "fictional-interactive-token" });
    }
    expect(url.origin).toBe("https://api.github.com");
    if (url.pathname.endsWith("/installation")) {
      expect(authorization?.split(".")).toHaveLength(3);
      return Response.json({ id: binding.installation, permissions: { contents: "write", pull_requests: "write" } });
    }
    if (url.pathname.endsWith("/access_tokens")) {
      expect(authorization?.split(".")).toHaveLength(3);
      permissions.push(JSON.parse(String(options?.body)));
      return Response.json({ token: "fictional-short-token", expires_at: "2026-11-30T02:00:00Z" });
    }
    expect(url.pathname).toBe("/repos/fixture/repo");
    expect(["Bearer fictional-interactive-token", "Bearer fictional-short-token"]).toContain(authorization ?? "");
    return Response.json({ full_name: binding.repo, id: binding.repository_id, default_branch: "main", permissions: { admin: isAdmin } });
  });
  const now = new Date("2026-11-30T01:00:00Z");
  const auth = new URL(app.authorizationUrl("fixture-state", "fixture-challenge"));
  expect(auth.searchParams.get("code_challenge")).toBe("fixture-challenge");
  expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
  expect(await app.installed(binding.repo, now)).toBe(true);
  expect(await app.connect(binding.repo, "fixture-code", "fixture-verifier", now)).toEqual(binding);
  expect(await app.credential(binding, "write", now)).toMatchObject({ token: "fictional-short-token" });
  expect(permissions).toEqual([
    { repository_ids: [binding.repository_id], permissions: { contents: "read" } },
    { repository_ids: [binding.repository_id], permissions: { contents: "write", pull_requests: "write" } },
  ]);
  isAdmin = false;
  await expect(app.connect(binding.repo, "fixture-code", "fixture-verifier", now)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(permissions).toHaveLength(2);
  expect(requests).not.toContain(app.installationUrl);
});

test("the Hub discovers the first private GitHub App file after startup and refuses unsafe replacements", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lumio-github-app-file-"));
  const path = join(temp, "github-app.json");
  const stage = join(temp, "stage.json");
  const source = projectGitHubAppSource({ LUMIO_GITHUB_APP_CONFIG_FILE: path }, "https://example.invalid");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  try {
    expect(source()).toBeUndefined();
    const data = { client: "fixture-client", secret: "fixture-secret", slug: "fixture-app", pem: privateKey };
    await writeFile(stage, JSON.stringify(data), { mode: 0o600 });
    await symlink(stage, path);
    expect(source()).toBeUndefined();
    await rm(path);
    await rename(stage, path);
    const registered = source();
    expect(registered?.installationUrl).toBe("https://github.com/apps/fixture-app/installations/new");
    expect(source()).toBe(registered!);
    const consent = new URL(registered!.authorizationUrl("fixture-state", "fixture-proof"));
    expect(consent.searchParams.get("client_id")).toBe("fixture-client");
    expect(consent.searchParams.get("redirect_uri")).toBe("https://example.invalid/");
    await chmod(path, 0o644);
    expect(source()).toBeUndefined();
    await writeFile(stage, JSON.stringify({ ...data, slug: "fixture-replacement" }), { mode: 0o600 });
    await rename(stage, path);
    expect(source()?.installationUrl).toContain("fixture-replacement");
    await rm(path);
    expect(source()).toBeUndefined();
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("browser setup is bound to the human and paired workers; only a started matching lease gets a GitHub token", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lumio-delivery-hub-"));
  const store = await HubStore.open(temp);
  const roles = { owner: "human", other: "human", agent: "agent", dev: "runtime", "dev-delivery": "runtime", "dev-check": "runtime" } as const;
  type Name = keyof typeof roles;
  const tokens = new Map<Name, string>();
  for (const [name, role] of Object.entries(roles)) {
    store.createActor(name, role);
    tokens.set(name as Name, store.createToken(name, name));
  }
  store.close();
  const exchanges: string[] = [];
  const grants: string[] = [];
  const logs: string[] = [];
  let installed = false;
  const app: GitHubProjectApp = {
    installationUrl: "https://github.com/apps/test-app/installations/new",
    installed: async () => installed,
    authorizationUrl: (state, challenge) => "https://github.com/login/oauth/authorize?" + new URLSearchParams({ state, challenge }),
    async connect(repo, code, verifier) {
      expect(repo).toBe(binding.repo);
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      exchanges.push(code);
      return code === "wrong-repository" ? { ...binding, repo: "other/repo" } : binding;
    },
    async credential(input, scope, now) {
      expect(input).toEqual(binding);
      grants.push(scope);
      return { token: "fictional-job-credential", expires_at: new Date(now.valueOf() + 60_000).toISOString() };
    },
  };
  const config = { ...readConfig({ HOME: temp, LUMIO_STATE_DIR: temp }), port: 0 };
  const hub = await startHub(config, { githubProjectApp: app, log: message => logs.push(message) });
  const features = ["job-access", PROJECT_WORKTREE_FEATURE, PROJECT_OPERATIONS_FEATURE, MANAGED_GIT_FEATURE, PROJECT_DELIVERY_SETUP_FEATURE].join(", ");
  const call = async (path: string, actor: Name, body?: unknown, token = tokens.get(actor)!, capabilities = features) => {
    const response = await fetch(new URL(path, hub.server.url), { method: body === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Lumio-Features": capabilities },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json(), cache: response.headers.get("Cache-Control") };
  };
  const work = async (id: string, operation: WorkCommandRequest["operation"]) =>
    WorkCommandResult.parse((await call("/v2/work/commands", "owner", { request_id: id, operation })).data);
  const run = async (actor: Name, endpoint: string, body = {}) => call("/v2/runtime/" + endpoint, actor, body);
  const sync = async (actor: Name) => RuntimeSync.parse((await call("/v1/runtime/sync", actor, { running: [], queued: [], outbox: 0 })).data);
  const register = async (name: Name, kind: "commit" | "publish" | "check", legacy = false) => {
    const params = { protocol_version: 2, name, engines: kind === "commit" ? [{ name: "codex", version: "fixture", sandbox: "os" }] : [],
      tags: [], max_concurrent: 1, features: [PROJECT_OPERATIONS_FEATURE],
      project_operations: [{ kind, repository, entry: kind, entry_version: "fixture", ready: true,
        ...(kind !== "commit" ? { github_app: true } : {}), ...(kind === "publish" ? { main: "main" } : {}) }],
    };
    return RuntimeRegistered.parse((await call("/v1/runtime/register", name, params, undefined,
      legacy ? features.replace(", " + PROJECT_DELIVERY_SETUP_FEATURE, "") : features)).data).actor;
  };
  try {
    const dev = await register("dev", "commit");
    const project = await work("fixture-create-delivery-project", { op: "work.project.create",
      args: { title: "Fixture delivery setup", repo: repository, auto_worktree: true, workdir: temp, default_target: "codex@dev" } });
    if (project.kind !== "project") throw Error("Expected project");
    const id = project.project.id;
    const endpoint = `/v2/work/projects/${id}/delivery-setup`;
    const command = (body: unknown, actor: Name = "owner") => call(endpoint, actor, body);
    const read = async () => ProjectDeliverySetupView.parse((await call(endpoint, "owner")).data);
    const policy = async () => ProjectOperationSettings.parse((await call(`/v2/work/projects/${id}/operations`, "owner")).data).policy;
    const missing = ProjectDeliverySetupView.parse((await command({ action: "connect" })).data);
    expect(missing.installation_required).toBe(true);
    expect(missing.install_url).toBe(app.installationUrl);
    expect(missing.authorize_url).toBeUndefined();
    installed = true;
    const connect = async () => {
      const started = await command({ action: "connect" });
      expect(started.cache).toBe("no-store");
      return new URL(ProjectDeliverySetupView.parse(started.data).authorize_url!).searchParams.get("state")!;
    };
    expect((await call(endpoint, "agent")).status).toBe(403);
    expect(await read()).toMatchObject({ github: "disconnected", state: "idle", device: dev });
    const state = await connect();
    const finish = { action: "finish", state, code: "fixture-code" };
    expect((await command(finish, "other")).status).toBe(409);
    expect((await command({ ...finish, state: "x".repeat(43) })).status).toBe(409);
    const wrong = await connect();
    expect((await command({ ...finish, state: wrong, code: "wrong-repository" })).status).toBe(409);
    expect((await read()).github).toBe("disconnected");
    const valid = { ...finish, state: await connect() };
    expect((await command(valid)).status).toBe(200);
    expect((await command(valid)).status).toBe(409);
    expect((await call(endpoint, "other")).status).toBe(403);
    expect(exchanges).toEqual(["wrong-repository", "fixture-code"]);
    await register("dev-delivery", "publish", true);
    await register("dev-check", "check");
    expect(ProjectDeliverySetupView.parse((await command({ action: "prepare", device: dev })).data).state).toBe("install-required");
    expect(await policy()).toBeNull();
    await register("dev-delivery", "publish");
    const prepare = () => command({ action: "prepare", device: dev });
    expect(ProjectDeliverySetupView.parse((await prepare()).data).state).toBe("probing");
    const enable = () => command({ action: "enable", auto_merge: false });
    expect((await enable()).status).toBe(409);
    expect(await policy()).toBeNull();
    const report = async (actor: Name, result = "ready") => {
      const pending = ProjectDeliveryDeviceProbe.array().parse((await run(actor, "delivery-setup/probes")).data);
      expect(pending).toHaveLength(1);
      expect((await run(actor === "dev" ? "dev-check" : "dev", "delivery-setup/report", { id: pending[0]!.id, result })).status).toBe(409);
      expect((await run(actor, "delivery-setup/report", { id: pending[0]!.id, result })).status).toBe(200);
    };
    await report("dev-check", "check-unavailable");
    expect((await read()).state).toBe("failed");
    expect((await enable()).status).toBe(409);
    await prepare();
    await report("dev");
    await report("dev-delivery");
    await report("dev-check");
    expect((await read()).state).toBe("ready");
    expect(ProjectDeliverySetupView.parse((await enable()).data).state).toBe("enabled");
    expect(await policy()).toMatchObject({ repository, allow_task_commit: true, delivery: { auto_merge: false } });

    const task = await work("fixture-delivery-setup-task", { op: "work.task.create", args: { title: "Fixture task", project: id } });
    if (task.kind !== "task") throw Error("Expected task");
    const round = await work("fixture-delivery-setup-dispatch", { op: "work.task.dispatch", args: { task: task.task.id, to: "codex@dev" } });
    if (round.kind !== "job") throw Error("Expected work round");
    const parent = round.job.spec.id;
    const access = (await sync("dev")).access?.find(value => value.job === parent);
    expect(access?.token).toBeTruthy();
    expect((await call("/v1/runtime/ack", "dev", { accepted: [parent] })).status).toBe(200);
    const receipt = await call("/v2/work/project-operations", "agent", { request_id: "fixture-delivery-setup-publish",
      operation: { kind: "publish", commit: "a".repeat(40), title: "Fixture PR" },
    }, access!.token);
    expect(ProjectOperationReceipt.parse(receipt.data).status).toBe("queued");
    const published = (await sync("dev-delivery")).jobs[0]!;
    expect((await call("/v1/runtime/ack", "dev-delivery", { accepted: [published.id] })).status).toBe(200);
    const lease = { job: published.id, lease: published.lease };
    const tokenPath = "project-operations/github-credential";
    expect((await run("dev-delivery", tokenPath, lease)).status).toBe(409);
    expect((await run("dev-check", tokenPath, lease)).status).toBe(403);
    expect((await run("agent", tokenPath, lease)).status).toBe(403);
    expect(ProjectOperationStartResult.parse((await run("dev-delivery", "project-operations/start", lease)).data))
      .toEqual({ ready: true, github_credential: true });
    expect(grants).toEqual(["read"]);
    const issued = await run("dev-delivery", tokenPath, lease);
    expect(issued.cache).toBe("no-store");
    expect(ProjectGitHubCredential.parse(issued.data).token).toBe("fictional-job-credential");
    expect(grants).toEqual(["read", "write"]);
    expect((await command({ action: "disconnect" })).status).toBe(200);
    expect((await run("dev-delivery", tokenPath, lease)).status).toBe(409);
    expect((await run("dev-delivery", "project-operations/start", lease)).status).toBe(409);
    expect((await read()).github).toBe("disconnected");
    expect((await policy())?.delivery?.runtime).toBe(published.runtime);
    expect(JSON.stringify({ logs, receipt, published, view: await read() })).not.toContain("fictional-job-credential");
  } finally {
    await hub.stop();
    await rm(temp, { recursive: true, force: true });
  }
}, 15000);
