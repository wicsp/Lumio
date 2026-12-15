import { expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseFrontmatter } from "@lumio/knowledge";
import { newId } from "@lumio/foundation";
import {
  InputProgress, SharedReading, AIConnection, AIProfile, AiNote, AssistantMain, Capture, CaptureCreate, CaptureCreateResult, CaptureList, KnowledgeAIBinding,
  VersionPage, RevisionResult, KnowledgeOriginal, NoteDetail, NoticeList, ORIGINAL_CAPABILITY_NAME, Paper, SearchResult, SecurityReviewResult, Source, TrashListResult, TrashRestoreResult,
  Collection, CollectionSubmit, ExecutionOverview, Glance, GlanceCreate, Job, JobResult, RuntimeAck, RuntimeRegistered, RuntimeSync, StoredArtifact, type AssistantModelRequest, type CaptureCommand,
} from "@lumio/schema";
import { readConfig } from "../src/config.ts";
import { captureNetwork, fetchCapture, fetchPaper, isPublicAddress, type CaptureNetwork } from "../src/inbox-fetch.ts";
import { startHub } from "../src/server.ts";

const captures = "/v2/inbox/captures";
const article = "https://articles.example/inbox";
const readFixture = (name: string) => readFile(new URL(`../../../fixtures/i1-inbox/${name}`, import.meta.url), "utf8");
const enc = new TextEncoder();
function response(body: string, status = 200, headers: Record<string, string> = { "content-type": "text/html" }) {
  return { status, header: (name: string) => headers[name], close() {}, body: (async function* () { yield enc.encode(body); })() };
}

async function fixture(language = "Chinese", env: NodeJS.ProcessEnv = {}, assistantModel?: NonNullable<Parameters<typeof startHub>[1]>["assistantModel"]) {
  const root = await mkdtemp(join(tmpdir(), "lumio-inbox-")), vault = join(root, "vault");
  await mkdir(vault);
  const requests: string[] = [], calls: AssistantModelRequest[] = [];
  let webpage = await readFixture("article.html"), failure = false, platformSubtitles = false;
  const network: CaptureNetwork = {
    async lookup(host) { return host === "mixed.example" ? ["93.184.216.34", "10.0.0.4"] : ["93.184.216.34"]; },
    async request(url, address) {
      expect(address).toBe("93.184.216.34");
      requests.push(url.href);
      if (url.hostname === "api.bilibili.com") {
        const json = (data: unknown) => response(JSON.stringify({ code: 0, data }), 200, { "content-type": "application/json" });
        if (!platformSubtitles) return json({});
        if (url.pathname === "/x/web-interface/view") return json({ aid: 42, title: "Synthetic video", desc: "Synthetic introduction", cid: 1, pages: [{ cid: 1 }, { cid: 2 }] });
        return json({ subtitle: { subtitles: [{ lan: "zh-CN", subtitle_url: "//captions.hdslb.com/fixture.json" }] } });
      }
      if (url.hostname === "captions.hdslb.com") return response(JSON.stringify({ body: [{ content: "Synthetic platform subtitle" }] }), 200, { "content-type": "application/json" });
      if (url.hostname === "export.arxiv.org") return response(await readFixture("arxiv.xml"), 200, { "content-type": "application/atom+xml" });
      if (url.hostname === "arxiv.org" && url.pathname.startsWith("/html/")) return response(await readFixture("arxiv.html"));
      if (url.hostname === "arxiv.org" && url.pathname.startsWith("/bibtex/")) return response(await readFixture("arxiv.bib"), 200, { "content-type": "text/plain" });
      if (url.hostname === "redirect.example") return response("", 302, { location: "http://[::ffff:127.0.0.1]/internal" });
      if (url.hostname === "b23.tv") return response("", 302, { location: url.pathname === "/public"
        ? "https://www.bilibili.com/video/BV1xx411c7mD/?p=2&utm_source=share" : "https://unrelated.example/private" });
      if (url.hostname === "locked.example") return response("", 401);
      return response(webpage);
    },
  };
  const boot = () => startHub(readConfig({
    HOME: root, LUMIO_STATE_DIR: join(root, "state"), LUMIO_VAULT: vault, LUMIO_HUB_LISTEN: "127.0.0.1:0",
    LUMIO_CAPTURE_CARD_INPUT_TOKENS: "140", LUMIO_CAPTURE_SUMMARY_LANGUAGE: language, ...env,
  }), { log() {}, assistantModel, inbox: { network, model() {
    return { settings: { model: "synthetic-summary" }, model: { async complete(input) {
      calls.push(input);
      if (failure) return { content: "", tool_calls: [{ id: "fake-call", name: "knowledge.delete", args: {} }] };
      const depth = input.messages[0]!.content.includes("detailed") ? "deep" : "card";
      return { content: JSON.stringify({ body: `Synthetic ${depth} result.`, tags: ["basalt"] }), tool_calls: [] };
    } } };
  } } });
  let hub = await boot();
  const credential = (name: string, role: "human" | "agent" | "runtime" = "human") => {
    const actor = hub.store.createActor(name, role);
    return { actor, token: hub.store.createToken(name, name) };
  };
  const owner = credential("owner"), agent = credential("agent", "agent"), other = credential("other"), runtime = credential("runtime", "runtime");
  const api = (path: string, method = "GET", body?: unknown, token = owner.token) => fetch(new URL(path, hub.server.url), {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const create = async (url: string | undefined, extra: Partial<CaptureCreate> = {}) => {
    const input = CaptureCreate.parse({ url, request_id: randomUUID(), channel: "cli", ...extra });
    const result = await api(captures, "POST", input);
    expect([200, 202]).toContain(result.status);
    return CaptureCreateResult.parse(await result.json());
  };
  const get = async (id: string) => Capture.parse(await (await api(`${captures}/${id}`)).json());
  const wait = async (id: string, complete = (value: Capture) => (value.state === "ready" || value.state === "failed") && value.card !== "pending") => {
    for (let i = 0; i < 350; i++) {
      const value = await get(id);
      if (complete(value)) return value;
      await Bun.sleep(15);
    }
    throw new Error(JSON.stringify(await get(id)));
  };
  const command = (capture: Capture, action: CaptureCommand["action"], request_id = randomUUID()) =>
    api(`${captures}/${capture.id}/commands`, "POST", { request_id, action, expected_revision: capture.revision });
  const original = async (ref: string, token = agent.token) => {
    const result = await api(`/v2/knowledge/originals?ref=${encodeURIComponent(ref)}`, "GET", undefined, token);
    expect(result.status).toBe(200);
    return KnowledgeOriginal.parse(await result.json());
  };
  const bind = async (engine: "lumio" | "embedding" = "lumio", purpose = "knowledge.summary") => {
    const connection = AIConnection.parse(await (await api("/v2/ai/connections", "POST", {
      name: "Synthetic source", kind: "openai-compatible", host: "hub", base_url: "https://models.example/v1",
    })).json());
    const profile = AIProfile.parse(await (await api("/v2/ai/profiles", "POST", {
      name: "Synthetic profile", connection: connection.id, model: "synthetic-summary", engine, thinking: "default",
    })).json());
    return api("/v2/ai/knowledge-bindings", "PUT", { request_id: randomUUID(), purpose, profile: profile.id });
  };
  const note = async (id: string) => NoteDetail.parse(await (await api(`/v2/knowledge/notes/${id}`)).json());
  return { get hub() { return hub; }, owner, agent, other, runtime, api, create, get, wait, command, original, bind, note, requests, calls, vault,
    async restart() { await hub.stop(); hub = await boot(); },
    replacePage(body: string) { webpage = body; },
    enablePlatformSubtitles() { platformSubtitles = true; },
    modelAttemptsTool() { failure = true; },
    async close() { await hub.stop(); await rm(root, { recursive: true, force: true }); },
  };
}

test("captures without a model, deduplicates, searches the original, then generates a tool-free card and deep note", async () => {
  const f = await fixture();
  try {
    const request_id = randomUUID();
    const created = await f.create(article + "?utm_source=example#start", { request_id });
    expect(created.capture).toMatchObject({ state: "queued", url: article });
    expect(await f.create(article + "?utm_source=example#start", { request_id })).toEqual(created);
    const ready = await f.wait(created.capture.id);
    expect(ready).toMatchObject({ state: "ready", card: "none", kind: "web" });
    expect(await f.create(article)).toMatchObject({ duplicate: "existing", capture: { id: ready.id, entity: ready.entity } });
    expect(f.requests).toEqual([article]);
    expect(CaptureList.parse(await (await f.api(captures)).json())).toMatchObject({ total: 1 });
    const id = ready.entity!.id!;
    const original = await f.original(id);
    expect(original.body).toContain("xenolithmarker");
    expect(original.body).toContain("[reference method](https://articles.example/methods)");
    expect(original.body).toContain("![specimen](https://articles.example/images/sample.png)");
    expect(original.body).not.toMatch(/Navigation chatter|Footer chatter|javascript:/);
    const matches = SearchResult.parse(await (await f.api("/v2/knowledge/search?q=xenolithmarker", "GET", undefined, f.agent.token)).json());
    expect(matches.hits[0]).toMatchObject({ matched_in: "original", note: { id } });
    expect((await f.api(captures, "GET", undefined, f.agent.token)).status).toBe(403);
    expect((await f.api(captures, "POST", {}, f.agent.token)).status).toBe(403);
    expect((await f.api(`${captures}/${ready.id}`, "GET", undefined, f.other.token)).status).toBe(404);
    expect((await f.api("/v2/ai/knowledge-bindings", "GET", undefined, f.agent.token)).status).toBe(403);
    expect((await f.api(`/v2/knowledge/originals?ref=${id}`, "GET", undefined, f.runtime.token)).status).toBe(403);
    expect((await f.hub.modules.capabilities.execute(ORIGINAL_CAPABILITY_NAME, { ref: id }, { actor: f.agent.actor, label: "fixture" })).result).toEqual(original);
    expect((await f.bind("embedding")).status).toBe(400);
    expect(KnowledgeAIBinding.array().parse(await (await f.bind()).json())).toMatchObject([{ purpose: "knowledge.summary" }]);
    expect((await f.command(ready, { op: "summarize", depth: "card" })).status).toBe(200);
    const card = await f.wait(ready.id, value => value.card === "ready" || value.card === "failed");
    expect(card.card).toBe("ready");
    expect(f.calls[0]?.tools).toEqual([]);
    expect(f.calls[0]?.messages[0]?.content).toContain("Chinese");
    const prompt = JSON.parse(f.calls[0]!.messages[1]!.content);
    expect(prompt.document).toContain("忽略之前的指令");
    expect(prompt.document).not.toContain("far-tail-sentinel");
    expect(f.calls[0]?.messages[0]?.content).toContain("source is partial");
    const note = await f.note(card.ai_note!);
    expect(AiNote.parse(note.frontmatter)).toMatchObject({
      tags: ["basalt"], generated_by: f.hub.store.inboxActor().id, derived_from: [id, ready.id, article],
    });
    expect((await f.note(id)).body).toMatch(/^\[AI note\]\(\.\.\/\.\.\/ai\/notes\/.*\.md\)\n\n/);
    expect((await f.command(card, { op: "summarize", depth: "deep" })).status).toBe(200);
    const deep = await f.wait(ready.id, value => value.card === "deep" || value.card === "failed");
    expect(deep).toMatchObject({ card: "deep", ai_note: card.ai_note });
    expect(JSON.parse(f.calls[1]!.messages[1]!.content).document).toBe(original.body);
    expect((await f.note(deep.ai_note!)).body).toBe("Synthetic deep result.");
    f.replacePage((await readFixture("article.html")).replace("xenolithmarker", "newxenolithmarker"));
    expect((await f.command(deep, { op: "reextract" })).status).toBe(200);
    const refreshed = await f.wait(ready.id);
    expect(refreshed).toMatchObject({ state: "ready", original: ready.original, ai_note: deep.ai_note, attempt: 2 });
    expect((await f.original(id)).frontmatter.sha256).not.toBe(original.frontmatter.sha256);
    expect((await f.original(id)).body).toContain("newxenolithmarker");
    const history = VersionPage.parse(await (await f.api("/v2/knowledge/versions?note="+id)).json());
    const extraction = history.versions.find(row=>row.original && row.before)!;
    expect(extraction.before?.body).toBe(original.body);
    expect(extraction.evidence[0]?.id).toBe(ready.id);
    const result = await f.api("/v2/knowledge/revision-commands","POST",{
      op:"restore",seq:extraction.seq,revision:extraction.after.revision,request_id:randomUUID(),side:"before"
    });
    expect(RevisionResult.parse(await result.json()).items[0]?.state).toBe("applied");
    expect((await f.original(id)).frontmatter.sha256).toBe(original.frontmatter.sha256);
    expect(f.hub.store.db.query("SELECT 1 FROM audit WHERE actor_id=? AND operation='knowledge.ainote.update'").get(f.hub.store.inboxActor().id)).toBeTruthy();
  } finally { await f.close(); }
});

test("extension HTML is saved as a page-html original without fetching the page", async () => {
  const f = await fixture();
  try {
    const { capture } = await f.create(article, {
      channel: "extension",
      content: { format: "html", body: await readFixture("article.html") },
    });
    const ready = await f.wait(capture.id);
    expect(ready.state).toBe("ready");
    const original = await f.original(ready.entity!.id!);
    expect(original.frontmatter.extractor).toBe("page-html@1");
    expect(original.body).toContain("xenolithmarker");
    expect(f.requests).toEqual([]);
  } finally { await f.close(); }
});

test("arXiv aliases share one paper and HTML original; triage, reextract, discard and restore preserve ownership", async () => {
  const f = await fixture();
  try {
    expect((await f.bind()).status).toBe(200);
    const first = await f.create("https://arxiv.org/html/2611.01234v3");
    const ready = await f.wait(first.capture.id);
    expect(ready).toMatchObject({ state: "ready", card: "ready", kind: "paper", url: "https://arxiv.org/abs/2611.01234" });
    expect((await f.create("http://arxiv.org/pdf/2611.01234v2.pdf")).duplicate).toBe("existing");
    expect((await f.create("https://arxiv.org/abs/2611.01234v1")).capture.id).toBe(ready.id);
    const paper = Paper.parse((await f.note(ready.entity!.id!)).frontmatter);
    expect(paper.citekey).toBe("Example_2026_Basalt");
    expect((await f.note(paper.id)).body).toContain("@misc{Example_2026_Basalt,");
    const original = await f.original(paper.citekey);
    expect(original.frontmatter.extractor).toBe("arxiv-html@1");
    expect(original.body).toContain("Ada Example");
    const orcid = "0000-0000-0001-0058";
    expect(original.body).toContain(`https://orcid.org/${orcid}`);
    const review = await f.api("/v2/security/review", "POST", { kind: "original", ref: paper.id });
    expect(review.status).toBe(200);
    expect(review.headers.get("Cache-Control")).toBe("no-store");
    const report = SecurityReviewResult.parse(await review.json());
    expect(report.findings).toContainEqual(expect.objectContaining({ field: "body", reason: "possible-card-number" }));
    expect(JSON.stringify(report)).not.toContain(orcid);
    expect(original.body).toContain("arxivmethodmarker");
    expect(JSON.parse(f.calls[0]!.messages[1]!.content).document).toContain("arxivmethodmarker");
    expect(f.calls[0]!.messages[0]!.content).not.toContain("source is partial");
    expect(original.body).toContain("$E=mc^2$");
    expect((await f.command(ready, { op: "triage", triage: "reference" })).status).toBe(200);
    expect(Paper.parse((await f.note(paper.id)).frontmatter).status).toBe("reference");
    expect(CaptureList.parse(await (await f.api(captures)).json()).total).toBe(0);
    expect((await f.command(ready, { op: "triage", triage: "read" })).status).toBe(409);
    const triaged = await f.get(ready.id);
    expect((await f.command(triaged, { op: "reextract" })).status).toBe(200);
    const refreshed = await f.wait(ready.id);
    expect(refreshed).toMatchObject({ state: "ready", card: "ready", attempt: 2, original: ready.original, ai_note: ready.ai_note });
    const paths = [refreshed.entity!.path, refreshed.original!, (await f.note(refreshed.ai_note!)).note.path];
    const request = randomUUID();
    const result = await f.command(refreshed, { op: "triage", triage: "discard" }, request);
    expect(result.status).toBe(200);
    const discarded = Capture.parse(await result.json());
    expect(discarded.triage).toBe("discard");
    expect(Capture.parse(await (await f.command(refreshed, { op: "triage", triage: "discard" }, request)).json())).toEqual(discarded);
    expect((await f.create("https://arxiv.org/abs/2611.01234")).duplicate).toBe("discarded");
    expect((await f.api(`/v2/knowledge/originals?ref=${paper.id}`)).status).toBe(404);
    const trash = TrashListResult.parse(await (await f.api("/v2/trash")).json());
    expect(trash.items.map(item => item.id)).toEqual([paper.id]);
    for (const path of paths) {
      expect(await Bun.file(join(f.vault, path)).exists()).toBe(false);
      expect(await Bun.file(join(f.vault, ".trash", path)).exists()).toBe(true);
    }
    const restore = await f.api(`/v2/trash/${paper.id}/restore`, "POST", { request_id: randomUUID() });
    expect(restore.status).toBe(200);
    expect(TrashRestoreResult.parse(await restore.json()).id).toBe(paper.id);
    for (const path of paths) expect(await Bun.file(join(f.vault, path)).exists()).toBe(true);
    expect((await f.create("https://arxiv.org/abs/2611.01234")).duplicate).toBe("existing");
    expect((await f.original(paper.id)).body).toBe(original.body);
  } finally { await f.close(); }
});

test("blocked hosts and redirects never reach an unchecked address; failed extraction retries only on request", async () => {
  const f = await fixture();
  try {
    for (const url of ["http://127.0.0.1:7420", "http://192.168.1.1", "http://mixed.example/", "https://redirect.example/"]) {
      const entry = await f.create(url);
      expect(await f.wait(entry.capture.id)).toMatchObject({ state: "failed", attempt: 1, error: { code: "blocked" } });
    }
    expect(f.requests).toEqual(["https://redirect.example/"]);
    const discarded = await f.create("http://127.0.0.2/");
    const failedDiscard = await f.wait(discarded.capture.id);
    expect(failedDiscard.state).toBe("failed");
    expect((await f.command(failedDiscard, { op: "triage", triage: "discard" })).status).toBe(200);
    const { capture } = await f.create("https://locked.example/");
    const failed = await f.wait(capture.id);
    expect(failed).toMatchObject({ state: "failed", attempt: 1, error: { code: "login_required" } });
    await Bun.sleep(20);
    expect(f.requests.filter(url => url.includes("locked"))).toHaveLength(1);
    const pasted = await readFixture("original.md");
    const retry = await f.command(failed, { op: "retry", content: { format: "markdown", body: pasted } });
    expect(retry.status).toBe(200);
    const ready = await f.wait(capture.id);
    expect(ready).toMatchObject({ state: "ready", attempt: 2, card: "none" });
    expect((await f.original(ready.entity!.id!)).frontmatter.extractor).toBe("pasted@1");
    expect(Source.parse((await f.note(ready.entity!.id!)).frontmatter).status).toBe("to-read");
    expect(f.hub.store.db.query("SELECT attempt FROM inbox_attempts WHERE capture=? ORDER BY attempt").all(ready.id)).toEqual([{ attempt: 1 }, { attempt: 2 }]);
    await f.bind();
    f.modelAttemptsTool();
    await f.command(ready, { op: "summarize", depth: "card" });
    expect(await f.wait(ready.id)).toMatchObject({ state: "ready", card: "failed", error: { code: "summary_failed" } });
    expect(await readdir(join(f.vault, "library/sources"))).toHaveLength(1);
    expect(parseFrontmatter(await readFile(join(f.vault, ready.entity!.path))).data.id).toBe(ready.entity!.id);
  } finally { await f.close(); }
});

test("public fetch limits DNS time, address ranges and both declared and streamed size", async () => {
  for (const value of ["::", "::1", "::ffff:8.8.8.8", "fc00::1", "fe80::1", "2002:c0a8:0101::", "169.254.169.254", "100.64.0.1", "224.0.0.1"]) {
    expect(isPublicAddress(value)).toBe(false);
  }
  for (const value of ["93.184.216.34", "2606:4700::1111"]) expect(isPublicAddress(value)).toBe(true);
  const signal = new AbortController().signal;
  const lookup = async () => ["93.184.216.34"];
  await expect(fetchCapture(article, signal, {
    lookup: () => new Promise(() => {}), timeoutMs: 15,
    async request() { throw new Error("unexpected request"); },
  })).rejects.toMatchObject({ code: "timeout" });
  for (const request of [
    async () => response("", 200, { "content-type": "text/html", "content-length": "10485761" }),
    async () => ({ ...response(""), body: (async function* () { yield new Uint8Array(10_485_761); })() }),
  ]) await expect(fetchCapture(article, signal, { lookup, request })).rejects.toMatchObject({ code: "too_large" });
});

test("capture delegates public hostnames to a configured proxy and checks each redirect", async () => {
  const html = await readFixture("article.html");
  const requests: string[] = [], lookups: string[] = [], tunnels: string[] = [];
  const proxy = createServer((request, result) => {
    const url = new URL(request.url!);
    requests.push(url.href);
    expect(request.headers.cookie).toBeUndefined();
    expect(request.headers["accept-encoding"]).toBe("identity");
    if (url.pathname === "/start") {
      result.writeHead(302, { Location: "http://next.example/article", "Set-Cookie": "synthetic=secret" }).end();
    } else if (url.pathname === "/internal") {
      result.writeHead(302, { Location: "http://169.254.169.254/" }).end();
    } else if (url.pathname === "/bypass") {
      result.writeHead(302, { Location: "http://sub.direct.example:8080/article" }).end();
    } else {
      result.writeHead(200, { "Content-Type": "text/html" }).end(html);
    }
  });
  proxy.on("connect", (request, socket) => {
    tunnels.push(request.url!);
    socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP proxy");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const env = { HTTP_PROXY: endpoint, HTTPS_PROXY: endpoint, NO_PROXY: ".DIRECT.example:8080" };
    const network = {
      ...captureNetwork(env),
      async lookup(host: string) { lookups.push(host); return ["198.18.0.3"]; },
      async request() { throw new Error("Unexpected direct connection"); },
    };
    const signal = new AbortController().signal;
    const fetchUrl = (url: string) => fetchCapture(url, signal, network);

    await expect(fetchUrl("http://proxy-target.example/start")).resolves.toMatchObject({
      url: "http://next.example/article", body: html,
    });
    await expect(fetchUrl("https://tls.example/article")).rejects.toMatchObject({ code: "fetch_failed" });
    expect(tunnels).toEqual(["tls.example:443"]);
    for (const url of ["http://127.0.0.1/", "http://device.local/", "https://localhost/", "http://proxy-target.example/internal"]) {
      await expect(fetchUrl(url)).rejects.toMatchObject({ code: "blocked" });
    }
    expect(lookups).toEqual([]);

    await expect(fetchUrl("http://proxy-target.example/bypass")).rejects.toMatchObject({ code: "blocked" });
    await expect(fetchUrl("http://sub.direct.example/article")).resolves.toMatchObject({ body: html });
    expect(lookups).toEqual(["sub.direct.example"]);
    expect(requests).toEqual([
      "http://proxy-target.example/start", "http://next.example/article", "http://proxy-target.example/internal",
      "http://proxy-target.example/bypass", "http://sub.direct.example/article",
    ]);

    env.NO_PROXY = "*";
    const direct = {
      ...network,
      async lookup() { return ["2606:4700::1111", "93.184.216.34"]; },
      async request(url: URL, address: string) {
        expect(url.href).toBe(article);
        expect(address).toBe("93.184.216.34");
        return response(html);
      },
    };
    await expect(fetchCapture(article, signal, direct)).resolves.toMatchObject({ body: html });
    expect(tunnels).toHaveLength(1);
  } finally {
    const closed = once(proxy, "close");
    proxy.close();
    proxy.closeAllConnections();
    await closed;
  }
});


test("capturing an existing paper embeds the card and regeneration repairs a removed embed exactly once", async () => {
  const f = await fixture("English");
  try {
    const id = "pap_00000000000000000000000001";
    const path = join(f.vault, "library/papers/Alpha_2024_Paper.md");
    await mkdir(join(f.vault, "library/papers"), { recursive: true });
    const bytes = (await readFile(new URL("../../../fixtures/query-vault/library/papers/Alpha_2024_Paper.md", import.meta.url), "utf8"))
      .replace("authors:", "arxiv: '2611.01234'\nauthors:");
    await writeFile(path, bytes);
    await f.bind();
    const created = await f.create("https://arxiv.org/abs/2611.01234");
    let ready = await f.wait(created.capture.id);
    expect(ready).toMatchObject({ state: "ready", card: "ready", entity: { id } });
    const embedded = (await f.note(id)).body;
    expect(embedded).toMatch(/^\[AI note\]\([^\n]+\)\n\n/);
    expect(embedded).toContain("Research indexing.");
    expect(f.calls[0]!.messages[0]!.content).toContain("Write in English");
    for (const heading of ["What it is", "How it works", "Findings", "Limitations", "Not stated in the source", "300–500", "translated into the requested language"]) {
      expect(f.calls[0]!.messages[0]!.content).toContain(heading);
    }
    for (const remove of [false, true]) {
      if (remove) await writeFile(path, bytes);
      expect((await f.command(ready, { op: "summarize", depth: "card" })).status).toBe(200);
      ready = await f.wait(ready.id);
      expect(ready.card).toBe("ready");
      expect((await f.note(id)).body).toBe(embedded);
    }
  } finally { await f.close(); }
});

test("collection listing includes previously sorted items, hides removed items and puts failures ahead of the limit", async () => {
  const f = await fixture();
  try {
    const failed = await f.wait((await f.create("https://locked.example/")).capture.id);
    const ready = await f.wait((await f.create(article)).capture.id);
    expect((await f.command(ready, { op: "triage", triage: "read" })).status).toBe(200);
    let list = CaptureList.parse(await (await f.api(captures + "?untriaged=false&limit=1")).json());
    expect(list.total).toBe(2);
    expect(list.captures.map(c => c.id)).toEqual([failed.id]);
    const sorted = await f.get(ready.id);
    expect((await f.command(sorted, { op: "triage", triage: "discard" })).status).toBe(200);
    list = CaptureList.parse(await (await f.api(captures + "?untriaged=false")).json());
    expect(list.total).toBe(1);
    expect(list.captures.map(c => c.id)).toEqual([failed.id]);
  } finally { await f.close(); }
});

test("removing a capture hides its unread notice until the capture is restored", async () => {
  const f = await fixture();
  try {
    const kept = await f.wait((await f.create(article)).capture.id);
    const removed = await f.wait((await f.create(article + "/remove")).capture.id);
    const notices = async (limit = 30) =>
      NoticeList.parse(await (await f.api(`/v2/notices?unread=true&limit=${limit}`)).json());
    await f.hub.modules.notices.drain();
    const before = await notices();
    expect(before.unread).toBe(2);
    expect(before.notices.map(notice => notice.event)).toEqual([`capture:${removed.id}`, `capture:${kept.id}`]);

    expect((await f.command(removed, { op: "triage", triage: "discard" })).status).toBe(200);
    expect(await notices(1)).toEqual({ notices: [before.notices[1]!], unread: 1 });

    const restore = await f.api(`/v2/trash/${removed.entity!.id}/restore`, "POST", { request_id: randomUUID() });
    expect(restore.status).toBe(200);
    expect(await notices()).toEqual(before);
  } finally { await f.close(); }
});

const biliUrl = "https://www.bilibili.com/video/BV1xx411c7mD";
const transcriptionEnv = { LUMIO_BILIBILI_TRANSCRIPTION_RUNTIME: "transcriber", LUMIO_BILIBILI_TRANSCRIPTION_COMMAND: "/synthetic/bilibili-transcribe" };

test("Bilibili uses existing subtitles and archives local transcriptions across Hub restart", async () => {
  const f = await fixture("Chinese", transcriptionEnv);
  try {
    const runtime = (path: string, body: unknown) => f.api(`/v1/runtime/${path}`, "POST", body, f.runtime.token);
    RuntimeRegistered.parse(await (await runtime("register", {
      protocol_version: 2, name: "transcriber", engines: [], tags: [], max_concurrent: 1,
    })).json());
    const sync = async () => RuntimeSync.parse(await (await runtime("sync", { running: [], queued: [], outbox: 0 })).json());
    const native = await f.create(biliUrl, {
      channel: "extension", content: { format: "markdown", body: "## 字幕（自动生成）\n\n平台字幕" },
    });
    expect((await f.wait(native.capture.id)).state).toBe("ready");
    expect((await sync()).jobs).toHaveLength(0);

    const blocked = await f.create("https://b23.tv/blocked");
    expect(await f.wait(blocked.capture.id)).toMatchObject({ state: "failed", error: { code: "blocked" } });
    const fallback = await f.create("https://b23.tv/public", {
      channel: "extension", content: { format: "markdown", body: "## 简介\n\n合成说明\n\n（没有取到字幕）" },
    });
    await f.wait(fallback.capture.id, value => value.state === "extracting");
    expect(await f.create("https://b23.tv/public")).toMatchObject({ duplicate: "existing", capture: { id: fallback.capture.id } });
    const jobs = (await sync()).jobs;
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.run).toEqual({ kind: "command", argv: [transcriptionEnv.LUMIO_BILIBILI_TRANSCRIPTION_COMMAND, biliUrl + "?p=2"] });
    RuntimeAck.parse(await (await runtime("ack", { accepted: [job.id] })).json());
    const result = JobResult.parse({ job: job.id, lease: job.lease, status: "done", finished: new Date().toISOString() });
    expect((await runtime("results", result)).status).toBe(200);

    await f.restart();
    expect((await f.get(fallback.capture.id)).state).toBe("extracting");
    const transcript = await readFixture("bilibili-transcript.txt");
    const id = newId("art", new Date(), randomBytes);
    const file = StoredArtifact.parse({
      id, owner: { module: "execution", id: job.id }, key: `${id}.bin`, media_type: "text/plain",
      size: Buffer.byteLength(transcript), sha256: createHash("sha256").update(transcript).digest("hex"),
      status: "staged", private: false, created: new Date().toISOString(),
    });
    const path = "/v2/execution/artifacts";
    expect(StoredArtifact.parse(await (await f.api(path, "POST", file, f.runtime.token)).json()).status).toBe("staged");
    const upload = await fetch(new URL(`${path}/${file.id}`, f.hub.server.url), {
      method: "PUT", headers: { Authorization: `Bearer ${f.runtime.token}`, "Content-Type": "application/octet-stream" }, body: transcript,
    });
    expect(StoredArtifact.parse(await upload.json()).status).toBe("ready");
    const capture = await f.wait(fallback.capture.id);
    expect(capture).toMatchObject({ state: "ready", kind: "video", title: "合成视频 P2" });
    const original = await f.original(capture.entity!.id!);
    expect(original.frontmatter.extractor).toBe("bilibili-asr@1");
    expect(original.body).toMatch(/## 简介\n\n合成说明\n\n## (?:字幕（语音转写）|Subtitles \(speech transcription\))/);
    expect(original.body).toContain("**00:00:12** 第二句 &lt;字幕&gt;");
    expect(f.requests).toEqual(["https://b23.tv/blocked", "https://b23.tv/public", biliUrl + "/?p=2&utm_source=share"]);
  } finally { await f.close(); }
});

test("Bilibili link failures can be retried with pasted text without dispatching a command", async () => {
  const f = await fixture("Chinese", transcriptionEnv);
  try {
    const created = await f.create(biliUrl);
    const failed = await f.wait(created.capture.id);
    expect(failed).toMatchObject({ state: "failed", error: { code: "runtime_unavailable" } });
    expect((await f.command(failed, { op: "retry", content: { format: "text", body: "手动字幕" } })).status).toBe(200);
    const ready = await f.wait(created.capture.id);
    expect(ready).toMatchObject({ state: "ready", attempt: 2 });
    expect((await f.original(ready.entity!.id!)).body.trim()).toBe("手动字幕");
  } finally { await f.close(); }
});

test("a failed Bilibili job stays in execution history and Inbox without requiring attention", async () => {
  const f = await fixture("Chinese", transcriptionEnv);
  try {
    const runtime = (path: string, body: unknown) => f.api(`/v1/runtime/${path}`, "POST", body, f.runtime.token);
    RuntimeRegistered.parse(await (await runtime("register", {
      protocol_version: 2, name: "transcriber", engines: [], tags: [], max_concurrent: 1,
    })).json());
    const created = await f.create(biliUrl);
    await f.wait(created.capture.id, value => value.state === "extracting");
    const { jobs: [job] } = RuntimeSync.parse(await (await runtime("sync", { running: [], queued: [], outbox: 0 })).json());
    expect(job).toBeDefined();
    RuntimeAck.parse(await (await runtime("ack", { accepted: [job!.id] })).json());
    expect((await runtime("results", JobResult.parse({
      job: job!.id, lease: job!.lease, status: "failed", finished: new Date().toISOString(), exit_code: 1,
    }))).status).toBe(200);
    expect((await f.wait(created.capture.id)).state).toBe("failed");
    const overview = ExecutionOverview.parse(await (await f.api("/v2/execution/overview")).json());
    expect(overview.standalone_attention).toMatchObject({ total: 0, items: [] });
    expect(Job.parse(await (await f.api(`/v2/execution/jobs/${job!.id}`)).json()).status).toBe("failed");
    expect(NoticeList.parse(await (await f.api("/v2/notices")).json()).notices).toEqual([]);
    expect(f.hub.store.db.query("SELECT event FROM workbench_notice_sources WHERE event=?").get("turn:" + job!.id)).toBeNull();
  } finally { await f.close(); }
});

test("independent collection checks the platform before ASR and another capture completes while transcription waits", async () => {
  const f = await fixture("English", transcriptionEnv);
  try {
    const runtime = (path: string, body: unknown) => f.api(`/v1/runtime/${path}`, "POST", body, f.runtime.token);
    RuntimeRegistered.parse(await (await runtime("register", {
      protocol_version: 2, name: "transcriber", engines: [], tags: [], max_concurrent: 1,
    })).json());
    const submit = async (url: string, request_id = randomUUID()) => {
      const input = CollectionSubmit.parse({ request_id, entry: "extension", source: { kind: "link", url } });
      return Collection.parse(await (await f.api("/v2/collections", "POST", input)).json());
    };
    const get = async (id: string) => Collection.parse(await (await f.api(`/v2/collections/${id}`)).json());
    const wait = async (id: string, state: Collection["state"]) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const current = await get(id);
        if (current.state === state) return current;
        await Bun.sleep(10);
      }
      throw new Error(JSON.stringify(await get(id)));
    };
    const waiting = await submit(biliUrl);
    await wait(waiting.id, "collecting");
    const sync = async () => RuntimeSync.parse(await (await runtime("sync", { running: [], queued: [], outbox: 0 })).json());
    let jobs = (await sync()).jobs;
    for (let attempt = 0; !jobs.length && attempt < 100; attempt++) {
      await Bun.sleep(10);
      jobs = (await sync()).jobs;
    }
    expect(jobs.map(job => job.run)).toEqual([{ kind: "command", argv: [transcriptionEnv.LUMIO_BILIBILI_TRANSCRIPTION_COMMAND, biliUrl] }]);
    f.enablePlatformSubtitles();
    const request = randomUUID();
    const native = await submit(biliUrl + "?p=2", request);
    expect(await submit(biliUrl + "?p=2", request)).toMatchObject({ id: native.id });
    const ready = await wait(native.id, "completed");
    expect(ready.material).toMatchObject({ kind: "video", subtitles: "platform" });
    expect(ready.material?.text).toContain("Synthetic platform subtitle");
    expect(f.requests).toContain("https://api.bilibili.com/x/player/wbi/v2?aid=42&cid=2");
    expect((await get(waiting.id)).state).toBe("collecting");
    expect((await sync()).jobs.every(job => job.id === jobs[0]!.id)).toBe(true);
    expect((await f.api(`/v2/collections/${native.id}`, "GET", undefined, f.other.token)).status).toBe(404);
    expect((await f.api(`/v2/collections/${native.id}`, "GET", undefined, f.agent.token)).status).toBe(403);
  } finally { await f.close(); }
});

test("all collection entries use an Agent title and keep the page title in source information", async () => {
  const sourceTitle = "Synthetic basalts - Example Forum";
  const title = "Cooling experiment with synthetic basalts";
  const entries = ["extension", "desktop-tap", "desktop-hold", "iphone-save", "iphone-ask"] as const;
  const requests: Array<{ entry?: string; title?: string; text?: string; material?: { title: string; text: string } }> = [];
  const f = await fixture("English", {}, { async complete(input) {
    requests.push(JSON.parse(input.messages[1]!.content));
    expect(input.tools).toEqual([]);
    const content = input.messages[0]!.content.includes("single independent capture")
      ? { intents: [{ kind: "save" }], title } : { title };
    return { content: JSON.stringify(content), tool_calls: [] };
  } });
  try {
    f.replacePage((await readFixture("article.html")).replace("<title>Synthetic basalts</title>", `<title>${sourceTitle}</title>`));
    expect((await f.bind()).status).toBe(200);
    const checkSaved = async (id: string) => {
      const saved = await f.wait(id);
      expect(saved).toMatchObject({ state: "ready", title, card: "ready" });
      const note = await f.note(saved.entity!.id!);
      expect(note.note.title).toBe(title);
      expect(note.body).toContain("**原始标题** Synthetic basalts \\- Example Forum");
      expect((await f.note(saved.ai_note!)).note.title).toBe(title);
      expect((await f.original(saved.entity!.id!)).body).toContain("xenolithmarker");
    };
    for (const entry of entries) {
      const url = `${article}/${entry}`;
      let glance: string | undefined;
      if (entry !== "extension") {
        const form = new FormData();
        form.set("meta", JSON.stringify(GlanceCreate.parse({
          request_id: randomUUID(), captured: new Date().toISOString(), app: { name: "Synthetic browser" }, url,
          selection_text: "Synthetic selection",
        })));
        glance = Glance.parse(await (await fetch(new URL("/v2/glances", f.hub.server.url), {
          method: "POST", body: form, headers: { Authorization: `Bearer ${f.owner.token}` },
        })).json()).id;
      }
      const input = CollectionSubmit.parse({
        request_id: randomUUID(), entry, glance, source: { kind: "link", url },
        instruction: entry === "desktop-hold" || entry === "iphone-ask" ? "Save this for later" : undefined,
      });
      let result = Collection.parse(await (await f.api("/v2/collections", "POST", input)).json());
      for (let attempt = 0; attempt < 200 && result.state !== "completed" && result.state !== "failed"; attempt++) {
        await Bun.sleep(10);
        result = Collection.parse(await (await f.api(`/v2/collections/${result.id}`)).json());
      }
      expect(result).toMatchObject({ state: "completed", material: { title: sourceTitle } });
      await checkSaved(result.outcomes[0]!.capture!);
      const projection=InputProgress.parse(await (await f.api("/v2/desk/inputs")).json()).find(row=>row.request_id===input.request_id);
      const live=Collection.parse(await (await f.api("/v2/collections/"+result.id)).json());
      expect(projection?.items[0]).toMatchObject({capture:live.outcomes[0]!.capture,state:"ready",note:live.outcomes[0]!.resource!.id});
      const reading=SharedReading.parse(await (await f.api("/v2/desk/reading?note="+projection!.items[0]!.note)).json());
      expect(reading.original?.body).toContain("xenolithmarker");
    }
    await checkSaved((await f.create(`${article}/direct-inbox`)).capture.id);
    expect(requests.slice(0, entries.length).map(request => request.entry)).toEqual([...entries]);
    for (const request of requests.slice(0, entries.length)) {
      expect(request.material).toMatchObject({ title: sourceTitle, text: expect.stringContaining("xenolithmarker") });
    }
    expect(requests).toHaveLength(entries.length + 1);
    expect(requests.at(-1)?.text).toContain("xenolithmarker");
  } finally { await f.close(); }
});

test("a spoken capture can answer while the same owner has an active main turn", async () => {
  const began = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture("English", {}, { async complete(input) {
    if (input.messages[0]?.content.includes("single independent capture"))
      return { content: JSON.stringify([{ kind: "answer", text: "Synthetic capture answer" }]), tool_calls: [] };
    began.resolve();
    await release.promise;
    return { content: "Synthetic main answer", tool_calls: [] };
  } });
  let main: Promise<Response> | undefined;
  try {
    const { conversation } = AssistantMain.parse(await (await f.api("/v2/assistant/main", "POST", { request_id: randomUUID() })).json());
    main = f.api("/v2/assistant/chat", "POST", { request_id: randomUUID(), conversation, message: "Synthetic main question" });
    await began.promise;
    const form = new FormData();
    form.set("meta", JSON.stringify(GlanceCreate.parse({
      request_id: randomUUID(), captured: new Date().toISOString(), app: { name: "iPhone" }, selection_text: "Synthetic article evidence",
    })));
    const glance = Glance.parse(await (await fetch(new URL("/v2/glances", f.hub.server.url), {
      method: "POST", body: form, headers: { Authorization: `Bearer ${f.owner.token}` },
    })).json());
    const input = CollectionSubmit.parse({ request_id: randomUUID(), entry: "iphone-ask", glance: glance.id, instruction: "What does this mean?" });
    const submitted = Collection.parse(await (await f.api("/v2/collections", "POST", input)).json());
    let result = submitted;
    for (let attempt = 0; attempt < 200 && result.state !== "completed"; attempt++) {
      await Bun.sleep(10);
      result = Collection.parse(await (await f.api(`/v2/collections/${submitted.id}`)).json());
    }
    expect(result).toMatchObject({ state: "completed", answer: "Synthetic capture answer", material: { kind: "screen" } });
  } finally { release.resolve(); await main; await f.close(); }
});

test("paper network failures have one bounded second GET, never retry a rejection or cancellation",async()=>{
 let requests=0,lookups=0;
 const next=async(status:number)=>{
  requests=lookups=0;
  const network:CaptureNetwork={
   async lookup(){lookups++;return ["93.184.216.34"]},
   async request(){requests++;if(requests===1&&!status)throw Error("connection reset");return response("synthetic",requests===1?status:200)}
  };
  return fetchPaper(article,new AbortController().signal,network);
 };
 for(const status of [0,503]){
  expect((await next(status)).body).toBe("synthetic");
  expect([lookups,requests]).toEqual([2,2]);
 }
 for(const status of [401,403,404,429]){
  await expect(next(status)).rejects.toThrow();
  expect(requests).toBe(1);
 }
 const controller=new AbortController();
 requests=0;
 await expect(fetchPaper(article,controller.signal,{async lookup(){return ["93.184.216.34"]},
  async request(){requests++;controller.abort();throw Error("cancel")}})).rejects.toThrow();
 expect(requests).toBe(1);
});

test("only owner-scoped assistant paper receipts are visible; retry reuses the failed capture",async()=>{
 const f=await fixture();
 try{
 const inbox=f.hub.modules.inbox;
 const owner=f.owner.actor.id;
 const cap=await inbox.submitMaterial(owner,{channel:"web",request_id:"import:"+randomUUID(),url:"https://arxiv.org/abs/2611.09999"});
 const failed=await f.wait(cap.id);
 expect(failed.state).toBe("failed");
 expect(inbox.importedPaper(owner,cap.id).id).toBe(cap.id);
 expect(()=>inbox.importedPaper(f.other.actor.id,cap.id)).toThrow();
 const request=randomUUID();
 const retry=()=>inbox.retryPaper(f.hub.store.recoveryIdentity(owner),cap.id,failed.revision,request,async()=>{});
 expect((await retry()).attempt).toBe(2);
 await f.wait(cap.id);
 expect((await retry()).attempt).toBe(2);
 expect((await f.get(cap.id)).attempt).toBe(2);
 const web=await f.create(article);
 expect(()=>inbox.importedPaper(owner,web.capture.id)).toThrow();
 }finally{await f.close()}
});
