import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InstanceGitHubCommand, InstanceGitHubView } from "@lumio/schema";
import { createGitHubProjectApp, GitHubLoginExpired, projectGitHubAppSource } from "../src/github-project-app.ts";
import { InstanceGitHub, pairingReference } from "../src/instance-github.ts";
import type { Identity } from "../src/store.ts";

const now = new Date(), origin = "https://hub.example.invalid", project = "fixture-project";
const human: Identity = { actor: { role: "human", name: "fixture", id: "act_00000000000000000000000001", created: now.toISOString() }, label: "browser" };
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const credentials = { slug: "fixture-app", client: "fixture-id", secret: "fixture-secret", pem };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "lumio-instance-"));
  const path = join(dir, "instance.json");
  const identity = (who: Identity) => pairingReference(who, now.toISOString());
  let offline = false, oauthOK = true, owner = "fixture", exchanges = 0;
  const registration = () => ({ owner: { login: owner }, slug: credentials.slug, permissions: { contents: "write", pull_requests: "write", metadata: "read" } });
  const fetcher = (async (url, init) => {
    if (String(url).endsWith("/conversions")) {
      exchanges++;
      return Response.json({ ...registration(), pem, client_id: credentials.client, client_secret: credentials.secret });
    }
    if (String(url).endsWith("/app")) {
      expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer /);
      return Response.json(registration(), { status: offline ? 503 : 200 });
    }
    if (String(url).endsWith("/access_token")) return Response.json(oauthOK ? { access_token: "synthetic" } : { error: "incorrect_client_credentials" });
    throw Error("unexpected endpoint");
  }) as typeof fetch;
  const source = projectGitHubAppSource({ LUMIO_GITHUB_APP_CONFIG_FILE: path }, origin, fetcher);
  const make = () => new InstanceGitHub(origin, path, () => !!source(), identity, () => identity(human), fetcher);
  const instance = make();
  const send = async (raw: unknown) => InstanceGitHubView.parse(await instance.command(project, InstanceGitHubCommand.parse(raw), human, origin, now));
  return { path, make, instance, send, wrongOwner: () => { owner = "other"; }, offline: (v: boolean) => { offline = v; },
    oauth: (v: boolean) => { oauthOK = v; }, exchanges: () => exchanges, [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
}
test("manifest exchange is one-time, bound to the administrator, project, origin and expiry", async () => {
  using f = fixture();
  const start = await f.send({ action: "register", owner: "fixture" });
  const finish = { action: "finish", state: start.registration_state, code: "fixture-code" };
  for (const who of [{ ...human, label: "another-browser" }, ...(["agent","runtime"] as const).map(role => ({ ...human, actor: { ...human.actor, role } }))]) {
    await expect(f.instance.command(project, finish, who, origin, now)).rejects.toThrow();
  }
  for (const bad of ["https://evil.invalid", null]) await expect(f.instance.command(project, finish, human, bad, now)).rejects.toThrow();
  await expect(f.instance.command("other", finish, human, origin, now)).rejects.toThrow();
  await expect(f.instance.command(project, finish, human, origin, new Date(+now + 600001))).rejects.toThrow();
  const results = await Promise.allSettled([f.send(finish), f.send(finish)]);
  expect(results.filter(item => item.status === "fulfilled")).toHaveLength(1);
  expect(f.exchanges()).toBe(1);
  expect(f.instance.view(human, now)).toEqual({ status: "configured" });
  expect(statSync(f.path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(f.path,"utf8"))).toEqual(credentials);
  await expect(f.send(finish)).rejects.toThrow();
});
test("a restart can finish saving exchanged credentials without registering again", async () => {
  using f = fixture();
  const start = await f.send({ action: "register", owner: "fixture" });
  f.offline(true);
  await expect(f.send({ action: "finish", state: start.registration_state, code: "fixture" })).rejects.toThrow();
  const restarted = f.make();
  expect(restarted.view(human, now)).toEqual({ status: "save-pending" });
  f.offline(false);
  expect(await restarted.command(project, { action: "retry" }, human, origin, now)).toEqual({ status: "configured" });
  expect(f.exchanges()).toBe(1);
});
test("existing app checks signed identity and OAuth secret before accepting; cancellation and retries preserve the app", async () => {
  using f = fixture();
  const input = { action: "import", owner: "fixture", credentials };
  const start = async () => new URL((await f.send(input)).authorize_url!).searchParams.get("state");
  const cancel = { action: "cancel", state: await start() };
  expect(await f.send(cancel)).toEqual({ status: "unconfigured" });
  await expect(f.send(cancel)).rejects.toThrow();
  f.oauth(false);
  await expect(f.send({ action: "finish", state: await start(), code: "fixture" })).rejects.toThrow();
  expect(f.instance.view(human,now)).toEqual({status:"verify-failed"});
  f.oauth(true);
  expect(await f.send({ action: "finish", state: await start(), code: "fixture" })).toEqual({status:"configured"});
  await expect(f.send(input)).rejects.toThrow();
  expect(f.exchanges()).toBe(0);
});
test("an app belonging to another owner cannot be imported", async () => {
  using f = fixture();
  f.wrongOwner();
  await expect(f.send({ action: "import", owner: "fixture", credentials })).rejects.toThrow();
  expect(f.instance.view(human,now)).toEqual({status:"verify-failed"});
});
test("only a live manifest registration opens the GitHub form, with a page-local CSP", async () => {
  using f = fixture();
  const start = await f.send({ action: "register", owner: "fixture", organization: true });
  const page = f.instance.registrationPage(start.registration_state!, now);
  expect(page.status).toBe(200);
  expect(page.headers.get("Content-Security-Policy")).toContain("form-action https://github.com");
  const html = await page.text();
  expect(html).toContain("https://github.com/organizations/fixture/settings/apps/new");
  expect(html).toContain("https://hub.example.invalid/");
  expect(html).not.toContain("fixture-secret");
  expect(f.instance.registrationPage("invalid", now).status).toBe(410);
  await f.send({ action: "cancel", state: start.registration_state });
  expect(f.instance.registrationPage(start.registration_state!, now).status).toBe(410);
});
test("settings privately migrate a designated owner session without revealing browser references", async () => {
  const { HubStore } = await import("../src/store.ts");
  const { readConfig } = await import("../src/config.ts");
  const { startHub } = await import("../src/server.ts");
  const { ProjectDeliverySetupView, WorkCommandResult } = await import("@lumio/schema");
  const { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "lumio-instance-http-"));
  const store = await HubStore.open(dir);
  const actor = store.createActor("fixture-browser-owner", "human");
  const browser = store.replaceToken("primary", actor.name);
  const other = store.replaceToken("secondary", actor.name);
  const ownerRef = pairingReference({actor,label:"primary"},store.tokens().find(t=>t.label === "primary")!.created);
  store.close();
  const configPath = join(dir, "external-app.json");
  const original = process.env.LUMIO_GITHUB_APP_CONFIG_FILE;
  process.env.LUMIO_GITHUB_APP_CONFIG_FILE = configPath;
  const hub = await startHub({ ...readConfig({ LUMIO_STATE_DIR: dir, LUMIO_PUBLIC_URL: origin }), port: 0 }, { log() {} });
  const call = (path: string, token: string, body?: unknown, requestOrigin?: string) => fetch(new URL(path, hub.server.url), {
    method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + token,
      ...(body ? { "Content-Type": "application/json" } : {}), ...(requestOrigin ? { Origin: requestOrigin } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    const created = WorkCommandResult.parse(await (await call("/v2/work/commands", browser, { request_id: "test-instance-create-project",
      operation: { op: "work.project.create", args: { title: "Fixture", repo: "https://github.com/fixture/repo" } } })).json());
    if (created.kind !== "project") throw Error("missing project");
    const path = "/v2/work/projects/" + created.project.id;
    const view = async (token: string) => ProjectDeliverySetupView.parse(await (await call(path + "/delivery-setup", token)).json());
    const first = await view(browser);
    expect(first.instance_setup).toBeUndefined();
    expect(first.pairing_reference).toBeUndefined();
    expect((await view(other)).pairing_reference).toBeUndefined();
    writeFileSync(configPath + ".administrator", ownerRef);
    expect((await view(browser)).instance_setup).toBe(true);
    expect((await view(other)).instance_setup).toBeUndefined();
    const url = path + "/instance-github";
    expect((await call(url, other)).status).toBe(403);
    const start = { action: "register", owner: "fixture" };
    expect((await call(url, browser, start)).status).toBe(403);
    const response = await call(url, browser, start, origin);
    expect(response.status).toBe(200);
    const result = InstanceGitHubView.parse(await response.json());
    expect((await call("/github-app/register?state=" + result.registration_state, "")).status).toBe(200);
  } finally {
    await hub.stop();
    if (original === undefined) delete process.env.LUMIO_GITHUB_APP_CONFIG_FILE;
    else process.env.LUMIO_GITHUB_APP_CONFIG_FILE = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("account provider paginates installation repositories and checks user administration", async () => {
  const paths: string[] = [];
  const fetcher = (async (input, init) => {
    const url = new URL(String(input));
    paths.push(url.pathname + url.search);
    if (url.pathname === "/login/oauth/access_token") {
      expect(JSON.parse(String(init?.body)).grant_type).toBe("refresh_token");
      return Response.json({ error: "bad_refresh_token" });
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic");
    if (url.pathname === "/user/installations") return Response.json({ installations: [
      { id: 4, app_slug: "fixture-app" }, { id: 5, app_slug: "other" },
      { id: 6, app_slug: "fixture-app", suspended_at: now.toISOString() },
    ] });
    if (url.pathname === "/user/installations/4/repositories") {
      const repositories = url.searchParams.get("page") === "1"
        ? Array.from({ length: 100 }, (_, i) => ({ id: i+1, full_name: "fixture/r"+i, permissions: { admin: i === 0 } }))
        : [{ id: 101, full_name: "fixture/last" }];
      return Response.json({ repositories });
    }
    if (url.pathname === "/repos/fixture/last") return Response.json({ id: 101, permissions: { admin: true } });
    throw Error("unexpected endpoint");
  }) as typeof fetch;
  const provider = createGitHubProjectApp({ ...credentials, privateKey: pem, callback: origin }, fetcher).account;
  expect(await provider.repositories("synthetic")).toEqual([{ id: 101, name: "fixture/last" }, { id: 1, name: "fixture/r0" }]);
  expect(paths).toContain("/user/installations/4/repositories?per_page=100&page=2");
  await expect(provider.renew("fixture-refresh")).rejects.toBeInstanceOf(GitHubLoginExpired);
});
