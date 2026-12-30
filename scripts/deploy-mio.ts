import { assertRuntimeUnchanged } from "./impact.ts";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildSigningKey, managedPlatforms, publishBuildUpdates } from "./build-updates.ts";
import type { RuntimePlatform } from "../packages/schema/src/index.ts";

function run(argv: string[], options: { cwd?: string; stdin?: Uint8Array | Bun.BunFile } = {}): string {
  const result = Bun.spawnSync(argv, options);
  if (!result.success) throw new Error(`${argv[0]} failed: ${result.stderr.toString().trim() || result.exitCode}`);
  return result.stdout.toString().trim();
}

export function mioSsh(hostname?: string): string[] {
  if (hostname && !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(hostname)) throw new Error("Invalid LUMIO_MIO_SSH_HOSTNAME");
  return ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no", "-o", "ConnectTimeout=10",
    ...(hostname ? ["-o", `HostName=${hostname}`] : []), "mio"];
}

export function exportCommit(directory: string, commit: string, destination: string) {
  // git archive from a subdirectory otherwise exports only that subtree.
  const root = run(["git", "rev-parse", "--show-toplevel"], { cwd: directory });
  const archive = Bun.spawnSync(["git", "archive", commit], { cwd: root });
  if (!archive.success) throw new Error("Could not export origin/main.");
  run(["tar", "-xf", "-", "-C", destination], { stdin: archive.stdout });
}

// The Hub binary is already built for Linux x64. Retain Mac support and add
// other platforms from managed registrations, including offline devices.
export function mioUpdatePlatforms(registrations: unknown[]): RuntimePlatform[] {
  return [...new Set<RuntimePlatform>(["darwin-arm64", "linux-x64", ...managedPlatforms(registrations)])];
}

const readManagedRegistrations = `bash -s <<'LUMIO_RUNTIME_REGISTRY'
set -euo pipefail
read -r loader flag libs _ < <(systemctl cat lumio-mio-trial.service | sed -n 's/^ExecStart=//p')
test "$flag" = --library-path
binary=$(readlink -f /etc/lumio-mio-trial/current-lumio)
BUN_BE_BUN=1 "$loader" --library-path "$libs" "$binary" -e '
  import { Database } from "bun:sqlite";
  using db = new Database("/var/lib/lumio-mio-trial/db/hub.sqlite", { readonly: true });
  db.exec("PRAGMA busy_timeout=5000");
  console.log(JSON.stringify(db.query("SELECT registration FROM runtimes").all().map(row => JSON.parse(row.registration))));
'
LUMIO_RUNTIME_REGISTRY`;

export function fetchMioMain(directory: string, expected?: string): string {
  if (expected !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected)) {
    throw new Error("Expected main must be a full lowercase Git commit ID.");
  }
  const git = (...args: string[]) => run(["git", ...args], { cwd: directory });
  git("fetch", "--no-write-fetch-head", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const current = git("rev-parse", "refs/remotes/origin/main");
  if (expected !== undefined && expected !== current) {
    throw new Error(`Mio deployment requires a new approval. Approved main: ${expected}. Current main: ${current}.`);
  }
  return current;
}

// KiB in use at each stage, excluding the business backup and reserve
// which deploy-mio.sh adds separately. Release the upload before importing
// into Nix, then release the extracted binary before copying updates.
export function mioPeakKiB(upload: number, binary: number, updates: number) {
  return Math.max(upload + binary + updates, 2 * binary + updates, binary + 2 * updates);
}

// Pass trusted script text as one shell argument, leaving stdin for the bundle.
export function mioActivation(version: string, digest: string, peakKiB: number, retainedRuntime?: string) {
  const script = readFileSync(join(import.meta.dir, "deploy-mio.sh"), "utf8");
  return ["bash", "-c", script, "deploy-mio", version, digest, String(peakKiB), retainedRuntime ?? ""]
    .map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
}

export async function deployMio(hubOnly: boolean, expectedMain?: string) {
  const commit = fetchMioMain(import.meta.dir, expectedMain);
  const ssh = mioSsh(process.env.LUMIO_MIO_SSH_HOSTNAME);
  const onlineVersion = run([...ssh, "curl -fsS --max-time 5 http://127.0.0.1:17420/health"]).trim();
  const base = /^\d+\.\d+\.\d+/.exec(JSON.parse(onlineVersion).version)?.[0];
  if (!base) throw new Error("Mio did not report a valid installed version.");
  const retained: string | undefined = hubOnly
    ? run([...ssh, "jq -er .current /var/lib/lumio-mio-trial/db/updates/versions.json"])
    : undefined;

  if (retained !== undefined) assertRuntimeUnchanged(retained, commit);
  const version = `${base}-dev.mio.${commit.slice(0, 7)}`;
  const work = mkdtempSync(join(tmpdir(), "lumio-mio-deploy."));
  const build = join(work, "source");
  try {
    run(["mkdir", build]);
    exportCommit(import.meta.dir, commit, build);
    const { packageManager } = JSON.parse(readFileSync(join(build, "package.json"), "utf8"));
    if (packageManager !== `bun@${Bun.version}`) throw new Error(`Use ${packageManager} to deploy this commit.`);
    console.log(`Building ${version} from origin/main.`);
    run([process.execPath, "install", "--frozen-lockfile"], { cwd: build });
    const candidate = join(work, "lumio");
    const compile = (platform: string, outfile: string) =>
      run([process.execPath, "run", "apps/cli/src/build-binary.ts", "--target", `bun-${platform}`, "--version", version, "--outfile", outfile, ...(retained ? ["--runtime-version", retained] : [])], { cwd: build });
    compile("linux-x64", candidate);
    fetchMioMain(import.meta.dir, commit);
    if (!hubOnly) {
      const platforms = mioUpdatePlatforms(JSON.parse(run([...ssh, readManagedRegistrations])));
      const signing = await buildSigningKey(join(homedir(), ".config/lumio/build-signing"));
      console.log(`Runtime build signing fingerprint: ${signing.fingerprint}`);
      await publishBuildUpdates({
        root: join(work, "updates"), build, version, commit, key: signing.privateKey, platforms,
        compile: async (platform, outfile) => {
          if (platform === "linux-x64") copyFileSync(candidate, outfile);
          else compile(platform, outfile);
        },
        run: async (argv) => { run(argv); },
      });
    }

    const bundle = join(work, "deploy.tar.gz");
    run(["tar", "-czf", bundle, "-C", work, "lumio", ...(hubOnly ? [] : ["updates"])]);
    const digest = run(["shasum", "-a", "256", bundle]).split(/\s+/, 1)[0]!;
    const kib = (path: string) => 4 * Math.max(1, Math.ceil(statSync(path).size / 4096));
    const updates = join(work, "updates");
    const updateKiB = hubOnly ? 0 : readdirSync(updates, { recursive: true })
      .reduce((total, path) => total + kib(join(updates, path.toString())), kib(updates));
    const peakKiB = mioPeakKiB(kib(bundle), kib(candidate), updateKiB);
    fetchMioMain(import.meta.dir, commit);
    console.log(run([...ssh, mioActivation(version, digest, peakKiB, retained)], { stdin: Bun.file(bundle) }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
