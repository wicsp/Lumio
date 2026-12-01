import { createPrivateKey, sign } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ProjectGitHubCredential, ProjectOperationRepository } from "@lumio/schema";
import { HubError } from "./errors.ts";

export const setupError = (key: "unavailable" | "changed" | "github" | "device") =>
  new HubError("CONFLICT", { key: ("delivery-setup." + key) as `delivery-setup.${typeof key}`, args: [] });

export function githubProjectRepo(value: string | undefined) {
  const scp = /^git@github\.com:([^#?]+)$/i.exec(value ?? "");
  const parsed = ProjectOperationRepository.safeParse(scp ? `ssh://git@github.com/${scp[1]}` : value);
  if (!parsed.success) return;
  const url = new URL(parsed.data);
  if (url.host !== "github.com" || url.username && url.username !== "git") return;
  const repo = url.pathname.replace(/^\//, "").replace(/\/$/, "").replace(/\.git$/, "");
  return /^[\w.-]+\/[\w.-]+$/.test(repo) && repo.split("/").every(part => part !== "." && part !== "..") ? repo : undefined;
}

export type GitHubProjectBinding = {
  application: string;
  installation: number;
  repository_id: number;
  repo: string;
  main: string;
};

export interface GitHubProjectApp {
  readonly installationUrl: string;
  installed?(repo: string, now: Date): Promise<boolean>;
  authorizationUrl(state: string, challenge: string): string;
  connect(repo: string, code: string, verifier: string, now: Date): Promise<GitHubProjectBinding>;
  credential(binding: GitHubProjectBinding, scope: "write" | "read", now: Date): Promise<ProjectGitHubCredential>;
}

type GitHubAppConfig = { client: string; secret: string; slug: string; privateKey: string; callback: string };
type GitHubFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;

export function configuredGitHubProjectApp(env: NodeJS.ProcessEnv, publicUrl?: string, fetcher: GitHubFetch = fetch): GitHubProjectApp | undefined {
  const client = env.LUMIO_GITHUB_APP_CLIENT_ID?.trim(), secret = env.LUMIO_GITHUB_APP_CLIENT_SECRET?.trim();
  const slug = env.LUMIO_GITHUB_APP_SLUG?.trim(), path = env.LUMIO_GITHUB_APP_KEY_FILE?.trim();
  const url = publicUrl ? URL.parse(publicUrl) : null;
  if (!client || !secret || !slug || !/^[\w-]+$/.test(slug) || !path || !isAbsolute(path) || url?.protocol !== "https:") return;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.mode & 0o077) return;
    return createGitHubProjectApp({ client, secret, slug, privateKey: readFileSync(path, "utf8"), callback: new URL("/", url).href }, fetcher);
  } catch { return; }
}

/** The deployer may install the first private configuration while the Hub is running. */
export function projectGitHubAppSource(env: NodeJS.ProcessEnv, publicUrl?: string, fetcher: GitHubFetch = fetch) {
  const path = env.LUMIO_GITHUB_APP_CONFIG_FILE;
  if (!path) {
    const app = configuredGitHubProjectApp(env, publicUrl, fetcher);
    return () => app;
  }
  const url = publicUrl ? URL.parse(publicUrl) : null;
  let last: { stamp: string; app: GitHubProjectApp } | undefined;
  return (): GitHubProjectApp | undefined => {
    if (!isAbsolute(path) || url?.protocol !== "https:") return;
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 20_480
        || (stat.uid !== 0 && stat.uid !== process.getuid?.())) return;
      const stamp = [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join("/");
      if (last?.stamp === stamp) return last.app;
      const { client, secret, slug, pem } = JSON.parse(readFileSync(fd, "utf8")) as Record<string, unknown>;
      if (typeof client !== "string" || !/^[a-z\d_-]{1,256}$/i.test(client)
        || typeof secret !== "string" || !/^[a-z\d_-]{1,256}$/i.test(secret)
        || typeof slug !== "string" || !/^[a-z\d-]{1,100}$/.test(slug) || typeof pem !== "string") return;
      const app = createGitHubProjectApp({ client, secret, slug, privateKey: pem, callback: new URL("/", url).href }, fetcher);
      last = { stamp, app };
      return app;
    } catch { return; }
    finally { if (fd !== undefined) closeSync(fd); }
  };
}

export function createGitHubProjectApp(config: GitHubAppConfig, fetcher: GitHubFetch) {
  const key = createPrivateKey(config.privateKey);
  if (key.asymmetricKeyType !== "rsa") throw setupError("unavailable");
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = (now: Date) => {
    const second = Math.floor(now.valueOf() / 1000);
    const input = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: second - 60, exp: second + 480, iss: config.client });
    return input + "." + sign("RSA-SHA256", Buffer.from(input), key).toString("base64url");
  };
  const request = async (url: string, token?: string, body?: object): Promise<unknown> => {
    try {
      const response = await fetcher(url, {
        method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { Accept: "application/json", ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.ok) return await response.json();
    } catch { /* Provider messages can contain private repository or request data. */ }
    throw setupError("github");
  };
  const api = (path: string, token: string, body?: object) => request("https://api.github.com" + path, token, body);
  const credential = async (binding: GitHubProjectBinding, scope: "write" | "read", now: Date) => {
    if (binding.application !== config.client) throw setupError("github");
    const result = ProjectGitHubCredential.safeParse(await api("/app/installations/" + binding.installation + "/access_tokens", jwt(now), {
      repository_ids: [binding.repository_id], permissions: scope === "write" ? { contents: "write", pull_requests: "write" } : { contents: "read" },
    }).then(value => {
      const { token, expires_at } = (value ?? {}) as Partial<ProjectGitHubCredential>;
      return { token, expires_at };
    }));
    if (!result.success || Date.parse(result.data.expires_at) <= now.valueOf()) throw setupError("github");
    return result.data;
  };
  const userToken = async (code: string, verifier: string) => {
    const response = await request("https://github.com/login/oauth/access_token", undefined, {
      client_id: config.client, client_secret: config.secret, code, code_verifier: verifier, redirect_uri: config.callback,
    }) as { access_token?: unknown } | null;
    if (typeof response?.access_token !== "string" || !response.access_token) throw setupError("github");
    return response.access_token;
  };
  return {
    userToken,
    async installed(repo: string, now: Date) {
      try {
        const response = await fetcher("https://api.github.com/repos/" + repo + "/installation", {
          redirect: "error", signal: AbortSignal.timeout(15_000),
          headers: { Accept: "application/json", Authorization: "Bearer " + jwt(now) },
        });
        if (response.status === 404) return false;
        if (response.ok) {
          const data = await response.json() as { id?: number; suspended_at?: string };
          if (Number.isSafeInteger(data?.id) && !data.suspended_at) return true;
        }
      } catch { /* Report a sanitized provider failure. */ }
      throw setupError("github");
    },
    registration: (now: Date) => api("/app", jwt(now)),
    installationUrl: "https://github.com/apps/" + config.slug + "/installations/new",
    authorizationUrl(state: string, challenge: string) {
      const url = new URL("https://github.com/login/oauth/authorize");
      url.search = new URLSearchParams({ client_id: config.client, redirect_uri: config.callback, state,
        code_challenge: challenge, code_challenge_method: "S256" }).toString();
      return url.href;
    },
    async connect(repo: string, code: string, verifier: string, now: Date) {
      const token = await userToken(code, verifier);
      const [visible, installation] = await Promise.all([
        api("/repos/" + repo, token),
        api("/repos/" + repo + "/installation", jwt(now)),
      ]);
      const target = visible as { full_name?: unknown; id?: number; default_branch?: unknown; permissions?: { admin?: unknown } } | null;
      const installed = installation as { id?: number; suspended_at?: unknown; permissions?: { contents?: unknown; pull_requests?: unknown } } | null;
      if (typeof target?.full_name !== "string" || target.full_name.toLowerCase() !== repo.toLowerCase()
        || !Number.isSafeInteger(target.id) || target.id! <= 0 || target.permissions?.admin !== true
        || typeof target.default_branch !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(target.default_branch)
        || !Number.isSafeInteger(installed?.id) || installed!.id! <= 0 || installed?.suspended_at
        || installed?.permissions?.contents !== "write" || installed.permissions.pull_requests !== "write") throw setupError("github");
      const binding = { application: config.client, repo: target.full_name,
        repository_id: target.id!, installation: installed.id!, main: target.default_branch };
      const proof = await credential(binding, "read", now);
      const detail = await api("/repos/" + binding.repo, proof.token) as { id?: unknown } | null;
      if (detail?.id !== binding.repository_id) throw setupError("github");
      return binding;
    },
    credential,
  };
}
