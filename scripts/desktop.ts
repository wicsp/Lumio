import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { iconPng } from "../apps/web/src/icons.ts";

const root = fileURLToPath(new URL("../apps/desktop/", import.meta.url));
const appName = "Lumio.app";
const legacyName = "Lumio Capture.app";
const identityName = "Lumio Capture Development";

function command(argv: string[], options: { quiet?: boolean; stdin?: Uint8Array; env?: NodeJS.ProcessEnv } = {}): string {
  const result = Bun.spawnSync(argv, {
    stdout: options.quiet ? "pipe" : "inherit",
    stderr: "pipe",
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  if (!result.success) throw new Error(`${argv[0]} failed: ${result.stderr.toString().trim() || result.exitCode}`);
  if (!options.quiet && result.stderr.length) process.stderr.write(result.stderr);
  return options.quiet ? result.stdout?.toString().trim() ?? "" : "";
}

function identity(): string | undefined {
  const desired = process.env.LUMIO_DESKTOP_SIGN_IDENTITY?.trim() || identityName;
  const identities = command(["security", "find-identity", "-v", "-p", "codesigning"], { quiet: true });
  const matching = [...identities.matchAll(/^\s*\d+\) ([0-9A-F]{40}) "(.+)"\s*$/gm)]
    .filter(match => match[1] === desired.toUpperCase() || match[2] === desired);
  if (matching.length > 1) throw new Error("Select one signing identity by setting LUMIO_DESKTOP_SIGN_IDENTITY to its certificate fingerprint.");
  return matching[0]?.[1];
}

function createIdentity(work: string) {
  if (identity()) { console.log("The desktop signing identity is already available."); return; }
  if (process.env.LUMIO_DESKTOP_SIGN_IDENTITY) throw new Error("Clear LUMIO_DESKTOP_SIGN_IDENTITY to create the default local identity.");
  const keychain = command(["security", "default-keychain", "-d", "user"], { quiet: true }).replace(/^"|"$/g, "");
  if (!keychain) throw new Error("A default user Keychain is required.");
  const config = join(work, "openssl.cnf"), key = join(work, "key.pem"), certificate = join(work, "cert.pem"), bundle = join(work, "identity.p12");
  const existing = command(["security", "find-identity", "-p", "codesigning"], { quiet: true });
  if (existing.includes(`"${identityName}"`)) {
    writeFileSync(certificate, command(["security", "find-certificate", "-c", identityName, "-p", keychain], { quiet: true }) + "\n", { mode: 0o600 });
  } else {
    writeFileSync(config, `[req]
distinguished_name = name
prompt = no
x509_extensions = code_signing
[name]
CN = ${identityName}
[code_signing]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
`, { mode: 0o600 });
    command(["/usr/bin/openssl", "req", "-new", "-x509", "-nodes", "-newkey", "rsa:3072", "-sha256", "-days", "3650",
      "-config", config, "-keyout", key, "-out", certificate], { quiet: true });
    chmodSync(key, 0o600);
    const password = randomBytes(32).toString("hex");
    command(["/usr/bin/openssl", "pkcs12", "-export", "-inkey", key, "-in", certificate, "-out", bundle, "-passout", "stdin"],
      { quiet: true, stdin: Buffer.from(password + "\n") });
    command(["security", "import", bundle, "-k", keychain, "-P", password, "-T", "/usr/bin/codesign"], { quiet: true });
    rmSync(key);
    rmSync(bundle);
  }
  command(["security", "add-trusted-cert", "-r", "trustRoot", "-p", "codeSign", "-k", keychain, certificate], { quiet: true });
  if (!identity()) throw new Error("The imported development certificate is not trusted for code signing.");
  console.log("Created the Lumio Capture Development signing identity.");
}

function swift(action: "build" | "test", scratch: string, extra: string[] = [], quiet = false) {
  return command(["swift", action, "--package-path", root, "--scratch-path", scratch, ...extra], { quiet });
}

function assembleIcon(work: string, contents: string) {
  const source = join(work, "Lumio.png"), iconset = join(work, "Lumio.iconset");
  const resources = join(contents, "Resources");
  mkdirSync(resources, { recursive: true });
  mkdirSync(iconset);
  writeFileSync(source, iconPng(824));
  command(["swift", join(import.meta.dir, "desktop-icon.swift"), source, iconset]);
  const name = command(["plutil", "-extract", "CFBundleIconFile", "raw", "-o", "-", join(root, "Info.plist")], { quiet: true });
  if (name !== "Lumio.icns") throw new Error("Expected Lumio.icns in Info.plist.");
  const path = join(resources, name);
  command(["iconutil", "-c", "icns", iconset, "-o", path]);
  return path;
}

function assemblePaperEditor(contents: string) {
  const editorDir = fileURLToPath(new URL("../apps/desktop/editor/", import.meta.url));
  const webNodeModules = fileURLToPath(new URL("../apps/web/node_modules", import.meta.url));
  const katexDir = join(webNodeModules, "katex", "dist");
  const target = join(contents, "Resources", "paper-editor");
  mkdirSync(target, { recursive: true });
  command(
    [
      process.execPath, "build",
      join(editorDir, "paper-editor.ts"),
      "--target=browser",
      "--minify",
      "--outfile", join(target, "paper-editor.js"),
    ],
    { env: { ...process.env, NODE_PATH: webNodeModules } }
  );
  command(
    [
      process.execPath, "build",
      join(editorDir, "discussion-view.ts"),
      "--target=browser",
      "--minify",
      "--outfile", join(target, "discussion-view.js"),
    ],
    { env: { ...process.env, NODE_PATH: webNodeModules } }
  );
  command(["cp", join(editorDir, "index.html"), join(target, "index.html")]);
  command(["cp", join(editorDir, "discussion.html"), join(target, "discussion.html")]);
  if (existsSync(join(katexDir, "katex.min.css"))) {
    command(["cp", join(katexDir, "katex.min.css"), join(target, "katex.min.css")]);
  }
  if (existsSync(join(katexDir, "fonts"))) {
    command(["ditto", join(katexDir, "fonts"), join(target, "fonts")]);
  }
}

function assemble(work: string, signing: string): string {
  const release = ["-c", "release"];
  swift("build", join(work, "swift"), release);
  const binaryDir = swift("build", join(work, "swift"), [...release, "--show-bin-path"], true);
  const app = join(work, appName), contents = join(app, "Contents");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  assembleIcon(work, contents);
  assemblePaperEditor(contents);
  command(["cp", join(root, "Info.plist"), join(contents, "Info.plist")]);
  command(["cp", join(binaryDir, "LumioCapture"), join(contents, "MacOS", "Lumio")]);
  const helper = join(contents, "MacOS", "lumio-register-github");
  command([process.execPath, "build", "--compile", join(import.meta.dir, "prepare-github-app.ts"), "--outfile", helper]);
  command(["codesign", "--force", "--timestamp=none", "--sign", signing, helper]);
  command(["codesign", "--force", "--timestamp=none", "--options", "runtime", "--entitlements", join(root, "Entitlements.plist"), "--sign", signing, app]);
  verify(app);
  return app;
}

function verify(app: string) {
  command(["codesign", "--verify", "--strict", "--deep", '-R=identifier "io.lumio.capture"', app]);
}

function installedPids(target: string) {
  const name = target.endsWith("/" + legacyName) ? "LumioCapture" : "Lumio";
  const search = Bun.spawnSync(["pgrep", "-U", String(process.getuid!()), "-x", name]);
  if (search.exitCode !== 0 && search.exitCode !== 1) throw new Error("Could not check whether Lumio is running.");
  const binary = join(target, "Contents/MacOS", name);
  const matches = search.stdout.toString().trim().split("\n").filter(value => /^\d+$/.test(value));
  return matches.filter(pid => {
    const current = Bun.spawnSync(["ps", "-ww", "-p", pid, "-o", "comm="]);
    return current.success && current.stdout.toString().trim() === binary;
  });
}

async function stopInstalled(target: string) {
  for (const pid of installedPids(target)) {
    const running = () => installedPids(target).includes(pid);
    try { process.kill(Number(pid), "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    for (let attempt = 0; attempt < 30 && running(); attempt++) await Bun.sleep(100);
    if (running()) throw new Error("Could not stop the installed Lumio.");
  }
}

// LaunchServices can route an ordinary reopen to the exiting process (-609).
// Only open the freshly verified bundle and confirm it stayed alive before discarding the backup.
export async function startInstalled(target: string, running = () => installedPids(target).length > 0,
  launch = () => command(["/usr/bin/open", "-g", "-n", target]), wait: (ms: number) => Promise<unknown> = Bun.sleep) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!running()) {
      try { launch(); }
      catch (error) {
        if (!(error instanceof Error && error.message.includes("-609"))) throw error;
        lastError = error;
      }
    }
    for (let check = 0; check < 15 && !running(); check++) await wait(100);
    if (running()) {
      await wait(600);
      if (running()) return;
    }
  }
  throw lastError ?? new Error("Installed Lumio did not stay running.");
}

const installedApp = {
  copy: (from: string, to: string) => { command(["ditto", from, to]); },
  verify,
  running: (path: string) => installedPids(path).length > 0,
  stop: stopInstalled,
  start: (path: string) => startInstalled(path),
};

export async function install(app: string, applications = join(homedir(), "Applications"), lifecycle = installedApp) {
  mkdirSync(applications, { recursive: true });
  const target = join(applications, appName), legacy = join(applications, legacyName);
  // Never replace a namesake app or follow an alias into another installation.
  const existing = [target, legacy].filter(path => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory()) throw new Error(`Unexpected application path: ${path}`);
    lifecycle.verify(path);
    return true;
  });
  const stage = mkdtempSync(join(applications, ".lumio-"));
  const next = join(stage, appName), previous = join(stage, "previous.app");
  let installed = false;
  try {
    lifecycle.copy(app, next);
    lifecycle.verify(next);
    const running = existing.filter(lifecycle.running);
    let activated = false;
    try {
      for (const path of existing) await lifecycle.stop(path);
      if (existing.includes(target)) renameSync(target, previous);
      renameSync(next, target);
      activated = true;
      await lifecycle.start(target);
      // Keep the old bundle in place until the new app has survived startup.
      if (existing.includes(legacy)) renameSync(legacy, join(stage, legacyName));
    } catch (error) {
      if (activated) {
        await lifecycle.stop(target);
        renameSync(target, next);
      }
      if (existsSync(previous)) renameSync(previous, target);
      for (const path of running) if (!lifecycle.running(path)) await lifecycle.start(path);
      throw error;
    }
    installed = true;
    console.log(`Installed ${target}`);
  } finally {
    // A failed rollback must never destroy the last working copy.
    if (installed || !existsSync(previous)) rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const [action, option, ...rest] = Bun.argv.slice(2);
  if (rest.length || !["check", "check-assets", "build", "create-identity"].includes(action ?? "") || (option && (action !== "build" || option !== "--install"))) {
    throw new Error("Usage: bun run scripts/desktop.ts check | check-assets | build [--install] | create-identity");
  }
  if (process.platform !== "darwin") {
    if (action === "check") { console.log("Desktop checks run on macOS."); return; }
    throw new Error("Desktop builds and signing run on macOS.");
  }
  const work = mkdtempSync(join(tmpdir(), "lumio-desktop-"));
  try {
    if (action === "check" || action === "check-assets") {
      const icon = assembleIcon(work, join(work, "Contents"));
      const decoded = join(work, "decoded.iconset");
      command(["iconutil", "-c", "iconset", icon, "-o", decoded]);
      for (const file of ["icon_16x16.png", "icon_512x512@2x.png"]) {
        if (!existsSync(join(decoded, file))) throw new Error(`Missing desktop icon size: ${file}`);
      }
      if (action === "check-assets") return;
      swift("build", join(work, "swift"));
      swift("test", join(work, "swift"));
    } else if (action === "create-identity") {
      createIdentity(work);
    } else {
      const signing = identity();
      if (!signing) throw new Error("Create a signing identity with bun run scripts/desktop.ts create-identity or set LUMIO_DESKTOP_SIGN_IDENTITY.");
      const app = assemble(work, signing);
      if (option === "--install") await install(app);
      else {
        const out = join(root, ".build", appName);
        mkdirSync(dirname(out), { recursive: true });
        rmSync(out, { recursive: true, force: true });
        command(["ditto", app, out]);
        verify(out);
        console.log(out);
      }
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (import.meta.main) {
  process.umask(0o077);
  try { await main(); }
  catch (error) { console.error(error instanceof Error ? error.message : "Desktop build failed"); process.exitCode = 1; }
}
