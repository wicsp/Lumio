import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportCommit, fetchMioMain, mioActivation, mioPeakKiB, mioSsh, mioUpdatePlatforms } from "./deploy-mio.ts";

test("Mio deployment uses the configured alias, pinned host keys and no agent forwarding", () => {
  expect(mioSsh()).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ForwardAgent=no", "-o", "ConnectTimeout=10", "mio"]);
  expect(mioSsh("192.0.2.20").slice(-3)).toEqual(["-o", "HostName=192.0.2.20", "mio"]);
  expect(() => mioSsh("example.org -o ProxyCommand=example")).toThrow("Invalid LUMIO_MIO_SSH_HOSTNAME");
});

test("Mio exports the complete commit when called from the scripts directory", async () => {
  const destination = mkdtempSync(join(tmpdir(), "lumio-mio-test-"));
  try {
    exportCommit(import.meta.dir, "HEAD", destination);
    expect((await Bun.file(join(destination, "package.json")).json()).name).toBe("lumio");
    expect(await Bun.file(join(destination, "apps/cli/src/build-binary.ts")).exists()).toBe(true);
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});

test("Mio publishes its Linux x64 binary and adds platforms for managed Runtimes", () => {
  const runtime = { protocol_version: 2, name: "synthetic", engines: [], tags: [], max_concurrent: 1,
    version: "0.2.2", features: ["self_update"], install: "managed" };
  expect(mioUpdatePlatforms([])).toEqual(["darwin-arm64", "linux-x64"]);
  expect(mioUpdatePlatforms([{ ...runtime, platform: "linux-x64" }, { ...runtime, platform: "linux-arm64", install: "external" }]))
    .toEqual(["darwin-arm64", "linux-x64"]);
  expect(mioUpdatePlatforms([{ ...runtime, platform: "linux-arm64" }, { ...runtime, platform: "linux-arm64" }]))
    .toEqual(["darwin-arm64", "linux-x64", "linux-arm64"]);
});


test("a pinned Mio deployment identifies branch movement between approval and build", () => {
  const temp = mkdtempSync(join(tmpdir(), "lumio-mio-main-"));
  const source = join(temp, "source"), checkout = join(temp, "checkout");
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    git(temp, "init", "-b", "main", source);
    git(source, "commit", "--allow-empty", "-m", "Approved fixture");
    const approved = git(source, "rev-parse", "HEAD");
    git(temp, "clone", source, checkout);
    expect(fetchMioMain(checkout, approved)).toBe(approved);
    expect(() => fetchMioMain(checkout, approved.slice(0, 7))).toThrow("full lowercase Git commit ID");
    git(source, "commit", "--allow-empty", "-m", "New fixture");
    const current = git(source, "rev-parse", "HEAD");
    expect(() => fetchMioMain(checkout, approved)).toThrow(`Approved main: ${approved}. Current main: ${current}.`);
    expect(fetchMioMain(checkout)).toBe(current);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("Mio budgets the largest live set and retires only staged copies before each new phase", () => {
  expect(mioPeakKiB(500, 200, 100)).toBe(800);
  expect(mioPeakKiB(100, 500, 200)).toBe(1200);
  expect(mioPeakKiB(100, 200, 500)).toBe(1200);
  const script = mioActivation("1.0.0", "0".repeat(64), 1200);
  const steps = ['tar -xzf', 'rm -f -- "$stage/deploy.tar.gz"', 'nix-store --add-fixed', 'test -x "$binary"',
    'rm -f -- "$stage/lumio"', 'hub backup business', 'hub backup verify', 'cp -a "$stage/updates'];
  let prior = -1;
  for (const step of steps) {
    const index = script.indexOf(step);
    expect(index).toBeGreaterThan(prior);
    prior = index;
  }
});

test("Mio reserves non-root disk space before uploading and cleans an interrupted upload", () => {
  const temp = mkdtempSync(join(tmpdir(), "lumio-mio-space-"));
  try {
    const cmd = mioActivation("1.0.0", "0".repeat(64), 200).replace(
      "staging=/var/lib/lumio-mio-trial-staging",
      [
        "staging=$PWD",
        "systemctl() { echo Environment=LUMIO_PUBLIC_URL=https://example.invalid; }",
        "flock() { return 0; }",
        'df() { echo "disk 999999 0 $fake_avail 0% /"; }',
        "du() { if [ ! -e measured ]; then touch measured; echo 0; return 1; fi; echo 300; }",
      ].join("\n"),
    );
    expect(cmd).toContain("staging=$PWD");
    for (const [available, low] of [[512 * 1024 + 499, true], [512 * 1024 + 500, false]] as const) {
      // The fake unit has no ExecStart, so even the second run stops after the upload.
      const result = Bun.spawnSync(["sh", "-c", cmd], {
        cwd: temp, env: { PATH: process.env.PATH, fake_avail: String(available) }, stdin: Buffer.from("fixture"),
      });
      expect(result.success).toBe(false);
      expect(result.stderr.toString().includes("Insufficient space on Mio"), result.stderr.toString()).toBe(low);
      const stages = readdirSync(temp).filter(name => name.startsWith("deploy."));
      expect(stages.length).toBe(low ? 0 : 1);
      for (const stage of stages) expect(readdirSync(join(temp, stage))).toEqual([]);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("Mio rotation verifies the newest two, preserves pins and daily recovery points and skips foreign paths", () => {
  const temp = mkdtempSync(join(tmpdir(), "lumio-rotation-"));
  try {
    const script = readFileSync(join(import.meta.dir,"deploy-mio.sh"),"utf8").split("rotate_business_backups() (")[1]!.split("\n)\n")[0]!;
    const run = (mode: string, fail: string) => Bun.spawnSync(["bash","-c",`
      staging=$PWD stage="" loader=verify libs=x binary=x
      verify() { [[ "$7" != *"$fail"* ]]; }
      rotate_business_backups() (${script}
      )
      rotate_business_backups "$mode"
    `], {cwd: temp, env:{PATH:process.env.PATH,mode,fail}});
    for(let i=1;i<=16;i++) {
      const path = join(temp,"deploy."+String(i).padStart(8,"0"),"business");
      mkdirSync(join(path,"files"),{recursive:true});
      writeFileSync(join(path,"hub.sqlite"),"fixture");
      writeFileSync(join(path,"manifest.json"),JSON.stringify({schema_version:1,created:new Date(Date.UTC(2026,1,Math.min(i,10),i)).toISOString()}));
    }
    writeFileSync(join(temp,"deploy.00000001",".keep"),"");
    symlinkSync("deploy.00000002",join(temp,"deploy.abcdefgh"));
    const remain = () => readdirSync(temp).sort();
    expect(run("preview","never").success).toBe(true);
    expect(run("apply","00000015").success).toBe(false);
    expect(remain()).toHaveLength(17);
    expect(run("apply","never").success).toBe(true);
    expect(remain()).toEqual([1,4,5,6,7,8,9,12,13,14,15,16].map(i=>"deploy."+String(i).padStart(8,"0")).concat("deploy.abcdefgh"));
    expect(run("apply","never").success).toBe(true);
  } finally { rmSync(temp,{recursive:true,force:true}); }
});

test("Mio waits for consecutive idle samples, fails closed on read errors and bounds the drain", () => {
  const text = readFileSync(join(import.meta.dir,"deploy-mio.sh"),"utf8");
  const body = text.slice(text.indexOf("wait_idle()"), text.indexOf("verify_web()"));
  const run = (result: string) => Bun.spawnSync(["bash","-c",`
    set -eu
    n=0
    sleep() { :; }
    check_idle() { n=$((n+1)); ${result}; }
    ${body}
    wait_idle
    echo "$n"
  `]);
  expect(run("if (( n == 2 )); then return 75; fi").stdout.toString().trim()).toBe("4");
  expect(run("return 42").exitCode).toBe(42);
  expect(run("return 75").exitCode).toBe(1);
  expect(text.lastIndexOf("\nwait_idle\n")).toBeGreaterThan(text.indexOf("cp -a"));
  expect(text).not.toContain('restart "$hub" "$runtime" "$proxy"');
});

test("Hub-only Mio activation and rollback leave service, update index and all Runtime archives untouched", () => {
  const script = readFileSync(join(import.meta.dir, "deploy-mio.sh"), "utf8");
  const restart = script.slice(script.indexOf("restart_and_verify()"), script.indexOf("switch_link()"));
  const publish = script.slice(script.indexOf('if [[ -z "$retained_runtime" ]]; then\n  mkdir'), script.indexOf("# Rotate only"));
  for (const failed of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "lumio-update-retain-"));
    try {
      // No system paths or services: interception also exercises the rollback branch.
      const command = `
        set -euo pipefail
        stage=$PWD config=$PWD db=$PWD updates=$PWD/updates reserve=0
        hub=hub runtime=runtime proxy=proxy base=local public_url=public
        old_version=1.0.1 old_runtime=1.0.0 retained_runtime=1.0.0 version=1.0.2 old=old binary=new
        mkdir -p "$updates/1.0.0" "$updates/0.9.9"
        echo original > "$updates/versions.json"
        wait_idle() { :; }
        check_space() { :; }
        sleep() { :; }
        switch_link() { echo "$1" > "$config/$(basename "$2")"; }
        systemctl() { echo "$*" >> calls; }
        verify_web() { [[ "$2" != "$bad" ]]; }
        verify_runtime() { echo "heartbeat $2" >> calls; [[ "$2" = 1.0.0 ]]; }
        ${restart}
        ${publish}
      `;
      const result = Bun.spawnSync(["bash", "-c", command], { cwd: dir, env: { PATH: process.env.PATH, bad: failed ? "1.0.2" : "" } });
      expect(result.exitCode).toBe(failed ? 1 : 0);
      if (failed) expect(result.stderr.toString()).toContain("Verified rollback");
      const calls = readFileSync(join(dir, "calls"), "utf8");
      expect(calls).not.toContain("restart hub runtime");
      expect(calls).toContain("restart hub\n");
      expect(calls).toContain("heartbeat 1.0.0");
      expect(readFileSync(join(dir, "current-lumio"), "utf8").trim()).toBe(failed ? "old" : "new");
      expect(readFileSync(join(dir, "updates/versions.json"), "utf8")).toBe("original\n");
      expect(readdirSync(join(dir, "updates")).sort()).toEqual(["0.9.9", "1.0.0", "versions.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
