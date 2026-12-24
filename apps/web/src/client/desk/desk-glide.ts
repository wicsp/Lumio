import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { DeskModel } from "./state.ts";

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

interface GlidePreviewState {
  position: "above" | "below";
  targetIdx: number;
}

// Dragging previews titles only. Commit the active desk once, when the gesture settles.
export function useDeskGlide(
  desks: readonly DeskModel[],
  activeDeskIdx: number,
  setActiveDeskId: (id: string) => void,
  blocked: boolean,
) {
  const activeId = desks[activeDeskIdx]?.id;
  const [glidePreview, setGlidePreview] = useState<GlidePreviewState | null>(null);
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLElement | null>(null);
  const deskStackRef = useRef<HTMLDivElement | null>(null);
  // ── Vertical Multi-Desk Gliding & Rail Scrub ──
  const verticalRef = useRef<{
    pullY: number;
    phase: "idle" | "wheel" | "touch" | "scrub" | "settling";
    settleTimer?: number;
    animTimer?: number;
    wheelLockUntil: number;
    lastWheelDir: number;
    lastWheelTime: number;
  }>({
    pullY: 0,
    phase: "idle",
    wheelLockUntil: 0,
    lastWheelDir: 0,
    lastWheelTime: 0,
  });

  const applyStackTransform = useCallback((yPx: number, animateMs = 0) => {
    const stack = deskStackRef.current;
    if (!stack) return;
    const ms = prefersReducedMotion() ? 0 : animateMs;
    stack.style.transition = ms > 0 ? `transform ${ms}ms var(--pd-ease)` : "none";
    stack.style.transform = yPx === 0 ? "translate3d(0, 0, 0)" : `translate3d(0, ${yPx}px, 0)`;
  }, []);

  useLayoutEffect(() => {
    const g = verticalRef.current;
    g.phase = "idle";
    g.pullY = 0;
    setGlidePreview(null);
    setScrubIdx(null);
    applyStackTransform(0, 0);
    return () => {
      window.clearTimeout(g.settleTimer);
      window.clearTimeout(g.animTimer);
    };
  }, [activeId, applyStackTransform]);

  const cancelVerticalGlide = useCallback(() => {
    const g = verticalRef.current;
    window.clearTimeout(g.settleTimer);
    window.clearTimeout(g.animTimer);
    g.pullY = 0;
    g.phase = "settling";
    const ms = prefersReducedMotion() ? 0 : 200;
    applyStackTransform(0, ms);
    g.animTimer = window.setTimeout(() => {
      g.phase = "idle";
      setGlidePreview(null);
      applyStackTransform(0, 0);
    }, ms);
  }, [applyStackTransform]);

  const commitVerticalSwitch = useCallback(
    (targetIdx: number) => {
      const targetDesk = desks[targetIdx];
      const g = verticalRef.current;
      if (!targetDesk || targetIdx === activeDeskIdx) {
        cancelVerticalGlide();
        return;
      }
      window.clearTimeout(g.settleTimer);
      window.clearTimeout(g.animTimer);
      const direction: "above" | "below" = targetIdx < activeDeskIdx ? "above" : "below";
      const vh = viewportRef.current?.clientHeight || window.innerHeight || 720;
      const destY = direction === "below" ? -vh : vh;
      const ms = prefersReducedMotion() ? 0 : 220;
      g.phase = "settling";
      g.pullY = 0;
      g.wheelLockUntil = performance.now() + 440;
      setGlidePreview({ position: direction, targetIdx });
      if (ms === 0) {
        g.phase = "idle";
        setGlidePreview(null);
        setActiveDeskId(targetDesk.id);
        applyStackTransform(0, 0);
        return;
      }
      applyStackTransform(destY, ms);
      g.animTimer = window.setTimeout(() => {
        g.phase = "idle";
        setGlidePreview(null);
        setActiveDeskId(targetDesk.id);
      }, ms);
    },
    [desks, activeDeskIdx, applyStackTransform, cancelVerticalGlide],
  );

  const switchDeskByIndex = useCallback(
    (targetIdx: number, animate = true) => {
      if (targetIdx < 0 || targetIdx >= desks.length || targetIdx === activeDeskIdx) return;
      if (!animate || prefersReducedMotion() || Math.abs(targetIdx - activeDeskIdx) > 1) {
        window.clearTimeout(verticalRef.current.animTimer);
        window.clearTimeout(verticalRef.current.settleTimer);
        verticalRef.current.phase = "idle";
        verticalRef.current.pullY = 0;
        setGlidePreview(null);
        applyStackTransform(0, 0);
        setActiveDeskId(desks[targetIdx]!.id);
        return;
      }
      commitVerticalSwitch(targetIdx);
    },
    [desks, activeDeskIdx, applyStackTransform, commitVerticalSwitch],
  );

  const revealNeighbor = useCallback((pullY: number) => {
    const targetIdx = activeDeskIdx + Math.sign(pullY);
    const position = pullY > 0 ? "below" : "above";
    setGlidePreview(prev => {
      if (Math.abs(pullY) <= 2 || targetIdx < 0 || targetIdx >= desks.length) return null;
      return prev?.targetIdx === targetIdx ? prev : { position, targetIdx };
    });
    applyStackTransform(-pullY, 0);
  }, [activeDeskIdx, desks.length, applyStackTransform]);

  // Wheel direct-manipulation on Left Rail, Topbar, and Paper-Outer Whitespace ONLY.
  // Never hijacks article content, tables, editors, PDFs, discussion rail, or composer.
  const canStartVerticalWheel = useCallback(
    (targetEl: EventTarget | null): boolean => {
      if (desks.length < 2) return false;
      if (blocked) return false;
      if (!(targetEl instanceof Element)) return false;
      if (targetEl.closest(".pd-discussion, .pd-whisper-wrap, .pd-popover-backdrop, .pd-modal-backdrop, .pd-overview-layer, dialog")) {
        return false;
      }
      if (targetEl.closest(".pd-desk-rail, .pd-topbar")) return true;
      // Inside a sheet pane -> vertical wheel ALWAYS scrolls the article, never switches desks!
      if (targetEl.closest(".pd-pane")) return false;
      // Paper-outer whitespace inside the viewport (desk margins, seams, empty desk)
      return Boolean(targetEl.closest(".pd-viewport"));
    },
    [desks.length, blocked],
  );

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || e.deltaY === 0) return;
      if (!canStartVerticalWheel(e.target)) return;

      e.preventDefault();
      const now = performance.now();
      const g = verticalRef.current;
      const dir = Math.sign(e.deltaY);

      if (g.phase !== "idle" && g.phase !== "wheel") return;
      if (now < g.wheelLockUntil && dir === g.lastWheelDir) {
        // Extend slightly while residual same-direction trackpad inertia is still decaying
        if (now - g.lastWheelTime < 95) {
          g.wheelLockUntil = Math.max(g.wheelLockUntil, now + 110);
          g.lastWheelTime = now;
        }
        return;
      }

      const rawDy =
        e.deltaMode === 1 ? e.deltaY * 28 : e.deltaMode === 2 ? e.deltaY * 180 : e.deltaY;
      const vh = viewportRef.current?.clientHeight || window.innerHeight || 720;
      const maxPull = vh * 0.72;

      const atTop = activeDeskIdx <= 0;
      const atBottom = activeDeskIdx >= desks.length - 1;
      const pushingOutOfBounds = (g.pullY + rawDy < 0 && atTop) || (g.pullY + rawDy > 0 && atBottom);
      const dampedDy = pushingOutOfBounds ? rawDy * 0.24 : rawDy;

      g.pullY = Math.max(-maxPull, Math.min(maxPull, g.pullY + dampedDy));
      g.phase = "wheel";
      g.lastWheelDir = dir;
      g.lastWheelTime = now;

      revealNeighbor(g.pullY);

      window.clearTimeout(g.settleTimer);
      g.settleTimer = window.setTimeout(() => {
        if (g.phase !== "wheel") return;
        const threshold = Math.min(80, vh * 0.16);
        if (g.pullY >= threshold && activeDeskIdx < desks.length - 1) {
          commitVerticalSwitch(activeDeskIdx + 1);
        } else if (g.pullY <= -threshold && activeDeskIdx > 0) {
          commitVerticalSwitch(activeDeskIdx - 1);
        } else {
          cancelVerticalGlide();
        }
      }, 140);
    };

    root.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      root.removeEventListener("wheel", onWheel);
    };
  }, [canStartVerticalWheel, activeDeskIdx, desks.length, revealNeighbor, commitVerticalSwitch, cancelVerticalGlide]);

  const touchRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    vy: number;
    engaged: boolean;
  } | null>(null);
  const suppressTopbarClickRef = useRef(false);

  const handleDeskPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!e.isPrimary || (e.pointerType !== "touch" && e.pointerType !== "pen")) return;
      if (desks.length < 2 || blocked || verticalRef.current.phase !== "idle") return;
      if ((e.target as HTMLElement | null)?.closest("input, textarea, select")) return;
      suppressTopbarClickRef.current = false;
      touchRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastY: e.clientY,
        lastTime: performance.now(),
        vy: 0,
        engaged: false,
      };
    },
    [desks.length, blocked],
  );

  const handleDeskPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const drag = touchRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.engaged) {
        if (Math.abs(dy) < 10 || Math.abs(dy) <= Math.abs(dx) * 1.2) return;
        drag.engaged = true;
        suppressTopbarClickRef.current = e.currentTarget.classList.contains("pd-topbar");
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      const now = performance.now();
      const dt = Math.max(1, now - drag.lastTime);
      drag.vy = (e.clientY - drag.lastY) / dt;
      drag.lastY = e.clientY;
      drag.lastTime = now;

      // Dragging finger UP (dy < 0) pulls current desk UP -> reveals NEXT desk below (pullY > 0).
      // Dragging finger DOWN (dy > 0) pulls current desk DOWN -> reveals PREV desk above (pullY < 0).
      const rawPull = -dy;
      const vh = viewportRef.current?.clientHeight || window.innerHeight || 720;
      const outOfBounds = (rawPull < 0 && activeDeskIdx <= 0) || (rawPull > 0 && activeDeskIdx >= desks.length - 1);
      const pullY = outOfBounds ? rawPull * 0.28 : Math.max(-vh * 0.8, Math.min(vh * 0.8, rawPull));

      verticalRef.current.phase = "touch";
      verticalRef.current.pullY = pullY;

      revealNeighbor(pullY);
    },
    [activeDeskIdx, desks.length, revealNeighbor],
  );

  const finishDeskTouch = useCallback(
    (e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
      const drag = touchRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      touchRef.current = null;
      if (!drag.engaged) return;

      const pullY = verticalRef.current.pullY;
      const vh = viewportRef.current?.clientHeight || window.innerHeight || 720;
      const threshold = Math.min(96, vh * 0.16);
      const fresh = performance.now() - drag.lastTime < 100;
      const flickNext = fresh && drag.vy < -0.42 && pullY >= 32;
      const flickPrev = fresh && drag.vy > 0.42 && pullY <= -32;

      if (!cancelled && (pullY >= threshold || flickNext) && activeDeskIdx < desks.length - 1) {
        commitVerticalSwitch(activeDeskIdx + 1);
      } else if (!cancelled && (pullY <= -threshold || flickPrev) && activeDeskIdx > 0) {
        commitVerticalSwitch(activeDeskIdx - 1);
      } else {
        cancelVerticalGlide();
      }
    },
    [activeDeskIdx, desks.length, commitVerticalSwitch, cancelVerticalGlide],
  );

  // Left Desk Rail press-and-scrub handlers
  const handleRailScrubMove = useCallback(
    (idx: number) => {
      const g = verticalRef.current;
      window.clearTimeout(g.animTimer);
      window.clearTimeout(g.settleTimer);
      g.phase = "scrub";
      setScrubIdx(idx);
      if (idx === activeDeskIdx) {
        applyStackTransform(0, 140);
        setGlidePreview(null);
      } else {
        const position: "above" | "below" = idx < activeDeskIdx ? "above" : "below";
        setGlidePreview({ position, targetIdx: idx });
        const vh = viewportRef.current?.clientHeight || window.innerHeight || 720;
        const peekOffset = Math.min(180, vh * 0.26);
        applyStackTransform(position === "below" ? -peekOffset : peekOffset, 140);
      }
    },
    [activeDeskIdx, applyStackTransform],
  );

  const handleRailScrubEnd = useCallback(
    (idx: number | null) => {
      setScrubIdx(null);
      if (idx === null || idx === activeDeskIdx) {
        cancelVerticalGlide();
      } else {
        commitVerticalSwitch(idx);
      }
    },
    [activeDeskIdx, cancelVerticalGlide, commitVerticalSwitch],
  );

  return {
    rootRef, viewportRef, deskStackRef, glidePreview, scrubIdx, switchDeskByIndex,
    handleDeskPointerDown, handleDeskPointerMove, finishDeskTouch, suppressTopbarClickRef,
    handleRailScrubMove, handleRailScrubEnd,
  };
}
