import { createPrivateKey, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { mioSsh } from "./deploy-mio.ts";

const validityMs = 30 * 60_000;
const permissions = { contents: "write", pull_requests: "write" } as const;
const ownerName = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const opaque = /^[a-z\d_-]{1,256}$/i;
const configPath = /^\/[\w./-]+$/;
const pageHeaders = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com; frame-ancestors 'none'; base-uri 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

type Fetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
type Credentials = { client: string; secret: string; slug: string; pem: string };
type Options = {
  owner: string;
  hub: string;
  save: (credentials: Credentials) => Promise<void>;
  fetcher?: Fetch;
  now?: () => number;
};

// This tool is operated by the deployer. GitHub presents the owner with the actual registration button.
export function registrationWizard(options: Options) {
  const hub = new URL(options.hub);
  if (hub.protocol !== "https:" || hub.username || hub.password || hub.pathname !== "/" || hub.search || hub.hash
    || !ownerName.test(options.owner)) throw Error("Expected a public HTTPS Hub origin and a GitHub account name.");
  const now = options.now ?? Date.now;
  const deadline = now() + validityMs;
  const path = "/prepare/" + randomBytes(24).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  let status: "ready" | "working" | "saved" | "failed" = "ready";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.origin !== server.url.origin || request.method !== "GET") return new Response(null, { status: 404 });
      if (url.pathname === "/result") {
        if (status === "saved") return page("GitHub App 已注册", "<p>部署配置已保存。回到 Lumio 的项目向导安装并授权这个仓库。</p>");
        if (status === "failed") return page("App 注册需要核对", "<p>部署方需要核对 App 是否已经创建，以及凭据是否已保存。在核对完成前，请保持 GitHub 的 App 注册状态。</p>", 502);
        return new Response(null, { status: 404 });
      }
      if (now() >= deadline) return page("注册链接已过期", "<p>请让部署方重新打开准备页面。</p>", 410);
      if (url.pathname === path && status === "ready") {
        const manifest = {
          url: hub.href, redirect_url: new URL(path + "/callback", server.url).href, callback_urls: [hub.href],
          hook_attributes: { url: hub.href, active: false }, public: false,
          default_permissions: permissions, default_events: [], request_oauth_on_install: false,
        };
        const action = new URL("https://github.com/settings/apps/new");
        action.searchParams.set("state", state);
        return page("注册 Lumio 的 GitHub App", '<p>请在 GitHub 使用 <strong>' + escape(options.owner)
          + '</strong>。你将在 GitHub 亲自命名并创建私有 App。创建后，再从 Lumio 选择要授权的仓库。</p>'
          + '<form method="post" action="' + escape(action.href) + '"><input type="hidden" name="manifest" value="'
          + escape(JSON.stringify(manifest)) + '"><button type="submit">前往 GitHub 注册</button></form>');
      }
      if (url.pathname !== path + "/callback") return new Response(null, { status: 404 });
      const queryState = url.searchParams.get("state") ?? "";
      const code = url.searchParams.get("code") ?? "";
      if (status !== "ready" || url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length !== 1
        || !opaque.test(code) || queryState.length !== state.length || !opaque.test(queryState)
        || !timingSafeEqual(Buffer.from(state), Buffer.from(queryState))) return new Response(null, { status: 403 });
      status = "working";
      try {
        const credentials = await convertManifest(code, options.owner, options.fetcher ?? fetch);
        await options.save(credentials);
        status = "saved";
      } catch {
        // GitHub responses and local write errors can include credentials. Only reflect the result.
        status = "failed";
      }
      return new Response(null, { status: 303, headers: { Location: "/result", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    },
  });
  return { server, url: new URL(path, server.url), result: () => status };
}

function escape(value: string) {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return value.replace(/[&<>"]/g, character => entities[character]!);
}

function page(title: string, content: string, status = 200) {
  return new Response(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font:1rem/1.6 system-ui,sans-serif;background:#f6f7f8;color:#16212f;margin:0;padding:2rem 1rem}main{max-width:36rem;margin:8vh auto;padding:2rem;background:#fff;border:1px solid #d9dfe6;border-radius:12px}h1{margin:0 0 1rem;font-size:1.65rem}button{padding:.6rem 1rem;background:#1649ac;color:white;border:0;border-radius:6px;font:inherit;cursor:pointer}</style>
<main><h1>${title}</h1>${content}</main></html>`, { status, headers: pageHeaders });
}

async function convertManifest(code: string, owner: string, fetcher: Fetch): Promise<Credentials> {
  const response = await fetcher("https://api.github.com/app-manifests/" + encodeURIComponent(code) + "/conversions", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw Error("GitHub did not convert the manifest.");
  const app = await response.json() as { owner?: { login?: unknown }; client_id?: unknown; client_secret?: unknown;
    slug?: unknown; pem?: unknown; public?: unknown; permissions?: Record<string, unknown>; events?: unknown };
  if (app.public !== false || typeof app.owner?.login !== "string" || app.owner.login.toLowerCase() !== owner.toLowerCase()
    || typeof app.client_id !== "string" || !opaque.test(app.client_id)
    || typeof app.client_secret !== "string" || !opaque.test(app.client_secret)
    || typeof app.slug !== "string" || !/^[a-z0-9-]{1,100}$/.test(app.slug)
    || typeof app.pem !== "string" || app.pem.length > 16_384 || createPrivateKey(app.pem).asymmetricKeyType !== "rsa"
    || app.permissions?.contents !== "write" || app.permissions.pull_requests !== "write"
    || Object.entries(app.permissions).some(([key, value]) => !Object.hasOwn(permissions, key) && (key !== "metadata" || value !== "read"))
    || !Array.isArray(app.events) || app.events.length !== 0) throw Error("GitHub App did not match the requested registration.");
  return { client: app.client_id, secret: app.client_secret, slug: app.slug, pem: app.pem };
}

/** Write a complete private bundle that the deployer can put into the service's installation configuration. */
export async function saveGitHubAppBundle(directory: string, keyPath: string, credentials: Credentials) {
  if (!isAbsolute(directory) || !configPath.test(keyPath) || !keyPath.endsWith(".pem")) throw Error("Use absolute private bundle and key paths.");
  const parent = await lstat(dirname(directory));
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077)) throw Error("The bundle parent must be a private directory.");
  const stage = join(dirname(directory), ".github-app-" + randomBytes(18).toString("hex"));
  await mkdir(stage, { mode: 0o700 });
  try {
    const { client, secret, slug, pem } = credentials;
    const env = `LUMIO_GITHUB_APP_CLIENT_ID=${client}\nLUMIO_GITHUB_APP_CLIENT_SECRET=${secret}\nLUMIO_GITHUB_APP_SLUG=${slug}\nLUMIO_GITHUB_APP_KEY_FILE=${keyPath}\n`;
    await writeFile(join(stage, basename(keyPath)), pem, { flag: "wx", mode: 0o600 });
    await writeFile(join(stage, "github-app.env"), env, { flag: "wx", mode: 0o600 });
    // Keep an existing installation intact, including an empty directory or a symbolic link.
    await mkdir(directory, { mode: 0o700 });
    try { await rename(stage, directory); }
    catch (cause) { await rmdir(directory).catch(() => {}); throw cause; }
  } finally { await rm(stage, { recursive: true, force: true }); }
}

const mioAppConfig = "/etc/lumio-mio-trial/github-app.json";

function mioDestination(hub: string) {
  const expected = new URL(hub);
  if (expected.protocol !== "https:" || expected.pathname !== "/" || expected.search || expected.hash
    || expected.username || expected.password || !/^[a-z0-9.:[\]-]+$/i.test(expected.host)) throw Error("Invalid Mio HTTPS origin.");
  const preflight = `
set -euo pipefail
unit=lumio-mio-trial.service
test "$(id -u)" = 0
test "$(systemctl show -p User --value "$unit")" = lumio-mio-trial
pid=$(systemctl show -p MainPID --value "$unit")
test "$pid" -gt 1
grep -azFxq 'LUMIO_PUBLIC_URL=${expected.origin}' "/proc/$pid/environ"
grep -azFxq 'LUMIO_GITHUB_APP_CONFIG_FILE=${mioAppConfig}' "/proc/$pid/environ"
test ! -L '${mioAppConfig}'
`;
  const checkEmpty = `
test ! -e '${mioAppConfig}'
`;
  const publish = `
umask 077
exec 9>/var/lib/lumio-mio-trial-staging/deployment.lock
flock -w 30 9
stage=$(mktemp /etc/lumio-mio-trial/.github-app.XXXXXXXX)
trap 'rm -f "$stage"' EXIT
cat > "$stage"
chown lumio-mio-trial:lumio-mio-trial "$stage"
chmod 600 "$stage"
if ! ln -T "$stage" '${mioAppConfig}' 2>/dev/null; then
  test ! -L '${mioAppConfig}'
  test -f '${mioAppConfig}'
  test "$(stat -c '%U %a' '${mioAppConfig}')" = 'lumio-mio-trial 600'
  cmp -s "$stage" '${mioAppConfig}'
fi
`;
  async function run(command: string, input?: Uint8Array) {
    // Keep credentials out of SSH arguments and command diagnostics.
    const quoted = "'" + command.replaceAll("'", "'\\''") + "'";
    const child = Bun.spawn([...mioSsh(process.env.LUMIO_MIO_SSH_HOSTNAME), "bash -c " + quoted], {
      stdin: input ?? "ignore", stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(45_000),
    });
    if (await child.exited !== 0) throw Error("Mio is not ready to receive the first configuration.");
  }
  return { check: (resume: boolean) => run(resume ? preflight : preflight + checkEmpty),
    publish: (input: Uint8Array) => run(preflight + publish, input) };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      hub: { type: "string" }, owner: { type: "string" }, output: { type: "string" }, "key-path": { type: "string" },
      mio: { type: "boolean" }, "open-browser": { type: "boolean" }, "recovery-file": { type: "string" }, resume: { type: "boolean" },
    } });
    const { owner, hub, output, "key-path": keyPath, "recovery-file": recovery } = values;
    if (!hub || (!owner && !values.resume) || (values.mio ? output || keyPath || !recovery : recovery || values.resume)) {
      throw Error("Choose Mio or a private output bundle.");
    }
    const destination = values.mio && recovery ? await mioWriter(hub, recovery, !!values.resume) : undefined;
    if (destination && values.resume) {
      await destination.resume();
      console.log("Private GitHub App configuration saved.");
    } else serveRegistration({ owner: owner!, hub, save: destination?.save ?? await bundleWriter(output, keyPath) }, !!values["open-browser"]);
  } catch {
    console.error("Could not start or recover GitHub App setup. Check the Hub URL, owner, and private configuration paths.");
    process.exitCode = 1;
  }
}

async function mioWriter(hub: string, recovery: string, resume: boolean) {
  if (!isAbsolute(recovery)) throw Error("Use an absolute recovery file path.");
  const parent = await lstat(dirname(recovery));
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077)) throw Error("The recovery directory must be private.");
  const current = await lstat(recovery).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT") throw cause;
    return undefined;
  });
  if (resume ? !current?.isFile() || (current.mode & 0o077) || current.uid !== process.getuid?.() || current.size > 20_480 : current) {
    throw Error("The recovery file does not match this operation.");
  }
  const destination = mioDestination(hub);
  await destination.check(resume);
  const finish = async (input: Uint8Array) => {
    await destination.publish(input);
    await rm(recovery);
  };
  return {
    async save(credentials: Credentials) {
      const data = Buffer.from(JSON.stringify(credentials));
      await writeFile(recovery, data, { flag: "wx", mode: 0o600 });
      await finish(data);
    },
    async resume() { await finish(await readFile(recovery)); },
  };
}

function serveRegistration(options: Options, openBrowser = false) {
  const wizard = registrationWizard(options);
  if (openBrowser) {
    if (process.platform !== "darwin" || !Bun.spawnSync(["/usr/bin/open", wizard.url.href], { stdout: "ignore", stderr: "ignore" }).success) {
      void wizard.server.stop(true);
      throw Error("Could not open the registration page.");
    }
  } else console.log("Open on this Mac to prepare GitHub registration: " + wizard.url.href);
  const timer = setInterval(() => {
    const result = wizard.result();
    if (result !== "saved" && result !== "failed") return;
    console.log(result === "saved" ? "Private GitHub App configuration saved." : "GitHub App setup did not save credentials.");
    process.exitCode = result === "saved" ? 0 : 1;
    clearInterval(timer);
    setTimeout(() => { clearTimeout(expiry); void wizard.server.stop(); }, 15_000).unref();
  }, 1000);
  const expiry = setTimeout(() => { clearInterval(timer); if (openBrowser) process.exitCode = 1; void wizard.server.stop(); }, validityMs);
}

async function bundleWriter(output?: string, keyPath?: string) {
  if (!output || !keyPath || !isAbsolute(output) || !configPath.test(keyPath) || !keyPath.endsWith(".pem")) {
    throw Error("Provide --owner, --hub, --output, and --key-path.");
  }
  const parent = await lstat(dirname(output));
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077)) throw Error("The output parent must be private.");
  const existing = await lstat(output).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  if (existing) throw Error("The output path already exists.");
  return (credentials: Credentials) => saveGitHubAppBundle(output, keyPath, credentials);
}
