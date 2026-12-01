import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectOperationCommit, ProjectOperationRegistration, type JobSpec, type ProjectOperationEntry, type ProjectOperationResult, type ProjectOperationRun } from "@lumio/schema";

type DeliveryEntry = Extract<ProjectOperationEntry, { kind: "publish" }>;
type Pull = { number: number; head: string; branch: string; base: string; state: string; merged?: boolean; merge_commit_sha?: string };
type RunChild = (child: ChildProcess) => void;
const maxOutput = 64 * 1024 * 1024;

export class DeliveryError extends Error {
  constructor(readonly reason: "conflict" | "changed" | "unknown" | "refused") { super(reason); }
}

export function githubRepository(repository: string) {
  const url = URL.parse(repository);
  const path = url?.pathname.replace(/\.git$/, "");
  if (url?.host !== "github.com" || !path || !/^\/[\w.-]+\/[\w.-]+$/.test(path)
    || path.split("/").some(value => value === "." || value === "..")
    || (url.username && url.username !== "git")) throw new DeliveryError("changed");
  return path.slice(1);
}

/** Use environment-based Git config for the one trusted HTTPS host and one child process. */
export function deliveryGitAuth(token: string | undefined): NodeJS.ProcessEnv {
  if (!token) return {};
  return { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64"),
    GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false" };
}

interface DeliveryProvider {
  remote: string;
  auth?: NodeJS.ProcessEnv;
  find(branch: string, base: string, signal: AbortSignal): Promise<Pull | null>;
  create(branch: string, base: string, title: string, body: string | undefined, signal: AbortSignal): Promise<Pull>;
  pull(number: number, signal: AbortSignal): Promise<Pull>;
  merge(number: number, commit: string, signal: AbortSignal): Promise<void>;
}

export function githubDelivery(repository: string, token: string, fetcher: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>): DeliveryProvider {
  const repo = githubRepository(repository);
  const owner = repo.split("/")[0]!;
  const basePath = "https://api.github.com/repos/" + repo;
  async function call(path: string, signal: AbortSignal, method = "GET", data?: object) {
    try {
      const response = await fetcher(basePath + path, {
        method, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
      if (!response.ok) throw new DeliveryError(response.status >= 500 ? "unknown" : "refused");
      return await response.json();
    } catch (cause) { throw cause instanceof DeliveryError ? cause : new DeliveryError("unknown"); }
  }
  function pull(data: unknown): Pull {
    const result = data as { number?: number; head?: { ref?: string; sha?: string; repo?: { full_name?: string } };
      base?: { ref?: string; repo?: { full_name?: string } }; state?: string; merged?: boolean; merge_commit_sha?: string } | null;
    if (!result?.number || !Number.isSafeInteger(result.number) || !result.state || !result.head?.ref
      || !ProjectOperationCommit.safeParse(result.head.sha).success || !result.base?.ref
      || result.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()
      || result.base.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) throw new DeliveryError("unknown");
    return { number: result.number, head: result.head.sha!, branch: result.head.ref, base: result.base.ref,
      state: result.state, merged: result.merged, merge_commit_sha: result.merge_commit_sha };
  }
  return {
    remote: "https://github.com/" + repo + ".git", auth: deliveryGitAuth(token),
    async find(branch, base, signal) {
      const result = await call("/pulls?" + new URLSearchParams({ head: owner + ":" + branch, base, state: "all", per_page: "2" }), signal);
      if (!Array.isArray(result) || result.length > 1) throw new DeliveryError("changed");
      if (!result.length) return null;
      let found = pull(result[0]);
      if (found.state === "closed") found = pull(await call("/pulls/" + found.number, signal));
      return found;
    },
    async create(branch, base, title, body, signal) {
      return pull(await call("/pulls", signal, "POST", { head: branch, base, title, body }));
    },
    async pull(number, signal) { return pull(await call("/pulls/" + number, signal)); },
    async merge(number, commit, signal) {
      const result = await call("/pulls/" + number + "/merge", signal, "PUT", { sha: commit, merge_method: "squash" }) as { merged?: unknown } | null;
      if (result?.merged !== true) throw new DeliveryError("refused");
    },
  };
}

export function deliveryGitIn(cwd: string, env: NodeJS.ProcessEnv, track: RunChild, signal: AbortSignal) {
  const executable = Bun.which("git", { PATH: env.PATH ?? "" });
  if (!executable) throw new DeliveryError("refused");
  return async (args: string[], options: { auth?: NodeJS.ProcessEnv; input?: Buffer; permitted?: number[] } = {}) => {
    signal.throwIfAborted();
    const child = spawn(executable, ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "commit.gpgSign=false", "-c", "protocol.ext.allow=never", ...args], {
      env: { ...env, ...options.auth }, detached: true, stdio: ["pipe", "pipe", "ignore"],
    });
    track(child);
    const exit = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutput) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
    const stop = () => child.kill("SIGKILL");
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const code = await exit.finally(() => signal.removeEventListener("abort", stop));
    signal.throwIfAborted();
    if (code === null || ![0, ...(options.permitted ?? [])].includes(code)) throw new DeliveryError("refused");
    return { code, out: Buffer.concat(chunks) };
  };
}

export async function deliverProjectGit<Entry extends Pick<DeliveryEntry, "name" | "email" | "repository" | "main">>(entry: Entry, checkout: string | { pack: Buffer }, spec: Pick<JobSpec, "id">, run: ProjectOperationRun,
  env: NodeJS.ProcessEnv, provider: DeliveryProvider, track: RunChild, signal: AbortSignal, authorize = () => {}): Promise<ProjectOperationResult> {
  const { operation } = run.request;
  const repo = githubRepository(entry.repository);
  const ref = (branch: string) => "refs/heads/" + branch;
  const mainRef = ref(entry.main);
  const matches = (pull: Pull, branch: string, head: string) => pull.branch === branch && pull.base === entry.main && pull.head === head;
  const root = await mkdtemp(join(tmpdir(), "lumio-delivery-"));
  try {
    const home = join(root, "home");
    const scratch = join(root, "checkout");
    await mkdir(home);
    await mkdir(scratch);
    const git = deliveryGitIn(scratch, { PATH: env.PATH, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" }, track, signal);
    const remoteHead = async (target: string) => {
      const { out } = await git(["ls-remote", "--refs", "--", provider.remote, target], { auth: provider.auth });
      const [sha, name] = out.toString().trim().split("\t");
      if (!sha) return undefined;
      if (name !== target || !ProjectOperationCommit.safeParse(sha).success) throw new DeliveryError("changed");
      return sha;
    };
    if (operation.kind === "merge" && run.delivery) {
      const delivery = run.delivery;
      const get = () => provider.pull(delivery.pull, signal);
      let pull = await get();
      if (!matches(pull, delivery.branch, operation.commit)) throw new DeliveryError("changed");
      if (!pull.merged) {
        if (pull.state !== "open" || await remoteHead(mainRef) !== delivery.base
          || await remoteHead(ref(delivery.branch)) !== delivery.head) throw new DeliveryError("changed");
        authorize();
        try { await provider.merge(delivery.pull, delivery.head, signal); }
        catch (cause) {
          pull = await get().catch(() => { throw new DeliveryError("unknown"); });
          if (!pull.merged) throw cause;
        }
        pull = await get();
      }
      if (!matches(pull, delivery.branch, operation.commit) || !pull.merged || !ProjectOperationCommit.safeParse(pull.merge_commit_sha).success) {
        throw new DeliveryError("unknown");
      }
      return { kind: "merge", commit: operation.commit, delivery: operation.delivery, main: pull.merge_commit_sha! };
    }
    if (operation.kind !== "publish") throw new DeliveryError("changed");

    await git(["init", "--quiet"]);
    const copiedMain = "refs/remotes/delivery/main";
    const copiedTask = "refs/remotes/delivery/task";
    await git(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--", provider.remote, mainRef + ":" + copiedMain], { auth: provider.auth });
    if (typeof checkout === "string") {
      await git(["-c", "safe.directory=" + checkout, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules",
        "--", checkout, ref(run.branch) + ":" + copiedTask]);
    } else {
      await git(["index-pack", "--strict", "--stdin", "--max-input-size=12582912"], { input: checkout.pack });
      if ((await git(["cat-file", "-t", operation.commit])).out.toString().trim() !== "commit") throw new DeliveryError("changed");
      await git(["update-ref", copiedTask, operation.commit]);
    }
    const resolve = async (value: string) => (await git(["rev-parse", "--verify", value])).out.toString().trim();
    const ancestor = async (older: string, newer: string) => (await git(["merge-base", "--is-ancestor", older, newer], { permitted: [1] })).code === 0;
    const base = await resolve(copiedMain);
    if (!await ancestor(operation.commit, copiedTask)) throw new DeliveryError("changed");
    let head = operation.commit;
    if (!await ancestor(base, head)) {
      let previous = run.previous;
      for (const candidate of run.previous_publishes ?? []) {
        if (previous?.source === candidate.commit) break;
        if (!await ancestor(candidate.commit, head)) continue;
        const pull = await provider.pull(candidate.pull, signal);
        if (!matches(pull, candidate.branch, candidate.head)) throw new DeliveryError("changed");
        if (pull.merged && ProjectOperationCommit.safeParse(pull.merge_commit_sha).success && await ancestor(pull.merge_commit_sha!, base)) {
          previous = { source: candidate.commit, main: pull.merge_commit_sha! };
          break;
        }
      }
      if (!previous || previous.source === head || !await ancestor(previous.source, head) || !await ancestor(previous.main, base)) {
        throw new DeliveryError("changed");
      }
      const { out: patch } = await git(["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", previous.source, head, "--"]);
      if (!patch.length) throw new DeliveryError("changed");
      await git(["checkout", "--quiet", "--detach", base]);
      try { await git(["apply", "--3way", "--index", "-"], { input: patch }); }
      catch { throw new DeliveryError("conflict"); }
      const tree = (await git(["write-tree"])).out.toString().trim();
      if (tree === await resolve(base + "^{tree}")) throw new DeliveryError("changed");
      const date = (await git(["show", "-s", "--format=%cI", head])).out.toString().trim();
      const identity = { GIT_AUTHOR_NAME: entry.name, GIT_COMMITTER_NAME: entry.name, GIT_AUTHOR_EMAIL: entry.email,
        GIT_COMMITTER_EMAIL: entry.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      head = (await git(["commit-tree", tree, "-p", base, "-m", "Lumio task delivery " + operation.commit], { auth: identity })).out.toString().trim();
    } else if (head === base || await resolve(head + "^{tree}") === await resolve(base + "^{tree}")) throw new DeliveryError("changed");

    const branch = "lumio/pr/" + run.context.task + "/" + operation.commit;
    const target = ref(branch);
    const remote = await remoteHead(target);
    if (remote && remote !== head || await remoteHead(mainRef) !== base) throw new DeliveryError("changed");
    if (!remote) {
      authorize();
      try { await git(["push", "--quiet", "--force-with-lease=" + target + ":", "--", provider.remote, head + ":" + target], { auth: provider.auth }); }
      catch { if (await remoteHead(target).catch(() => undefined) !== head) throw new DeliveryError("unknown"); }
    }
    let pull = await provider.find(branch, entry.main, signal);
    if (!pull) {
      authorize();
      try { pull = await provider.create(branch, entry.main, operation.title, operation.body, signal); }
      catch (cause) {
        pull = await provider.find(branch, entry.main, signal);
        if (!pull) throw cause;
      }
    }
    if (!matches(pull, branch, head) || pull.state !== "open" && !pull.merged) throw new DeliveryError("changed");
    return { kind: "publish", delivery: spec.id, commit: operation.commit, head, base, branch, pull: pull.number,
      url: "https://github.com/" + repo + "/pull/" + pull.number };
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** Stable per-project entry identities reconstructed independently by Hub and device. */
export function hubProjectEntries(project: string, repository: string, checkout: string, main: string) {
  const entry = (kind: "commit" | "publish" | "check"): ProjectOperationRegistration => {
    const version = createHash("sha256").update(JSON.stringify(["hub-git-v1", project, repository, checkout, main, kind])).digest("hex");
    return ProjectOperationRegistration.parse({ kind, repository, entry: "hub-" + kind + "-" + version.slice(0, 16), entry_version: version,
      ready: true, hub_delivery: true, ...(kind === "publish" ? { main } : {}) });
  };
  return { commit: entry("commit"), publish: entry("publish"), check: entry("check") };
}

export async function deliveryCheckArchive(repository: string, branch: string, expected: string, provider: DeliveryProvider,
  env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Buffer> {
  githubRepository(repository);
  const root = await mkdtemp(join(tmpdir(), "lumio-check-export-"));
  try {
    const git = deliveryGitIn(root, { PATH: env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0" }, () => {}, signal);
    await git(["init", "--quiet"]);
    await git(["fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", provider.remote,
      "refs/heads/" + branch + ":refs/check/source"], { auth: provider.auth });
    if ((await git(["rev-parse", "--verify", "refs/check/source"])).out.toString().trim() !== expected) throw new DeliveryError("changed");
    return (await git(["archive", "--format=tar", expected])).out;
  } finally { await rm(root, { recursive: true, force: true }); }
}
