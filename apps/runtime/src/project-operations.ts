import { HubDeliveryDevice } from "./hub-delivery-device.ts";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { ApiError, ProjectCheckArchive, ProjectGitHubCredential, ProjectOperationEntries, ProjectOperationRegistration, ProjectOperationStartResult,
  type ProjectDeliveryDeviceProbe, type ProjectDeliveryDeviceReport, type ProjectOperationEntry, type JobSpec, type JobResult, ProjectOperationResult, type ProjectOperationRun } from "@lumio/schema";
import { isolatedEnvironment, sandboxCommand } from "./native/isolation.ts";
import { prepareProjectWorktree } from "./project-worktree.ts";
import type { Queue } from "./queue.ts";
import { text as msg } from "./messages.ts";
import { deliverProjectGit, deliveryGitAuth, DeliveryError, githubDelivery, githubRepository } from "./project-delivery.ts";

type LocalEntry = ProjectOperationEntry;
interface RegisteredEntry { local: LocalEntry; public: ProjectOperationRegistration }
const maxFileBytes = 64 * 1024 * 1024;

class ProjectOperationFailure extends Error {
  constructor(readonly reason: "unavailable" | "changed" | "unsafe_file" | "git" | "check" | "deploy" | "unknown") {
    super(reason);
  }
}

async function requireDeliveryResponse(response: Response) {
  if (response.ok) return;
  const body = ApiError.safeParse(await response.json().catch(() => null));
  const reason = body.success ? body.data.error.reason : undefined;
  for (const kind of ["changed", "conflict", "refused", "unknown"] as const) {
    if (reason === "delivery-" + kind) throw new DeliveryError(kind);
  }
  throw new DeliveryError(response.status === 409 ? "changed" : response.status === 403 ? "refused" : "unknown");
}

function secureFile(file: string, executable = false): Buffer {
  const original = lstatSync(file);
  if (!original.isFile() || realpathSync(file) !== file || (original.mode & 0o022) || (executable && !(original.mode & 0o111))) {
    throw new ProjectOperationFailure("unavailable");
  }
  return readFileSync(file);
}

function registration(entry: LocalEntry): ProjectOperationRegistration {
  const { kind, repository, entry: name } = entry;
  const hash = createHash("sha256").update(JSON.stringify(entry));
  if (kind === "deploy") {
    hash.update(secureFile(entry.command, true));
    for (const file of entry.version_files) hash.update(secureFile(file));
  } else if (kind === "check") {
    const bun = lstatSync(entry.bun);
    if (!bun.isFile() || !(bun.mode & 0o111)) throw new ProjectOperationFailure("unavailable");
  } else if (kind === "publish") githubRepository(repository);
  return ProjectOperationRegistration.parse({
    kind, repository, entry: name, entry_version: hash.digest("hex"), ready: true,
    ...(kind === "deploy" ? { target: entry.target } : {}),
    ...(kind === "publish" ? { main: entry.main } : {}),
    ...((kind === "publish" || kind === "check") && entry.github_app ? { github_app: true } : {}),
  });
}

function readRegistry(file: string): RegisteredEntry[] {
  if (!isAbsolute(file)) throw new ProjectOperationFailure("unavailable");
  const entries = ProjectOperationEntries.parse(JSON.parse(secureFile(file).toString("utf8")));
  const keys = new Set(entries.map(entry => entry.entry));
  const kinds = new Set(entries.map(entry => entry.kind));
  if (keys.size !== entries.length || kinds.size > 1 && (kinds.has("commit") || kinds.has("publish"))) {
    throw new ProjectOperationFailure("unavailable");
  }
  return entries.map(local => ({ local, public: registration(local) }));
}

function cloneGitEnv(home: string, env: NodeJS.ProcessEnv) {
  return { PATH: env.PATH, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" };
}

function createGit(cwd: string, env: NodeJS.ProcessEnv, index?: string) {
  const git = Bun.which("git", { PATH: env.PATH ?? "" });
  if (!git) throw new ProjectOperationFailure("unavailable");
  return (args: string[], stdin?: Uint8Array) => {
    const result = Bun.spawnSync([git, "-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "commit.gpgSign=false", ...args], {
      stdin: stdin ?? "ignore", stdout: "pipe", stderr: "ignore", env: { ...env, ...(index ? { GIT_INDEX_FILE: index } : {}) }, timeout: 20_000, maxBuffer: maxFileBytes,
    });
    if (!result.success) throw new ProjectOperationFailure("git");
    return result.stdout;
  };
}

function remoteKey(value: string): string | undefined {
  const scp = /^git@([a-z0-9.-]+):([^#?]+)$/i.exec(value);
  const parsed = URL.parse(scp ? `ssh://git@${scp[1]}/${scp[2]}` : value);
  if (!parsed || !["https:", "ssh:"].includes(parsed.protocol) || parsed.password || parsed.search || parsed.hash
    || (parsed.username && (parsed.protocol !== "ssh:" || parsed.username !== "git"))) return;
  const repo = parsed.pathname.endsWith("/") ? parsed.pathname.slice(0, -1) : parsed.pathname;
  return `${parsed.host}${repo.endsWith(".git") ? repo.slice(0, -4) : repo}`;
}

function verifyCheckout(entry: LocalEntry, env: NodeJS.ProcessEnv) {
  const root = realpathSync(entry.checkout);
  // Dedicated delivery only trusts the exact checkout from its local registry.
  if (entry.kind === "publish" && (root !== entry.checkout || root.endsWith("/*"))) throw new ProjectOperationFailure("changed");
  const git = createGit(root, env);
  const scope = entry.kind === "publish" ? ["-c", "safe.directory=" + root] : [];
  const origin = remoteKey(git([...scope, "config", "--local", "--get", "remote.origin.url"]).toString().trim());
  if (!origin || origin !== remoteKey(entry.repository) || realpathSync(git([...scope, "rev-parse", "--show-toplevel"]).toString().trim()) !== root) {
    throw new ProjectOperationFailure("changed");
  }
  return root;
}

function readCandidate(workspace: string, relative: string): { mode: string; bytes: Buffer } | undefined {
  const parts = relative.split("/");
  let current = workspace;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    if (!existsSync(current)) return;
    if (!lstatSync(current).isDirectory()) throw new ProjectOperationFailure("unsafe_file");
  }
  const file = join(current, parts.at(-1)!);
  if (!existsSync(file)) {
    try { lstatSync(file); } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
      throw cause;
    }
  }
  const meta = lstatSync(file);
  if (meta.isSymbolicLink()) return { mode: "120000", bytes: readlinkSync(file, { encoding: "buffer" }) };
  if (!meta.isFile() || meta.size > maxFileBytes || meta.nlink !== 1) throw new ProjectOperationFailure("unsafe_file");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== meta.dev || actual.ino !== meta.ino || actual.nlink !== 1
      || realpathSync(dirname(file)) !== dirname(file)) throw new ProjectOperationFailure("unsafe_file");
    const bytes = Buffer.alloc(meta.size + 1);
    if (actual.size !== meta.size || readSync(fd, bytes, 0, bytes.length, 0) !== meta.size) throw new ProjectOperationFailure("unsafe_file");
    return { mode: meta.mode & 0o100 ? "100755" : "100644", bytes: bytes.subarray(0, meta.size) };
  } finally { closeSync(fd); }
}

/** Snapshot only requested paths and preserve the caller's other staged entries. */
export function commitProjectPaths(workspace: string, branch: string, request: Extract<ProjectOperationRun["request"]["operation"], { kind: "commit" }>,
  env: NodeJS.ProcessEnv, identity: { name: string; email: string }): string {
  const git = createGit(workspace, env);
  const ref = `refs/heads/${branch}`;
  const read = (args: string[]) => git(args).toString().trim();
  const sameHead = () => read(["symbolic-ref", "HEAD"]) === ref && read(["rev-parse", "HEAD"]) === request.expected_head;
  if (!sameHead()) throw new ProjectOperationFailure("changed");
  const index = read(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const lockPath = index + ".lock";
  const temporary = mkdtempSync(join(dirname(index), "lumio-operation-index-"));
  let lock: number | undefined;
  let ownsLock = false;
  try {
    lock = openSync(lockPath, "wx", 0o600);
    ownsLock = true;
    if (!sameHead()) throw new ProjectOperationFailure("changed");
    const snapshot = createGit(workspace, env, join(temporary, "commit"));
    const stagedPath = join(temporary, "staged");
    const staged = createGit(workspace, env, stagedPath);
    snapshot(["read-tree", request.expected_head]);
    if (existsSync(index)) copyFileSync(index, stagedPath);
    else staged(["read-tree", request.expected_head]);
    let total = 0;
    for (const relative of request.paths) {
      const candidate = readCandidate(workspace, relative);
      if (!candidate) {
        const remove = ["update-index", "--force-remove", "--", relative];
        snapshot(remove);
        staged(remove);
        continue;
      }
      total += candidate.bytes.length;
      if (total > maxFileBytes) throw new ProjectOperationFailure("unsafe_file");
      const hash = git(["hash-object", "-w", "--stdin", "--no-filters"], candidate.bytes).toString().trim();
      const update = ["update-index", "--add", "--cacheinfo", `${candidate.mode},${hash},${relative}`];
      snapshot(update);
      staged(update);
    }
    const tree = snapshot(["write-tree"]).toString().trim();
    if (tree === read(["rev-parse", `${request.expected_head}^{tree}`])) throw new ProjectOperationFailure("changed");
    const next = git(["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`,
      "commit-tree", tree, "-p", request.expected_head, "-F", "-"], Buffer.from(request.message + "\n")).toString().trim();
    writeFileSync(lock, readFileSync(stagedPath));
    fsyncSync(lock);
    closeSync(lock);
    lock = undefined;
    if (!sameHead()) throw new ProjectOperationFailure("changed");
    git(["update-ref", ref, next, request.expected_head]);
    try {
      renameSync(lockPath, index);
      ownsLock = false;
    } catch (cause) {
      try { git(["update-ref", ref, request.expected_head, next]); }
      catch { throw new ProjectOperationFailure("unknown"); }
      throw cause;
    }
    return next;
  } finally {
    if (lock !== undefined) closeSync(lock);
    if (ownsLock) rmSync(lockPath, { force: true });
    rmSync(temporary, { recursive: true, force: true });
  }
}

type Launch = (child: ChildProcess) => void;
type HealthFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
async function runProgram(argv: string[], cwd: string, env: NodeJS.ProcessEnv, launch: Launch, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: "ignore" });
  launch(child);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  signal.throwIfAborted();
  return { code };
}

export class RuntimeProjectOperations {
  private constructor(private readonly file: string | undefined, private readonly legacy: RegisteredEntry[], private readonly hubDevice: HubDeliveryDevice,
    private readonly env: NodeJS.ProcessEnv, private readonly stateDir: string, private readonly send: (path: string, body: unknown) => Promise<Response>, private readonly healthFetch: HealthFetch) {}

  static open(file: string | undefined, env: NodeJS.ProcessEnv, state: string, send: (path: string, body: unknown) => Promise<Response>, healthFetch: HealthFetch = fetch) {
    if (!file && !Bun.which("git", { PATH: env.PATH ?? "" })) return;
    const entries = file ? readRegistry(file) : [];
    if (entries.some(entry => entry.local.kind === "publish" && !entry.local.github_app) && !env.LUMIO_PROJECT_GITHUB_TOKEN?.trim()) {
      throw new ProjectOperationFailure("unavailable");
    }
    return new RuntimeProjectOperations(file, entries, new HubDeliveryDevice(state, env), env, state, send, healthFetch);
  }

  get dedicated() { return this.legacy.length > 0 && this.legacy.every(entry => entry.local.kind !== "commit"); }
  get entries() { return [...this.legacy, ...(this.dedicated ? [] : this.hubDevice.entries())]; }
  private registered() { return [...(this.file ? readRegistry(this.file) : []), ...(this.dedicated ? [] : this.hubDevice.entries())]; }

  probe(probe: ProjectDeliveryDeviceProbe): ProjectDeliveryDeviceReport["result"] {
    if (!Bun.which("git", { PATH: this.env.PATH ?? "" })) return "missing-git";
    let local: LocalEntry | undefined;
    try {
      if (probe.prepare && !this.dedicated) {
        const candidate = this.hubDevice.candidate(probe);
        if (!candidate) return probe.role === "check" ? "check-unavailable" : "entry-changed";
        local = candidate.local;
      } else local = this.registered().find(({ public: value }) => value.kind === probe.role && value.repository === probe.repository
        && value.entry === probe.entry && value.entry_version === probe.entry_version)?.local;
      if (!local || (local.kind === "publish" || local.kind === "check") && !local.github_app && !probe.prepare) return "entry-changed";
    } catch { return "entry-changed"; }
    try {
      const env = cloneGitEnv(this.stateDir, this.env);
      const checkout = verifyCheckout(local, env);
      if (probe.workdir && realpathSync(this.hubDevice.checkout(probe.workdir)) !== checkout) return "repository-mismatch";
      const git = createGit(checkout, env);
      git([...(local.kind === "publish" ? ["-c", "safe.directory=" + checkout] : []), "for-each-ref",
        "--count=1", "--format=%(objectname)", "refs/heads/lumio/"]);
      if (local.kind === "check" && !probe.prepare) {
        if (process.platform !== "darwin") return "check-unavailable";
        const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lumio-delivery-probe-")));
        try {
          const executable = realpathSync(local.bun);
          const bun = Bun.spawnSync([...sandboxCommand(scratch, executable), "--version"],
            { env: isolatedEnvironment(scratch, scratch, executable, this.env), cwd: scratch, stderr: "ignore", timeout: 3000 });
          if (!bun.success || bun.stdout.toString().trim() !== Bun.version) return "check-unavailable";
        } finally { rmSync(scratch, { recursive: true, force: true }); }
      }
      if (probe.prepare) {
        if (this.dedicated || !probe.workdir || checkout !== this.hubDevice.checkout(probe.workdir)) return "checkout-unavailable";
        this.hubDevice.remember(probe, this.legacy.length);
      }
      return "ready";
    } catch (cause) {
      return cause instanceof ProjectOperationFailure && cause.reason === "changed" ? "repository-mismatch" : "checkout-unavailable";
    }
  }

  async execute(spec: JobSpec, run: ProjectOperationRun, queue: Pick<Queue, "jobs">, launch: Launch, signal: AbortSignal): Promise<ProjectOperationResult> {
    const recorded = this.registered().find(candidate => JSON.stringify(candidate.public) === JSON.stringify(run.registration));
    const kind = run.request.operation.kind === "merge" ? "publish" : run.request.operation.kind;
    if (!recorded || recorded.local.kind !== kind || recorded.local.repository !== run.context.repository
      || run.branch !== `lumio/${run.context.task}`) throw new ProjectOperationFailure("changed");
    const lease = { job: spec.id, lease: spec.lease };
    const response = await this.send("/v2/runtime/project-operations/start", lease);
    if (!response.ok) throw new ProjectOperationFailure("unavailable");
    const start = ProjectOperationStartResult.parse(await response.json());
    if (Boolean(start.github_credential) !== Boolean(recorded.public.github_app)) throw new ProjectOperationFailure("changed");
    signal.throwIfAborted();

    const entry = recorded.local, operation = run.request.operation;
    const gitEnv = cloneGitEnv(this.stateDir, this.env);
    const checkout = verifyCheckout(entry, gitEnv);
    const credential = async () => {
      const response = await this.send("/v2/runtime/project-operations/github-credential", lease);
      if (!response.ok) throw new ProjectOperationFailure("unavailable");
      const value = ProjectGitHubCredential.parse(await response.json());
      if (Date.parse(value.expires_at) <= Date.now()) throw new ProjectOperationFailure("unavailable");
      signal.throwIfAborted();
      return value.token;
    };
    if (entry.kind === "publish" && recorded.public.hub_delivery) {
      let pack: string | undefined;
      if (operation.kind === "publish") {
        const git = createGit(checkout, gitEnv);
        git(["merge-base", "--is-ancestor", operation.commit, "refs/heads/" + run.branch]);
        const base = git(["merge-base", "refs/remotes/origin/" + entry.main, operation.commit]).toString().trim();
        const bytes = git(["pack-objects", "--stdout", "--revs", "--threads=1", "--no-reuse-delta", "--no-reuse-object"],
          Buffer.from(operation.commit + "\n^" + base + "\n"));
        if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new ProjectOperationFailure("unavailable");
        pack = bytes.toString("base64");
      }
      const response = await this.send("/v2/runtime/project-operations/hub-delivery", { ...lease, ...(pack ? { pack } : {}) });
      await requireDeliveryResponse(response);
      return ProjectOperationResult.parse(await response.json());
    }
    if (entry.kind === "publish") {
      const token = entry.github_app ? await credential() : this.env.LUMIO_PROJECT_GITHUB_TOKEN?.trim();
      if (!token) throw new ProjectOperationFailure("unavailable");
      return deliverProjectGit(entry, checkout, spec, run, this.env, githubDelivery(entry.repository, token, this.healthFetch), launch, signal);
    }
    if (entry.kind === "commit" && operation.kind === "commit") {
      const parent = queue.jobs().find(job => job.spec.id === run.context.job && job.state === "running");
      const worktree = parent?.spec.worktree;
      if (parent?.spec.runtime !== spec.runtime || !worktree || worktree.task !== run.context.task || worktree.project !== run.context.project
        || parent?.spec.run.kind !== "agent" || parent.spec.run.permissions?.access === "read"
        || parent.spec.run.permissions?.access === "full" || parent.spec.run.permissions?.git) throw new ProjectOperationFailure("changed");
      const bound = await prepareProjectWorktree(this.stateDir, checkout, { ...worktree, reuse: true }, gitEnv);
      if (bound.branch !== run.branch || !queue.jobs().some(job => job.spec.id === run.context.job && job.state === "running")) throw new ProjectOperationFailure("changed");
      return { kind: "commit", commit: commitProjectPaths(bound.path, bound.branch, operation, gitEnv, entry) };
    }
    if (entry.kind === "check" && operation.kind === "check") {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "lumio-project-check-")));
      try {
        let repo = createGit(checkout, gitEnv);
        const deliveryRef = run.check_delivery ? "refs/remotes/origin/" + run.check_delivery : undefined;
        let archiveBytes: Buffer | undefined;
        if (deliveryRef && recorded.public.hub_delivery) {
          const response = await this.send("/v2/runtime/project-operations/hub-delivery", lease);
          await requireDeliveryResponse(response);
          const verified = ProjectCheckArchive.parse(await response.json());
          if (verified.commit !== operation.commit) throw new ProjectOperationFailure("changed");
          archiveBytes = Buffer.from(verified.archive, "base64");
        }
        const readToken = recorded.public.hub_delivery ? undefined : deliveryRef && entry.github_app ? await credential() : this.env.LUMIO_PROJECT_GITHUB_READ_TOKEN?.trim();
        if (deliveryRef && readToken) {
          const download = createGit(root, { ...gitEnv, ...deliveryGitAuth(readToken) });
          download(["init", "--quiet"]);
          download(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--",
            "https://github.com/" + githubRepository(entry.repository) + ".git", "refs/heads/" + run.check_delivery + ":" + deliveryRef]);
          repo = createGit(root, gitEnv);
        }
        const known = archiveBytes ? true : run.check_delivery
          ? repo(["rev-parse", "--verify", deliveryRef!]).toString().trim() === operation.commit
          : ["refs/heads/" + run.branch, "refs/remotes/origin/main"].some(ref => {
          try { repo(["merge-base", "--is-ancestor", operation.commit, ref]); return true; }
          catch { return false; }
        });
        if (!known) throw new ProjectOperationFailure("changed");
        const source = join(root, "source"), home = join(root, "home");
        mkdirSync(source);
        mkdirSync(home);
        const archive = Bun.spawnSync(["tar", "-xf", "-", "-C", source], {
          stdin: Uint8Array.from(archiveBytes ?? repo(["archive", "--format=tar", operation.commit])), stdout: "ignore", stderr: "ignore", env: gitEnv, timeout: 20_000,
        });
        if (!archive.success) throw new ProjectOperationFailure("check");
        const executable = entry.github_app ? realpathSync(entry.bun) : entry.bun;
        const command = entry.github_app ? sandboxCommand(root, executable) : [executable];
        const paths = entry.github_app ? isolatedEnvironment(root, home, executable, this.env) : { PATH: this.env.PATH };
        const env = { ...paths, HOME: home, TMPDIR: root, XDG_CONFIG_HOME: join(home, ".config") };
        const install = await runProgram([...command, "install", "--frozen-lockfile"], source, env, launch, signal);
        if (install.code !== 0) return { kind: "check", commit: operation.commit, outcome: "failed" };
        const checked = await runProgram([...command, "run", "check"], source, env, launch, signal);
        return { kind: "check", commit: operation.commit, outcome: checked.code === 0 ? "passed" : "failed" };
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
    if (entry.kind === "deploy" && operation.kind === "deploy" && run.approval && operation.target === entry.target) {
      // The trusted wrapper owns signing and remote access and receives only the approved commit.
      const env = Object.fromEntries(Object.entries(this.env).filter(([key]) => !key.startsWith("LUMIO_PROJECT_GITHUB_")
        && !["LUMIO_TOKEN", "LUMIO_HUB_URL", "LUMIO_PROJECT_OPERATIONS_FILE"].includes(key)));
      const deployed = await runProgram([entry.command, operation.commit], checkout, env, launch, signal);
      if (deployed.code !== 0) throw new ProjectOperationFailure("deploy");
      try {
        const response = await this.healthFetch(entry.health, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
        const body = response.ok ? await response.json() as { ok?: unknown; version?: unknown } : undefined;
        if (body?.ok === true && typeof body.version === "string" && body.version.endsWith(`.mio.${operation.commit.slice(0, 7)}`)) {
          return { kind: "deploy", commit: operation.commit, target: operation.target, running_version: body.version };
        }
      } catch { /* Report a missing confirmation without re-running the deployment. */ }
      throw new ProjectOperationFailure("unknown");
    }
    throw new ProjectOperationFailure("unavailable");
  }
}

export function projectOperationFailure(cause: unknown): { error: string; unknown: boolean; delivery?: JobResult["project_delivery_problem"] } {
  if (cause instanceof DeliveryError) return { error: msg(`project-operation.delivery-${cause.reason}`), unknown: cause.reason === "unknown",
    delivery: `delivery-${cause.reason}` };
  const reason = cause instanceof ProjectOperationFailure ? cause.reason : "unavailable";
  return { error: msg(`project-operation.${reason}`), unknown: reason === "unknown" };
}
