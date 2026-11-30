import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectOperationRequest } from "@lumio/schema";
import { commitProjectPaths, RuntimeProjectOperations } from "../src/project-operations.ts";

test("project commit takes only selected paths and keeps other staged changes and the bound branch", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lumio-operation-git-")));
  const branch = "lumio/task_00000000000000000000000001";
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const identity = { name: "Fixture", email: "fixture@example.invalid" };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args], { env });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    git("init", "-b", branch);
    writeFileSync(join(root, "one.txt"), "original\n");
    writeFileSync(join(root, "other.txt"), "original\n");
    writeFileSync(join(root, "remove.txt"), "old\n");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "original");
    const old = git("rev-parse", "HEAD");
    writeFileSync(join(root, "one.txt"), "new\n");
    writeFileSync(join(root, "other.txt"), "leave staged\n");
    writeFileSync(join(root, "new,selected.txt"), "add it\n");
    rmSync(join(root, "remove.txt"));
    git("add", "other.txt");
    const request = ProjectOperationRequest.parse({ request_id: "fixture-runtime-ops", operation: {
      kind: "commit", expected_head: old, message: "fixture: select paths", paths: ["one.txt", "new,selected.txt", "remove.txt"],
    } }).operation;
    if (request.kind !== "commit") throw Error("Expected commit");
    expect(() => commitProjectPaths(root, branch, { ...request, expected_head: "a".repeat(40) }, env, identity)).toThrow("changed");
    const next = commitProjectPaths(root, branch, request, env, identity);
    expect(git("rev-parse", "HEAD")).toBe(next);
    expect(git("branch", "--show-current")).toBe(branch);
    expect(git("show", "HEAD:one.txt")).toBe("new");
    expect(git("show", "HEAD:new,selected.txt")).toBe("add it");
    expect(git("show", "HEAD:other.txt")).toBe("original");
    expect(git("diff", "--cached", "--name-only")).toBe("other.txt");
    expect(git("ls-tree", "--name-only", "HEAD")).not.toContain("remove.txt");
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(root, "outside"));
    expect(() => commitProjectPaths(root, branch, { ...request, expected_head: next, paths: ["outside/file"] }, env, identity)).toThrow("unsafe_file");
    git("switch", "-c", "other-branch");
    expect(() => commitProjectPaths(root, branch, { ...request, expected_head: next }, env, identity)).toThrow("changed");
    expect(git("rev-parse", "HEAD")).toBe(next);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("dedicated checks use registered commits and deployments verify the approved target version", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lumio-operation-entry-")));
  const repository = "https://example.invalid/lumio.git", branch = "lumio/task_00000000000000000000000001";
  const fixture = "00000000000000000000000001";
  const env = { HOME: root, PATH: process.env.PATH, LUMIO_TOKEN: "fixture-not-for-tools", SSH_AUTH_SOCK: "fixture-unavailable" };
  const settings = join(root, "entries.json"), receipt = join(root, "deploy-called"), launcher = join(root, "worker");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args], { env });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    git("init", "-b", "main");
    git("remote", "add", "origin", repository);
    writeFileSync(join(root, "fixture.txt"), "synthetic\n");
    git("add", "fixture.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "original");
    const commit = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", commit);
    const body = `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
if (process.env.LUMIO_TOKEN) process.exit(9);
if (process.argv[2] === "install" || process.argv[2] === "run") {
  if (!existsSync("fixture.txt") || existsSync(".git") || process.env.SSH_AUTH_SOCK) process.exit(2);
} else {
  writeFileSync(${JSON.stringify(receipt)}, process.argv[2]);
}
`;
    writeFileSync(launcher, body, { mode: 0o700 });
    const common = { repository, checkout: root };
    writeFileSync(settings, JSON.stringify([
      { ...common, kind: "check", entry: "check", bun: launcher },
      { ...common, kind: "deploy", entry: "deploy", target: "mio", command: launcher, health: "https://example.invalid/health", version_files: [launcher] },
    ]), { mode: 0o600 });
    const { RuntimeProjectOperations } = await import("../src/project-operations.ts");
    const { JobSpec } = await import("@lumio/schema");
    let allowed = false, confirm = true;
    const worker = RuntimeProjectOperations.open(settings, env, root, async () => Response.json({ ready: allowed }, { status: allowed ? 200 : 403 }),
      async () => Response.json({ ok: confirm, version: `0.0.0-dev.mio.${commit.slice(0, 7)}` }))!;
    expect(worker.dedicated).toBe(true);
    const context = { project: `prj_${fixture}`, task: `task_${fixture}`, job: `job_${fixture}`,
      requester: `act_${fixture}`, runtime: `act_${fixture}`, round: 1, repository, policy_revision: 1 };
    const execute = (kind: "check" | "deploy", revision = commit) => {
      const run = { kind: "project-operation", context, branch,
        registration: worker.entries.find(entry => entry.public.kind === kind)!.public,
        request: { request_id: "fixture-runtime-entry-id", operation: { kind, commit: revision, ...(kind === "deploy" ? { target: "mio" } : {}) } },
        ...(kind === "deploy" ? { approval: `prop_${fixture}` } : {}),
      };
      const spec = JobSpec.parse({ id: `job_${fixture}`, runtime: context.runtime, protocol_version: 2, created: new Date().toISOString(),
        lease: "fixture-runtime-lease", run, workdir: "~", timeout_seconds: 60 });
      if (spec.run.kind !== "project-operation") throw Error("Expected registered entry");
      return worker.execute(spec, spec.run, { jobs: () => [] }, () => {}, new AbortController().signal);
    };
    await expect(execute("deploy")).rejects.toThrow("unavailable");
    expect(await Bun.file(receipt).exists()).toBe(false);
    allowed = true;
    await expect(execute("check", "b".repeat(40))).rejects.toThrow("changed");
    expect(await execute("check")).toEqual({ kind: "check", commit, outcome: "passed" });
    expect(await execute("deploy")).toEqual({ kind: "deploy", commit, target: "mio", running_version: `0.0.0-dev.mio.${commit.slice(0, 7)}` });
    expect(await Bun.file(receipt).text()).toBe(commit);
    confirm = false;
    await expect(execute("deploy")).rejects.toThrow("unknown");
    writeFileSync(launcher, body + "\n");
    await expect(execute("deploy")).rejects.toThrow("changed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery trusts an exact cross-account checkout and still verifies its repository", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lumio-delivery-owner-")));
  const checkout = join(root, "developer repository");
  const alias = join(root, "checkout alias");
  const bin = join(root, "bin");
  const settings = join(root, "delivery.json");
  const repository = "https://github.com/fixture/repository.git";
  const suffix = "00000000000000000000000001";
  const task = "task_" + suffix, job = "job_" + suffix, actor = "act_" + suffix;
  const sha = "a".repeat(40), main = "b".repeat(40);
  const branch = "lumio/pr/" + task + "/" + sha;
  const git = Bun.which("git")!;
  const env = { HOME: root, PATH: bin + ":" + process.env.PATH, LUMIO_PROJECT_GITHUB_TOKEN: "fixture-only" };
  const command = (...args: string[]) => {
    const result = Bun.spawnSync([git, "-C", checkout, ...args], { env: { PATH: process.env.PATH, HOME: root } });
    if (!result.success) throw new Error(result.stderr.toString());
  };
  try {
    mkdirSync(checkout);
    mkdirSync(bin);
    command("init", "-b", "main");
    command("remote", "add", "origin", repository);
    symlinkSync(checkout, alias);
    writeFileSync(join(bin, "git"), `#!${process.execPath}
const child = Bun.spawnSync([${JSON.stringify(git)}, ...process.argv.slice(2)], {
  env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }, stdio: ["inherit", "inherit", "inherit"],
});
process.exit(child.exitCode ?? 1);
`, { mode: 0o700 });
    const untrusted = Bun.spawnSync([join(bin, "git"), "-C", checkout, "rev-parse", "--show-toplevel"], {
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    expect(untrusted.exitCode).not.toBe(0);
    expect(untrusted.stderr.toString()).toContain("dubious ownership");

    const { RuntimeProjectOperations } = await import("../src/project-operations.ts");
    const { JobSpec } = await import("@lumio/schema");
    let apiCalls = 0;
    const run = async (registeredCheckout: string) => {
      writeFileSync(settings, JSON.stringify([{ kind: "publish", repository, checkout: registeredCheckout,
        entry: "delivery", main: "main", name: "Fixture", email: "fixture@example.invalid" }]), { mode: 0o600 });
      const worker = RuntimeProjectOperations.open(settings, env, root, async () => Response.json({ ready: true }),
        async () => {
          apiCalls++;
          return Response.json({ number: 1, merged: true, state: "closed", merge_commit_sha: main,
            head: { ref: branch, sha, repo: { full_name: "fixture/repository" } },
            base: { ref: "main", repo: { full_name: "fixture/repository" } } });
        })!;
      const spec = JobSpec.parse({ id: job, runtime: actor, protocol_version: 2, created: new Date().toISOString(),
        lease: "fixture-delivery-lease", workdir: "~", timeout_seconds: 60,
        run: { kind: "project-operation", branch: "lumio/" + task, registration: worker.entries[0]!.public,
          context: { project: "prj_" + suffix, task, job, requester: actor, runtime: actor, round: 1, repository, policy_revision: 1 },
          request: { request_id: "fixture-owner-delivery", operation: { kind: "merge", commit: sha, delivery: job } },
          delivery: { kind: "publish", commit: sha, head: sha, base: main, branch, pull: 1, delivery: job,
            url: "https://github.com/fixture/repository/pull/1" } },
      });
      if (spec.run.kind !== "project-operation") throw new Error("Expected operation");
      return worker.execute(spec, spec.run, { jobs: () => [] }, () => {}, new AbortController().signal);
    };
    expect(await run(checkout)).toEqual({ kind: "merge", commit: sha, delivery: job, main });
    await expect(run(alias)).rejects.toThrow("changed");
    command("remote", "set-url", "origin", "https://github.com/fixture/other.git");
    await expect(run(checkout)).rejects.toThrow("changed");
    expect(apiCalls).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("device probe binds the registered checkout and supports a delivery worker without a static GitHub token", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lumio-delivery-probe-test-")));
  const registry = join(root, "entries.json");
  const repository = "https://github.com/fixture/repo";
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args], { env });
    expect(result.success).toBe(true);
  };
  try {
    git("init", "-b", "main");
    git("remote", "add", "origin", repository);
    writeFileSync(registry, JSON.stringify([{ kind: "publish", entry: "publish", repository, checkout: root, main: "main", name: "Fixture", email: "fixture@example.invalid", github_app: true }]), { mode: 0o600 });
    const worker = RuntimeProjectOperations.open(registry, env, root, async () => { throw Error("A local probe must not make HTTP requests"); })!;
    const { entry, entry_version } = worker.entries[0]!.public;
    const probe = { id: "p".repeat(43), role: "publish", repository, entry, entry_version } as const;
    expect(worker.probe(probe)).toBe("ready");
    expect(worker.probe({ ...probe, entry_version: "other" })).toBe("entry-changed");
    git("remote", "set-url", "origin", "https://github.com/other/repo");
    expect(worker.probe(probe)).toBe("repository-mismatch");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
