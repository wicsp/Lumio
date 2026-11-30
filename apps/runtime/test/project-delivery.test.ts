import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectOperationRun } from "@lumio/schema";
import { deliverProjectGit, githubDelivery } from "../src/project-delivery.ts";

const task = "task_00000000000000000000000001";
const firstJob = "job_00000000000000000000000001";
const secondJob = "job_00000000000000000000000002";
const repo = "https://github.com/fixture/repository";
const entry = { kind: "publish", entry: "github", repository: repo, main: "main", name: "Fixture", email: "fixture@example.invalid" } as const;
const context = { project: "prj_00000000000000000000000001", task, job: firstJob,
  runtime: "act_00000000000000000000000001", requester: "act_00000000000000000000000002",
  round: 1, repository: repo, policy_revision: 1 };

test("two deliveries across a squash merge retain the original task branch, index and uncommitted work", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lumio-delivery-fixture-"));
  const source = join(root, "source"), remote = join(root, "remote.git"), worktree = join(root, "task"), merger = join(root, "merge");
  const branch = "lumio/" + task;
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env, stdout: "pipe", stderr: "pipe" });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const runWith = (operation: object, extra: object = {}) => ProjectOperationRun.parse({
    kind: "project-operation", context, branch, request: { request_id: "managed-delivery-fixture", operation },
    registration: { kind: "publish", repository: repo, entry: "github", entry_version: "v1", main: "main", ready: true }, ...extra,
  });
  const signal = AbortSignal.timeout(30_000);
  type Pull = Awaited<ReturnType<ReturnType<typeof githubDelivery>["pull"]>>;
  const pulls = new Map<string, Pull>();
  const provider = {
    remote,
    async find(head: string) { return pulls.get(head) ?? null; },
    async create(head: string, base: string) {
      const pull = { number: pulls.size + 1, head: git(remote, "rev-parse", head), branch: head, base, state: "open" };
      pulls.set(head, pull);
      return pull;
    },
    async pull(number: number) { return [...pulls.values()].find(pull => pull.number === number)!; },
    async merge(number: number, expected: string) {
      const pull = await this.pull(number);
      expect(pull.head).toBe(expected);
      git(merger, "fetch", remote, "refs/heads/" + pull.branch);
      git(merger, "merge", "--squash", "FETCH_HEAD");
      git(merger, "commit", "-m", "fixture: squash");
      git(merger, "push", remote, "HEAD:refs/heads/main");
      Object.assign(pull, { state: "closed", merged: true, merge_commit_sha: git(merger, "rev-parse", "HEAD") });
    },
  };
  try {
    await mkdir(source); await mkdir(remote);
    git(source, "init", "-b", "main");
    git(remote, "init", "--bare", "-b", "main");
    await writeFile(join(source, "base"), "initial\n");
    git(source, "add", ".");
    git(source, "commit", "-m", "fixture: main");
    git(source, "push", remote, "main");
    git(source, "clone", remote, merger);
    git(source, "worktree", "add", "-b", branch, worktree, "main");
    await writeFile(join(worktree, "feature"), "first\n");
    git(worktree, "add", "feature");
    git(worktree, "commit", "-m", "fixture: first");
    const first = git(worktree, "rev-parse", "HEAD");
    const publish = (commit: string, id: string, extra?: object) => deliverProjectGit({ ...entry, checkout: source }, source, { id },
      runWith({ kind: "publish", commit, title: "Fixture PR" }, extra), env, provider, () => {}, signal);
    const delivered = await publish(first, firstJob);
    if (delivered.kind !== "publish") throw new Error("missing publish receipt");
    expect(delivered.head).toBe(first);
    expect(await publish(first, firstJob)).toEqual(delivered);
    const merge = (delivery: typeof delivered, id: string) => deliverProjectGit({ ...entry, checkout: source }, source, { id },
      runWith({ kind: "merge", commit: delivery.head, delivery: delivery.delivery }, { delivery }), env, provider, () => {}, signal);
    const merged = await merge(delivered, secondJob);
    if (merged.kind !== "merge") throw new Error("missing merge receipt");
    expect(merged.main).not.toBe(first);
    expect(await merge(delivered, secondJob)).toEqual(merged);

    // Continue before task acceptance; its Git worktree stays on the original history.
    await writeFile(join(worktree, "feature"), "first\nsecond\n");
    git(worktree, "add", "feature");
    git(worktree, "commit", "-m", "fixture: second");
    const second = git(worktree, "rev-parse", "HEAD");
    await writeFile(join(worktree, "staged"), "keep staged");
    git(worktree, "add", "staged");
    await writeFile(join(worktree, "pending"), "keep work in progress");
    const status = git(worktree, "status", "--porcelain");
    await expect(publish(second, secondJob)).rejects.toThrow("changed");
    const next = await publish(second, secondJob, { previous: { source: first, main: merged.main } });
    if (next.kind !== "publish") throw new Error("missing follow-up receipt");
    expect(await publish(second, secondJob, { previous_publishes: [delivered] })).toEqual(next);
    expect(next.head).not.toBe(second);
    expect(next.base).toBe(merged.main);
    expect(git(remote, "show", next.head + ":feature")).toBe("first\nsecond");
    expect(git(remote, "diff-tree", "--no-commit-id", "--name-only", "-r", next.head)).toBe("feature");
    expect(git(worktree, "status", "--porcelain")).toBe(status);
    expect(git(worktree, "branch", "--show-current")).toBe(branch);
    expect(git(worktree, "rev-parse", "HEAD")).toBe(second);
  } finally { await rm(root, { recursive: true, force: true }); }
});
