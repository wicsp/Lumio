import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registrationWizard, saveGitHubAppBundle } from "./prepare-github-app.ts";

const hub = "https://hub.example.invalid/";
const pem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" } }).privateKey;
const fixture = { owner: { login: "fixture-owner" }, client_id: "sample_client_id", client_secret: "sample_client_secret",
  slug: "fixture-delivery", public: false, pem, events: [], permissions: { contents: "write", pull_requests: "write", metadata: "read" } };

const setupForm = async (wizard: ReturnType<typeof registrationWizard>) => {
  const response = await fetch(wizard.url);
  expect(response.status).toBe(200);
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  const html = await response.text();
  const action = new URL(html.match(/action="([^"]+)"/)![1]!);
  const manifest = JSON.parse(html.match(/name="manifest" value="([^"]+)"/)![1]!.replaceAll("&quot;", '"'));
  const callback = new URL(manifest.redirect_url);
  callback.search = new URLSearchParams({ code: "fixture-code", state: action.searchParams.get("state")! }).toString();
  return { callback, action, manifest };
};

test("the owner opens the GitHub creation form and only its matched callback privately saves an app", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lumio-github-app-bundle-"));
  const bundle = join(directory, "credential-bundle"), key = "/srv/lumio-private/git.pem";
  let exchanges = 0;
  const wizard = registrationWizard({ owner: fixture.owner.login, hub,
    save: config => saveGitHubAppBundle(bundle, key, config),
    fetcher: async (input, request) => {
      exchanges++;
      expect(input).toBe("https://api.github.com/app-manifests/fixture-code/conversions");
      expect(request?.method).toBe("POST");
      expect(request?.redirect).toBe("error");
      return Response.json(fixture);
    },
  });
  try {
    const { callback, action, manifest } = await setupForm(wizard);
    expect(action.origin + action.pathname).toBe("https://github.com/settings/apps/new");
    expect(manifest).toMatchObject({ callback_urls: [hub], public: false, default_permissions: { contents: "write", pull_requests: "write" },
      default_events: [], request_oauth_on_install: false, hook_attributes: { active: false } });
    expect(callback.origin).toBe(wizard.url.origin);
    expect(exchanges).toBe(0);
    expect(await readdir(directory)).toEqual([]);
    const wrong = new URL(callback);
    wrong.searchParams.set("state", "x".repeat(43));
    expect((await fetch(wrong)).status).toBe(403);
    const duplicate = new URL(callback);
    duplicate.searchParams.append("state", "dupe");
    expect((await fetch(duplicate)).status).toBe(403);
    expect(exchanges).toBe(0);
    const result = await fetch(callback, { redirect: "manual" });
    expect(result.status).toBe(303);
    expect(result.headers.get("location")).toBe("/result");
    const page = await (await fetch(new URL("/result", wizard.url))).text();
    expect(page).toContain("GitHub App 已注册");
    expect(page).not.toContain(fixture.client_secret);
    expect(page).not.toContain("BEGIN RSA PRIVATE KEY");
    expect((await fetch(callback)).status).toBe(403);
    expect(exchanges).toBe(1);
    expect((await stat(bundle)).mode & 0o777).toBe(0o700);
    expect((await stat(join(bundle, "github-app.env"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(bundle, "git.pem"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(bundle, "git.pem"), "utf8")).toBe(pem);
    const env = await readFile(join(bundle, "github-app.env"), "utf8");
    expect(env).toContain("LUMIO_GITHUB_APP_KEY_FILE=" + key);
    expect(env).toContain("LUMIO_GITHUB_APP_CLIENT_ID=" + fixture.client_id);
    expect(env).toContain("LUMIO_GITHUB_APP_SLUG=" + fixture.slug);
    expect(env).toContain("LUMIO_GITHUB_APP_CLIENT_SECRET=" + fixture.client_secret);
    await expect(saveGitHubAppBundle(bundle, key, { client: "other", secret: "other", slug: "other", pem })).rejects.toThrow();
    expect(await readdir(directory)).toEqual(["credential-bundle"]);
    expect(await readFile(join(bundle, "github-app.env"), "utf8")).toBe(env);
  } finally {
    await wizard.server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("wrong account or wider app permissions are rejected before any configuration is saved", async () => {
  for (const app of [
    { ...fixture, owner: { login: "other" } },
    { ...fixture, public: true },
    { ...fixture, permissions: { ...fixture.permissions, issues: "write" } },
  ]) {
    let saves = 0;
    const wizard = registrationWizard({ owner: fixture.owner.login, hub,
      save: async () => { saves++; }, fetcher: async () => Response.json(app),
    });
    try {
      const { callback } = await setupForm(wizard);
      const response = await fetch(callback);
      expect(response.status).toBe(502);
      expect(await response.text()).toContain("App 注册需要核对");
      expect(saves).toBe(0);
    } finally { await wizard.server.stop(true); }
  }
});

test("the registration window expires and the bundle refuses a shared destination", async () => {
  let now = 0;
  const wizard = registrationWizard({ owner: fixture.owner.login, hub, now: () => now,
    save: async () => { throw Error("An expired request must not save data"); },
    fetcher: async () => { throw Error("An expired request must not reach GitHub"); },
  });
  const directory = await mkdtemp(join(tmpdir(), "lumio-github-app-permissions-"));
  const shared = join(directory, "shared");
  await mkdir(shared, { mode: 0o755 });
  try {
    const { callback } = await setupForm(wizard);
    now = 30 * 60_000;
    expect((await fetch(wizard.url)).status).toBe(410);
    expect((await fetch(callback)).status).toBe(410);
    await expect(saveGitHubAppBundle(join(shared, "credential-bundle"), "/srv/lumio/key.pem",
      { client: "id", secret: "secret", slug: "fixture", pem })).rejects.toThrow("private directory");
    expect(await readdir(shared)).toEqual([]);
  } finally {
    await wizard.server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});
