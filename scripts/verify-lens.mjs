// Optional integration check. See apps/mobile/rayneo/README.md for the isolated test dependencies.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { startHub } from "../apps/hub/src/server.ts";
import { readConfig } from "../apps/hub/src/config.ts";
import { buildAssets } from "../apps/web/src/build.ts";
import { WEB_CSP, webFiles } from "../apps/web/src/page.ts";
import { boot, receiverUrl } from "../apps/mobile/rayneo/tests/receiver.mjs";
const [deps, reference, mode = "classic", engine = "webkit"] = process.argv.slice(2);
if (!deps || !reference) throw Error("Expected test dependency directory and pinned OpenRayneo checkout");
const { mount } = await import(resolve(reference, "src/protocol.ts"));
const { chromium, webkit } = createRequire(resolve(deps, "package.json"))("playwright-core");
import { mkdtemp, rm } from "node:fs/promises";
import assert from "node:assert/strict";
const home = await mkdtemp(tmpdir() + "/pwa-");
const hub = await startHub(
  { ...readConfig({ HOME: home, LUMIO_STATE_DIR: home + "/state" }), hostname: "127.0.0.1", port: 0 },
  {
    web: { files: webFiles(await buildAssets(), { apiBase: "" }), csp: WEB_CSP },
    assistantModel: {
      async complete() {
        return { content: "第一句。" + "这是给镜片的合成回答。".repeat(20) + "末句", tool_calls: [] };
      },
    },
    assistantHome: home + "/assistant",
    log() {},
  },
);
let browser;
try {
  const origin = hub.server.url.origin;
  const actor = hub.store.createActor("synthetic-lens", "human");
  const token = hub.store.createToken("synthetic-lens", actor.name);
  const post = async (path, data) => {
    const r = await fetch(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ request_id: crypto.randomUUID(), ...data }),
    });
    assert.equal(r.status, 200);
    return await r.json();
  };
  const { conversation } = await post("/v2/assistant/main", {});
  await post("/v2/assistant/chat", { conversation, message: "这是合成问题，不要投送" });
  browser =
    engine === "webkit"
      ? await webkit.launch({ headless: true })
      : await chromium.launch({
          executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          headless: true,
          args: ["--disable-background-networking"],
        });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: "zh-CN",
  });
  await page.route("**/*", (r) => (new URL(r.request().url()).origin === origin ? r.continue() : r.abort()));
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.name));
  const ops = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/lens/control")) ops.push(req.postDataJSON().action);
  });

  await page.addInitScript(
    ({ token, mode }) => {
      const hub = location.origin;
      sessionStorage.setItem(
        "lumio.web.login.v1:" + encodeURIComponent(hub),
        JSON.stringify({ version: 1, hub, token }),
      );
      localStorage.setItem("lumio.web.dock-open", "1");
      localStorage.setItem("lumio.web.lang", "zh");
      localStorage.setItem("lumio.web.interface", mode);
    },
    { token, mode },
  );
  await page.goto(origin);
  if (mode === "desk") await page.locator(".pd-whisper-disc-btn").click();
  await page.locator(".lens-open:visible").first().click();
  assert.deepEqual(ops, []);
  const panel = page.locator(".lens-panel");
  const btn = (label) => panel.getByRole("button", { name: label, exact: true });
  await page.keyboard.press("ArrowRight");
  await panel.getByText("已识别按键 · 下一页").waitFor();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  assert.deepEqual(ops, []);
  await btn("生成投送码").click();
  await panel.locator("code").waitFor({ state: "visible" });
  let code = await panel.locator("code").textContent();
  assert.equal(code.length, 22);
  let frames = 0;
  const checked = [];
  const h = await boot(async (url, opts) => {
    assert.equal(url, receiverUrl);
    const res = await fetch(origin + "/v2/lens/receive", opts);
    if (res.ok) {
      const frame = await res.clone().json();
      if (frame.card.type === "ui.mount") checked.push(mount(frame.card).rev);
      frames++;
    }
    return res;
  });
  h.pair(code);
  await page.waitForFunction(() => !document.querySelector(".lens-buttons button:nth-child(4)").disabled);
  assert.equal(h.lens(), "");
  assert(!ops.includes("show"));
  const step = async (key, expected) => {
    const sent = page.waitForResponse(
      (r) => r.url().endsWith("/lens/control") && ["show", "clear"].includes(r.request().postDataJSON()?.action),
    );
    if (key === "上一页") await btn(key).click();
    else await page.keyboard.press(key);
    assert.equal((await sent).status(), 200);
    h.tick();
    const end = Date.now() + 4000;
    while (!expected.test(h.lens()) && Date.now() < end) await Bun.sleep(20);
    assert.match(h.lens(), expected);
    assert(!h.lens().includes("合成问题"));
  };
  await panel.locator(".lens-preview").focus();
  await step("Enter", /第一句/);
  await step("PageDown", /2\//);
  await step("上一页", /第一句/);
  h.tick();
  await panel.getByText("镜片应用已接收本页").waitFor();
  await step("Space", /^$/);
  await step("Space", /第一句/);
  await step("PageDown", /2\//);
  await step("PageDown", /3\//);
  await step("PageDown", /末句$/);
  await step("Escape", /^$/);
  assert(checked.length >= 7);
  assert.deepEqual(errors, []);
  await btn("断开连接").click();
  await btn("生成投送码").waitFor({ state: "visible" });
  console.log("PASS", mode, engine, "PWA + synthetic chat + Hub + RPK + upstream mount", frames, ops.join(","));
} finally {
  await browser?.close();
  await hub.stop(0);
  await rm(home, { recursive: true, force: true });
}
