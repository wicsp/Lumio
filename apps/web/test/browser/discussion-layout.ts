// Run via ../serve-discussion-layout.ts. Each same-origin frame is a real CSS viewport.
import { createSession } from "../../src/client/api.ts";
import { mountWorkbench } from "../../src/client/desk/frontend.tsx";
import { DraftStore, useDrafts } from "../../src/client/drafts.ts";

const app = document.getElementById("app")!;
const widths = [390, 820, 821, 1059, 1060, 1280, 1440, 1920];
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function mount(topic: boolean) {
  const session = createSession(undefined, () => {});
  const id = "desk_00000000000000000000000001";
  const desk = {
    revision: 1, active_desk: topic ? id : "free", desks: { free: [], [id]: [] },
    topics: [{ id, title: "布局测试", scope: "", watching: [], excluded: [] }],
  };
  const empty = async () => [];
  session.hub.attention = empty;
  Object.assign(session.client, {
    executionOverview: async () => ({ standalone_attention: { total: 0 } }), jobAttention: empty,
    supportsTopics: () => true, supportsSharedInput: () => true,
    deskState: async () => desk, saveDeskState: async () => desk, deskBrief: async () => ({ signals: [] }),
    mainInputs: async () => ({ items: [] }), jobs: empty, workTasks: empty, workProjects: empty, proposals: empty, inputProgress: empty,
    search: async () => ({ hits: [] }), notices: async () => ({ notices: [] }),
    readingFeed: undefined, readings: empty,
    assistantMain: async () => ({ conversation: "conv_00000000000000000000000001" }),
    conversationMessages: async () => ({ messages: [] }),
    discussion: async () => ({ items: [1, 2, 3].map(turn => ({
      turn, request_id: "layout-" + turn, status: "done",
      question: { content: "问题 " + turn, created: "2026-12-17T10:00:00Z" },
      answer: { content: "跨页阅读时保留当前讨论。" },
    })) }),
  });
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
  async function verifyOpen(width: number, preferred: number) {
    await settle();
    const rail = box(".pd-discussion");
    const docked = width >= 1060;
    const expected = docked ? Math.min(width - 660, preferred) : width;
    assert(Math.abs(rail.width - expected) < 1, "rail width " + rail.width + " expected " + expected);
    const top = box(".pd-whisper-wrap").top;
    assert(box(".pd-disc-body").height > 0 && box(".pd-disc-footer").bottom <= top, "covered timeline");
    reachable(".pd-disc-footer button:last-child");
    reachable(".pd-whisper-pill button[type=submit]");
    if (docked) {
      reachable(".pd-disc-handle");
      assert(box(".pd-disc-handle").bottom <= top, "covered resize handle");
      const hud = box(".pd-top-center");
      assert(Math.abs(hud.left + hud.width / 2 - rail.left / 2) <= 1, "toolbar moved");
      assert(Math.abs(box(".pd-viewport").right - rail.left) <= 1, "paper moved");
    }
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
        for (let i = 0; i < 120 && view.contentDocument!.querySelector(".pd-front h1")?.textContent !== title; i++) await frame();
        assert(get(".pd-front h1").textContent === title, "wrong desk");
        await settle();
        get(".pd-whisper-input + button").click();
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
      if (width >= 1060) {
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
      // Exercise ResizeObserver with an input area as tall as a multiline draft.
      get(".pd-whisper-pill").style.minHeight = "80px";
      await verifyOpen(width, 660);
      get(".pd-disc-title button").click();
      await settle();
      assert(!view.contentDocument!.querySelector(".pd-discussion"), "did not close");
    }
  }
  status.textContent = "PASS · " + checks + " samples · max center error " + maxError + "px";
}

if (window === top) void verify().catch(error => { app.prepend(String(error)); });
else mount(location.search.startsWith("?topic"));
