// Run via ../serve-discussion-layout.ts. Each same-origin frame is a real CSS viewport.
import { PersonalProposal, PersonalProposalDecision, PersonalView } from "@lumio/schema";
import { deskApprovalFixtures } from "./desk-approval-fixtures.ts";
import { t } from "../../src/client/i18n.ts";
import { createSession } from "../../src/client/api.ts";
import { mountWorkbench } from "../../src/client/desk/frontend.tsx";
import { DraftStore, useDrafts } from "../../src/client/drafts.ts";

const app = document.getElementById("app")!;
const longTitle = "跨语言检索实验 · 第二轮样本筛选与误差分析、复核计划和后续安排";
const widths = [320, 390, 768, 820, 859, 860, 995, 996, 1024, 1060, 1280, 1440, 1920];
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

const runTitle = "修复 Lumio 示例书桌未显示讨论选项的问题";
const longRunTitle = longTitle + "X".repeat(110);
const runCase = new URLSearchParams(location.search).get("run");

function mount(topic: boolean) {
  const session = createSession(undefined, () => {});
  const id = "desk_00000000000000000000000001";
  const other = "desk_00000000000000000000000002";
  const note = { id: "idea_00000000000000000000000001", type: "idea", path: "ideas/example.md", title: "观察记录" };
  const paper = { kind: "note", id: note.id, title: note.title };
  let doc = { document: { note, frontmatter: {}, body: "第一组样本已经完成初步标注。" }, revision: "test" };
  const otherPaper = { ...paper, id: "idea_00000000000000000000000002", title: "第二组样本" };
  const third = { ...paper, id: "idea_00000000000000000000000003", title: "第三组样本" };
  const spread = location.search.includes("spread");
  // Exercise the interval between desk metadata and the editable note arriving.
  const loaded = spread ? new Promise<void>(resolve => {
    window.addEventListener("release-documents", () => resolve(), { once: true });
  }) : Promise.resolve();
  if (spread) doc.document.body = "第一组样本已经完成初步标注。\n\n".repeat(45);
  const second = { ...doc, document: { ...doc.document,
    note: { ...note, id: otherPaper.id, title: otherPaper.title },
    body: "# 第二组样本\n\n第二组样本需要复核。\n\n# 结论\n\n保留其他标题。",
  } };
  const reads = new Map<string, number>();
  const documentFor = (id: string) => id === otherPaper.id ? second : id === third.id
    ? { ...doc, document: { ...doc.document, note: { ...note, id: third.id, title: third.title } } } : doc;
  const desk = {
    revision: 1, active_desk: topic ? id : "free", desks: { free: [], [id]: spread ? [paper, otherPaper, third] : [paper], [other]: [paper] },
    topics: [
      { id, title: "布局测试", scope: "", watching: [], excluded: [] },
      { id: other, title: longTitle, scope: "", watching: [], excluded: [] },
    ],
  };
  const job = "job_00000000000000000000000001";
  const report = { job, finished: "2026-12-17T10:01:00Z", request_id: "layout-1", round: 1, title: "检查",
    task: "task_00000000000000000000000001", status: "done", summary: "原始报告" };
  const utterance = { id: job, job, request_id: report.request_id, created: report.finished, content: "Lumio **已核实**。" };
  const empty = async () => [];
  session.hub.attention = empty;
  const proposals = spread ? deskApprovalFixtures() : [];
  if (spread) session.hub.personalView = async () => PersonalView.parse({
    timezone: "Asia/Singapore", model_ready: true, sync_ok: true, events: [], todos: [], journal: [], proposals,
  });
  if (spread) session.hub.personalDecide = async input => {
    const { proposal, decision } = PersonalProposalDecision.parse(input);
    const item = proposals.find(p => p.id === proposal && p.status === "pending");
    if (!item) throw Error("Duplicate or unknown decision");
    item.status = decision === "approve" ? "approved" : "rejected";
    app.dataset.decisions = proposals.map(p => p.status).join(",");
    return PersonalProposal.parse(item);
  };
  Object.assign(session.client, {
    executionOverview: async () => ({ standalone_attention: { total: 0 } }), jobAttention: empty,
    supportsTopics: () => true, supportsSharedInput: () => true,
    deskState: async () => desk, saveDeskState: async () => desk, deskBrief: async () => ({ signals: [] }),
    mainInputs: async (request: { action: string; message: string; request_id: string }) => {
      if (request.action !== "accept") return { items: [] };
      app.dataset.sent = request.message;
      return { items: [{ request_id: request.request_id, status: "done" }] };
    },
    jobs: empty, workTasks: empty, workProjects: empty, proposals: empty, inputProgress: async () => [{
      request_id: "old", created: report.finished, items: [{ kind: "link", name: "过去收到的链接", state: "ready" }],
    }],
    captures: async () => ({ captures: [] }),
    search: async () => ({ hits: [] }), notices: async () => ({ notices: [] }),
    readingFeed: undefined, readings: async () => [{ job, status: "done", desk: other, sources: [] }],
    show: async (key: string) => {
      reads.set(key, (reads.get(key) ?? 0) + 1);
      if (spread && key === third.id) app.dataset.thirdReads = String(reads.get(key));
      await loaded; return documentFor(key).document; },
    knowledgeDocument: async (key: string) => documentFor(key),
    updateNote: async (_id: string, { title, body }: { title: string; body: string }) => {
      doc = { document: { ...doc.document, note: { ...note, title }, body }, revision: doc.revision + "1" };
      return doc;
    },
    links: async () => ({ incoming: [] }), deskAnnotations: async () => ({ annotations: [] }),
    sharedReading: undefined, imageHostingSettings: async () => ({}),
    assistantMain: async () => ({ conversation: "conv_00000000000000000000000001" }),
    conversationMessages: async () => ({ messages: [] }),
    discussion: async () => ({
      ...(topic && !spread && { utterances: [utterance], work: [report] }),
      items: [1, 2, 3].map(turn => ({
      ...(topic && turn === 1 && {
        work: [report],
        research: { mode: "answer", job, state: "done", output: { answer: "原始建议", citations: [] } },
      }),
      turn, request_id: "layout-" + turn, status: "done",
      question: { content: "问题 " + turn, created: "2026-12-17T10:00:00Z" },
      answer: { content: "跨页阅读时保留当前讨论。" },
    })) }),
  });
  if (runCase) {
    const task = {
      id: report.task, title: runCase === "long" ? longRunTitle : runTitle,
      outcome: "open", turn: { holder: "codex", reason: "working" }, references: [], tags: [], blocked_by: [], dependencies: [],
    };
    const run = {
      spec: { id: job, source: { task: task.id, round: 1 }, runtime: "act_00000000000000000000000001",
        run: { kind: "agent", engine: "codex" }, created: new Date(Date.now() - 600000).toISOString() },
      status: runCase === "queued" ? "queued" : "running",
    };
    Object.assign(session.client, {
      jobs: async (status: string) => status === run.status ? [run] : [],
      job: async (id: string) => { app.dataset.opened = id; return run; },
      jobArtifacts: empty,
      cancelJob: async (id: string) => { app.dataset.stopped = id; },
      workTasks: async () => ["missing", "late"].includes(runCase) ? [] : [task],
      workTask: async (id: string) => {
        app.dataset.task = id;
        if (runCase === "missing") throw new Error("missing");
        if (runCase === "late") await new Promise(resolve => window.addEventListener("release-task", resolve, { once: true }));
        return { task, comments: [], executions: [], dependents: [], children: [], turns: [] };
      },
    });
  }
  useDrafts(new DraftStore(location.search, sessionStorage));
  mountWorkbench(app, session, ["Demo"], () => {}, async () => false);
}

async function verify() {
  const status = document.createElement("div");
  const view = document.createElement("iframe");
  view.style.cssText = "border:0;display:block;transform-origin:top left";
  app.append(status, view);
  let checks = 0, maxError = 0;
  const get = (selector: string) => {
    const el = view.contentDocument!.querySelector<HTMLElement>(selector);
    if (!el) throw new Error("Missing " + selector);
    return el;
  };
  const box = (selector: string) => get(selector).getBoundingClientRect();
  const assert = (ok: boolean, why: string) => { if (!ok) throw new Error(status.textContent + " " + why); };
  function check() {
    const pill = box(".pd-whisper-pill");
    assert(box(".pd-whisper-input").width >= 96, "composer squeezed");
    const error = Math.abs(pill.left + pill.width / 2 - view.contentWindow!.innerWidth / 2);
    maxError = Math.max(maxError, error);
    assert(error <= 1, "center error " + error);
    checks++;
  }
  async function settle() {
    for (let i = 0; i < 3; i++) { await frame(); check(); }
  }
  function reachable(selector: string) {
    const r = box(selector);
    const hit = view.contentDocument!.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    assert(!!hit && get(selector).contains(hit), "covered " + selector);
  }
  function checkDesk(name: string) {
    const selector = get(".pd-root").dataset.discussion === "overlay"
      ? ".pd-disc-title .pd-current-desk" : ".pd-top-center .pd-current-desk";
    const label = get(selector);
    // A docked discussion can leave only 660px for the toolbar on a wide display.
    // Check the actual interactive rectangles, including the compact search button.
    if (get(".pd-root").dataset.discussion !== "overlay") {
      const bar = get(".pd-topbar");
      const bounds = bar.getBoundingClientRect();
      const controls = [...bar.querySelectorAll("button")].map(b => b.getBoundingClientRect())
        .filter(r => r.width && r.height).sort((a, b) => a.left - b.left);
      assert(controls.length > 1, "missing toolbar controls");
      for (const [i, r] of controls.entries()) {
        assert(r.left >= bounds.left && r.right <= bounds.right, "clipped toolbar button");
        if (i) assert(r.left >= controls[i - 1]!.right - 0.5, "overlapping toolbar buttons");
      }
    }
    assert(label.title === name && get(selector + " bdi").textContent === name, "wrong desk label");
    assert(get(".pd-topbar .pd-current-desk bdi").textContent === name, "switcher out of sync");
    if (get(".pd-root").dataset.discussion !== "overlay") reachable(".pd-desk-status-btn");
    const rect = box(selector + " bdi");
    assert(rect.width > 24 && rect.left >= 0 && rect.right <= view.clientWidth && rect.top >= 0, "clipped label");
    reachable(selector + " bdi");
  }
  async function verifyComposer() {
    const field = get("textarea.pd-whisper-input") as HTMLTextAreaElement;
    const single = field.clientHeight;
    const enter = (options: KeyboardEventInit = {}) =>
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options }));
    const insert = (value: string) => field.ownerDocument.execCommand("insertText", false, value);
    field.focus();
    insert("第一行第三行");
    field.setSelectionRange(3, 3);
    assert(enter({ isComposing: true }) && enter({ keyCode: 229 }), "IME Enter intercepted");
    // Synthetic keys have no default action. Exercise native insertion at the same caret.
    assert(enter({ shiftKey: true }), "Shift+Enter intercepted");
    insert("\n第二行\n");
    await settle();
    const message = "第一行\n第二行\n第三行";
    assert(field.value === message && field.clientHeight > single, "multiline draft lost or clipped");
    assert(!enter(), "Enter did not submit");
    for (let i = 0; i < 120 && !get("#app").dataset.sent; i++) await frame();
    await settle();
    assert(get("#app").dataset.sent === message && !field.value && field.clientHeight === single,
      "wrong message or composer did not reset");
    insert("自动折行".repeat(100));
    await settle();
    assert(field.clientHeight > single && field.scrollWidth <= field.clientWidth, "soft wrap failed");
    field.select();
    insert("长段落\n".repeat(40));
    await settle();
    const expanded = field.clientHeight;
    view.height = "320";
    await settle();
    assert(field.clientHeight < expanded && field.scrollHeight > expanded, "draft not capped for keyboard");
    assert(field.scrollTop + field.clientHeight >= field.scrollHeight - 1, "last line unreachable");
    reachable(".pd-whisper-pill > button:first-child");
    reachable(".pd-target-trigger");
    reachable(".pd-whisper-send");
    view.height = "600";
    await settle();
    field.scrollTop = 0;
    assert(field.scrollTop === 0, "cannot scroll back to start");
    field.select();
    field.ownerDocument.execCommand("delete");
    await settle();
    assert(!field.value && field.clientHeight === single, "clear did not shrink composer");
  }
  async function verifyOpen(width: number, preferred: number) {
    // The toolbar animates its inset when the discussion opens or resizes.
    await frame();
    await Promise.all(get(".pd-top-center").getAnimations().map(animation => animation.finished));
    await settle();
    checkDesk(get(".pd-topbar .pd-current-desk bdi").textContent!);
    const rail = box(".pd-discussion");
    const docked = width >= 996;
    const expected = docked ? Math.min(width - 660, preferred) : width;
    assert(Math.abs(rail.width - expected) < 1, "rail width " + rail.width + " expected " + expected);
    // Note viewport hints can arrive after the initial layout. Let ResizeObserver
    // reserve the new composer height before checking the footer.
    for (let i = 0; i < 5 && box(".pd-disc-footer").bottom > box(".pd-whisper-wrap").top; i++) await frame();
    const top = box(".pd-whisper-wrap").top;
    assert(box(".pd-disc-body").height > 0 && box(".pd-disc-footer").bottom <= top, "covered timeline");
    reachable(".pd-disc-footer button:last-child");
    reachable(".pd-whisper-pill button[type=submit]");
    if (docked) {
      reachable(".pd-disc-handle");
      assert(box(".pd-disc-handle").bottom <= top, "covered resize handle");
      // The toolbar follows a resized rail with a CSS transition.
      await Promise.allSettled(get(".pd-top-center").getAnimations().map(animation => animation.finished));
      const hud = box(".pd-top-center");
      assert(Math.abs(hud.left + hud.width / 2 - rail.left / 2) <= 1, "toolbar moved");
      assert(Math.abs(box(".pd-viewport").right - rail.left) <= 1, "paper moved");
    }
  }
  // ?verify-runs exercises the discussion card and its actual reference pane without a Hub.
  if (location.search === "?verify-runs") {
    for (const width of [320, 390, 1440]) {
      for (const scenario of ["normal", "long", "queued", "missing", "late"]) {
        status.textContent = scenario + " " + width;
        view.width = String(width);
        view.height = "720";
        await new Promise<void>(resolve => {
          view.onload = () => resolve();
          view.src = "/?run=" + scenario;
        });
        const doc = view.contentDocument!;
        const data = get("#app").dataset;
        async function waitFor(selector: string, text?: string) {
          for (let i = 0; i < 180; i++) {
            const el = doc.querySelector<HTMLElement>(selector);
            if (el && (!text || el.textContent === text)) return el;
            await frame();
          }
          throw new Error(status.textContent + " missing " + selector + " " + text);
        }
        (await waitFor(".pd-whisper-disc-btn")).click();
        (await waitFor(".pd-disc-tabs button:last-child")).click();
        const expected = scenario === "long" ? longRunTitle : scenario === "missing" ? t("Task title unavailable") : runTitle;
        const card = ".pd-activity .pd-job-title";
        const initial = scenario === "late" ? t("Loading…") : expected;
        await waitFor(card, initial);
        const checkWidth = (selector: string) => {
          const el = get(selector);
          assert(el.scrollWidth <= el.clientWidth + 1, "overflow in " + selector);
          assert(!/(task|job|act)_/.test(el.innerText), "visible internal ID");
        };
        checkWidth(".pd-activity");
        reachable(card);
        if (scenario === "queued") {
          get(".pd-activity article div:last-child button:last-child").click();
          await settle();
        }
        get(scenario === "queued" ? ".pd-activity article div:last-child button" : card).click();
        const pane = ".kind-job ";
        await waitFor(pane + ".pd-front h1", initial);
        await waitFor(pane + ".pd-job-info");
        if (scenario === "late") {
          await frame();
          view.contentWindow!.dispatchEvent(new Event("release-task"));
          await waitFor(pane + "h1", expected);
          if (width === 1440) await waitFor(card, expected);
        }
        await settle();
        checkWidth(pane + ".pd-pane-content");
        const actions = pane + ".pd-sheet-actions button";
        const meta = box(pane + ".pd-sheet-meta");
        const first = box(actions);
        assert(meta.right <= first.left || meta.bottom <= first.top, "actions overlap");
        assert(box(pane + ".pd-sheet-bar").bottom <= box(pane + "h1").top, "title overlap");
        for (let i = 1; i <= 3; i++) reachable(actions + ":nth-child(" + i + ")");
        get(actions + ":nth-child(2)").click();
        const raw = JSON.parse((await waitFor(pane + "pre")).textContent!);
        assert(raw.spec.id === data.opened && raw.spec.runtime.startsWith("act_"), "wrong job");
        if (scenario === "queued") {
          const input = get(".pd-whisper-input") as HTMLTextAreaElement;
          assert(input.value.includes(raw.spec.id), "wrong discussion target");
        }
        get(actions + ":nth-child(2)").click();
        await waitFor(pane + "h1", expected);
        get(actions).click();
        await frame();
        assert(data.stopped === raw.spec.id, "wrong stop target");
        if (scenario === "normal") {
          assert(!data.task, "unnecessary task request");
          get(pane + ".pd-link-btn").click();
          for (let i = 0; i < 60 && !data.task; i++) await frame();
          assert(data.task === raw.spec.source.task, "wrong task");
        } else {
          get(actions + ":last-child").click();
          await frame();
          assert(!doc.querySelector(pane), "close failed");
        }
      }
    }
    status.textContent = "PASS · 15 run layouts";
    return;
  }
  // ?preview=1280 leaves the frame open for native pointer dragging and screenshot review.
  const preview = Number(new URLSearchParams(location.search).get("preview"));
  for (const page of preview ? ["topic"] : ["home", "topic"]) {
    for (const width of preview ? [preview] : widths) {
      status.textContent = page + " " + width;
      view.width = String(width);
      view.height = "600";
      view.style.transform = "scale(" + Math.min(1, (innerWidth - 8) / width) + ")";
      const url = "/?" + page + "&" + width;
      new DraftStore(url.slice(1), sessionStorage).clear();
      async function load() {
        await new Promise<void>(resolve => {
          view.onload = () => resolve();
          view.src = url;
        });
        const title = page === "home" ? "自由书桌" : "布局测试";
        for (let i = 0; i < 120 && view.contentDocument!.querySelector(".pd-topbar .pd-current-desk bdi")?.textContent !== title; i++) await frame();
        assert(get(".pd-topbar .pd-current-desk bdi").textContent === title, "wrong desk");
        await settle();
        checkDesk(title);
        const bubble = view.contentDocument!.querySelector<HTMLElement>("[data-speech] button");
        if (bubble) {
          assert(get("[data-speech] strong").textContent === "已核实", "missing notification formatting");
          bubble.click();
        } else get(".pd-whisper-disc-btn").click();
      }
      await load();
      await verifyOpen(width, 410);
      if (preview) {
        const observe = () => {
          if (!view.isConnected) return;
          check();
          const rail = view.contentDocument!.querySelector(".pd-discussion");
          status.textContent = width + "px · rail " + (rail?.getBoundingClientRect().width ?? 0) +
            "px · max center error " + maxError + "px";
          requestAnimationFrame(observe);
        };
        return observe();
      }
      await verifyComposer();
      if (page === "topic") {
        assert(!view.contentDocument!.querySelector("[data-speech]"), "double reply");
        assert(view.contentDocument!.querySelectorAll("[data-utterance]").length === 1, "duplicate delivery");
        assert(get("[data-utterance] strong").textContent === "已核实", "missing Lumio Markdown");
        const body = get(".pd-disc-body");
        assert(!body.innerText.includes("原始"), "raw report escaped details");
        assert(get(".pd-run-details").textContent!.includes("原始建议"), "missing research details");
        assert(get(".pd-run-details").textContent!.includes("原始报告"), "missing task details");
        get("[data-utterance] .pd-disc-origin").click();
        await settle();
        assert(body.scrollTop < 20, "original turn not located");
        get(".pd-disc-footer button:last-child").click();
        await settle();
        assert(body.scrollTop > 0, "latest Lumio message not located");
        const switchDesk = async (key: string, name: string) => {
          view.contentWindow!.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true }));
          for (let i = 0; i < 120 && get(".pd-topbar .pd-current-desk bdi").textContent !== name; i++) await frame();
          await settle();
          checkDesk(name);
        };
        const color = () => get(".pd-root").style.getPropertyValue("--current-desk-color");
        const initial = color();
        await switchDesk("ArrowDown", longTitle);
        assert(initial !== color(), "desk mark did not change");
        get(".pd-whisper-input").focus();
        await settle();
        checkDesk(longTitle);
        await switchDesk("ArrowUp", "布局测试");
        assert(initial === color(), "desk mark not restored");
      }
      if (width >= 996) {
        const handle = get(".pd-disc-handle");
        // Untrusted pointer events cannot acquire native capture. Only emulate that browser
        // state here. Exercise the actual pointer handler, persistence and CSS at each step.
        handle.hasPointerCapture = () => true;
        for (const target of [336, 380, 512, 660]) {
          handle.dispatchEvent(new PointerEvent("pointermove", { clientX: width - target, bubbles: true }));
          await verifyOpen(width, target);
        }
        Reflect.deleteProperty(handle, "hasPointerCapture");
        for (const key of ["ArrowRight", "ArrowLeft"]) {
          for (let step = 0; step < 15; step++) {
            handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
            await frame();
            check();
          }
          await verifyOpen(width, key === "ArrowRight" ? 336 : 660);
        }
        await load();
        await verifyOpen(width, 660);
      }
      view.height = "320";
      const files = new DataTransfer();
      for (let n = 0; n < 8; n++) files.items.add(new File(["test"], "attachment-" + n + "-long-file-name.txt"));
      get(".pd-whisper-pill").dispatchEvent(new DragEvent("drop", { dataTransfer: files, bubbles: true }));
      await verifyOpen(width, 660);
      assert(box(".pd-whisper-wrap").height > box(".pd-whisper-pill").height, "attachments missing");
      const body = get(".pd-disc-body");
      body.scrollTop = 0;
      get(".pd-disc-footer button:last-child").click();
      assert(body.scrollTop > 0 && box(".pd-disc-body article:last-child").top < box(".pd-disc-body").bottom, "jump failed");
      const editor = get(".pd-whisper-input") as HTMLTextAreaElement;
      editor.focus();
      editor.ownerDocument.execCommand("insertText", false, "键盘缩小视口\n".repeat(12));
      await verifyOpen(width, 660);
      get(".pd-disc-title button").click();
      await settle();
      assert(!view.contentDocument!.querySelector(".pd-discussion"), "did not close");
      if (page === "topic") {
        view.height = "600";
        get(".pd-desk-row:not([inert]) [data-reading]").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await settle();
        get(".pd-editor-host [contenteditable=true]").focus();
        checkDesk("布局测试");
      }
    }
  }
  status.textContent = "continuous strip";
  view.width = "1360";
  view.height = "820";
  view.style.transform = "scale(" + Math.min(1, (innerWidth - 8) / 1360) + ")";
  await new Promise<void>(resolve => {
    view.onload = () => resolve();
    view.src = "/?spread";
  });
  const doc = view.contentDocument!;
  const handle = ".pd-pane.active .pd-drag-handle";
  for (let i = 0; i < 120 && !doc.querySelector(handle); i++) await frame();
  const beforeLoad = box(handle);
  view.contentWindow!.dispatchEvent(new Event("release-documents"));
  for (let i = 0; i < 120 && doc.querySelectorAll(".pd-desk-row:not([inert]) .pd-title-input").length !== 3; i++) await frame();
  await settle();
  assert(doc.querySelectorAll(".pd-desk-row:not([inert]) .pd-title-input").length === 3, "editor controls missing");
  const hit = doc.elementFromPoint(beforeLoad.x + beforeLoad.width / 2, beforeLoad.y + beforeLoad.height / 2);
  assert(get(handle).contains(hit) && Math.abs(box(handle).left - beforeLoad.left) <= 1,
    "drag handle shifted when editor loaded");
  assert(!doc.querySelector(".pd-material-index, .pd-spine, .pd-split-gutter"), "redundant controls");
  const composer = get(".pd-whisper-wrap");
  assert(!/正在阅读|后台精读|过去收到的链接/.test(composer.textContent!), "stale status above input");
  get('button[aria-label="桌角"]').click();
  await settle();
  const tray = get('aside[aria-label="桌角托盘"]');
  const tabs = tray.querySelectorAll<HTMLButtonElement>(".pd-seg-btn");
  const count = () => doc.querySelector('[aria-label="桌角"] .pd-hud-count')?.textContent;
  assert(!doc.getElementById("app")!.dataset.decisions && count() === "2", "missing personal approvals");
  assert(tray.innerText.includes("Design review") && tray.innerText.includes("Send meeting agenda"), "missing titles");
  get("aside article summary").click();
  await settle();
  assert(tray.innerText.includes("personal.event.create"), "missing proposed operation");
  for (const [action, remaining] of [["primary", "1"], ["danger", undefined]] as const) {
    get("aside article .pd-btn-" + action).click();
    await settle();
    assert(count() === remaining, "stale personal approval count");
  }
  assert(doc.getElementById("app")!.dataset.decisions === "approved,rejected" &&
    !tray.querySelector("article") && tray.innerText.includes("暂无待处理事项"), "stale approval actions");
  tabs[1]!.click();
  await settle();
  get('[title="最近接收"]').click();
  await settle();
  assert(tray.textContent!.includes("过去收到的链接"), "input history unavailable");
  tabs[2]!.click();
  await settle();
  assert(tray.textContent!.includes("后台精读"), "reading history unavailable");
  get(".pd-popover-header .pd-icon-btn").click();
  await settle();
  get(".pd-target-trigger").click();
  await settle();
  get(".pd-target-menu");
  get(".pd-target-trigger").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await settle();
  assert(!doc.querySelector(".pd-target-menu, .pd-viewport.in-overview"), "Escape should only dismiss the target menu");
  const stage = get(".pd-stage");
  const [left, right, last] = Array.from(stage.querySelectorAll<HTMLElement>(".pd-pane"));
  if (!left || !right || !last) throw new Error("missing sheets");
  const inside = (sheet: HTMLElement) => {
    const r = sheet.getBoundingClientRect(), bounds = stage.getBoundingClientRect();
    return Math.min(r.right, bounds.right) - Math.max(r.left, bounds.left) >= r.width * .95;
  };
  assert(inside(left) && inside(right) && !inside(last), "first pair");
  assert(stage.scrollWidth > stage.clientWidth, "no native horizontal overflow");
  assert(!right.querySelector("[data-reading]")?.textContent?.includes("第二组样本第二组样本"), "duplicate title");
  assert(right.querySelector("[data-reading] h2")?.textContent === "结论", "incorrect heading suppression");
  right.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await settle();
  assert(get(".pd-target-trigger").title.includes("第二组样本"), "wrong input target");
  get(".pd-whisper-disc-btn").click();
  await verifyOpen(1360, 410);
  assert(inside(left) && inside(right), "two visible sheets at 950px");
  view.width = "1024";
  await settle();
  assert(inside(right) && !inside(left) && !inside(last), "wrong focus after narrowing");
  assert(view.contentWindow!.getComputedStyle(get(".pd-pane-content")).overscrollBehaviorX === "auto",
    "paper traps horizontal gestures");
  assert(get(".pd-target-trigger").title.includes("第二组样本"), "lost right focus");
  view.width = "1360";
  await settle();
  assert(inside(right) && right.isConnected, "remounted or lost focus on resize");
  stage.scrollLeft = stage.scrollWidth;
  await settle();
  assert(!inside(left) && inside(right) && inside(last), "last pair unreachable");
  last.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await settle();
  assert(get(".pd-target-trigger").title.includes("第三组样本"), "wrong target after scrolling");
  const down = (key: string) =>
    view.contentWindow!.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true }));
  const waitForDesk = async (name: string) => {
    for (let i = 0; i < 120 && get(".pd-topbar .pd-current-desk bdi").textContent !== name; i++) await frame();
    assert(get(".pd-topbar .pd-current-desk bdi").textContent === name, "failed desk change to " + name);
    await settle();
  };
  const scroll = last.querySelector<HTMLElement>(".pd-pane-content")!;
  scroll.scrollTop = 440;
  await settle();
  const before = scroll.scrollTop;
  assert(before > 0, "test paper not scrollable");
  const readsBefore = doc.getElementById("app")!.dataset.thirdReads;
  down("ArrowUp");
  await waitForDesk("自由书桌");
  assert(!doc.querySelector(".pd-desk-row:not([inert]) .pd-stage"), "free desk not empty");
  assert(stage.isConnected && !!stage.closest('[inert][aria-hidden="true"]'), "parked desk missing or interactive");
  down("ArrowDown");
  await waitForDesk("布局测试");
  for (let i = 0; i < 120 && doc.querySelectorAll(".pd-desk-row:not([inert]) .pd-title-input").length !== 3; i++) await frame();
  const restored = get(".pd-pane.active .pd-pane-content");
  assert(restored === scroll && stage === get(".pd-desk-row:not([inert]) .pd-stage"), "rebuilt a warm desk");
  assert(!!readsBefore && doc.getElementById("app")?.dataset.thirdReads === readsBefore, "reloaded unchanged paper on return");
  assert(stage.scrollLeft > 0 && get(".pd-target-trigger").title.includes("第三组样本"),
    "lost strip position crossing empty desk");
  assert(Math.abs(restored.scrollTop - before) <= 1, "lost reading position " + restored.scrollTop);
  assert(restored.dispatchEvent(new WheelEvent("wheel", { deltaY: 240, bubbles: true, cancelable: true })),
    "article wheel captured by desk");
  status.textContent = "PASS · " + checks + " samples · max center error " + maxError + "px";
}

if (runCase) mount(true);
else if (window === top) void verify().catch(error => { app.prepend(String(error)); });
else mount(location.search.startsWith("?topic") || location.search === "?spread");
