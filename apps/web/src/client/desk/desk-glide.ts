import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { DeskModel } from "./state.ts";

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

// Velocity is positive towards the next desk. A short release in the opposite
// direction cancels a drag instead of carrying on with a stale flick.
export function glideStep(distance: number, velocity: number, height: number) {
  const direction = Math.sign(distance);
  if (velocity * direction < -0.4) return 0;
  if (Math.abs(distance) >= Math.min(86, height * 0.16)) return direction;
  return Math.abs(distance) >= 24 && velocity * direction > 0.4 ? direction : 0;
}

export function glideDistance(distance: number, height: number, edge: boolean) {
  if (!edge) return Math.max(-height, Math.min(height, distance));
  const limit = Math.min(64, height / 8);
  return Math.sign(distance) * limit * (1 - Math.exp(-Math.abs(distance) / (limit * 3)));
}

// Busy frames can split one trackpad fling into bursts. After committing a
// desk, accept a reversal, a pause, or a fresh acceleration out of the tail.
export function continuesWheelFling(tail: number, previous: number, delta: number, gap: number) {
  if (!tail || Math.sign(delta) !== tail || gap >= 180) return false;
  return Math.abs(delta) <= Math.abs(previous) * 1.4 + 4;
}

const translate = (distance: number) => "translate3d(0," + -distance + "px,0)";

export function useDeskGlide(
  desks: readonly DeskModel[],
  activeDeskIdx: number,
  setActiveDeskId: (id: string) => void,
  blocked: boolean,
) {
  const activeId = desks[activeDeskIdx]?.id;
  const [glidePreview, setPreview] = useState<number>();
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLElement>(null);
  const deskStackRef = useRef<HTMLDivElement>(null);
  const suppressTopbarClickRef = useRef(false);
  const motion = useRef({
    distance: 0, height: 1, raw: 0, frame: 0, quiet: 0, direction: 0,
    lastWheel: -Infinity, lastDelta: 0, tail: 0, animation: undefined as Animation | undefined,
  });
  const touch = useRef<{ id: number; x: number; y: number; last: number; time: number; velocity: number; engaged: boolean } | null>(null);

  const reset = useCallback(() => {
    const m = motion.current;
    cancelAnimationFrame(m.frame);
    clearTimeout(m.quiet);
    m.animation?.cancel();
    m.animation = undefined;
    m.raw = m.frame = m.distance = m.direction = 0;
    touch.current = null;
    if (deskStackRef.current) deskStackRef.current.style.transform = "";
  }, []);

  useLayoutEffect(() => {
    reset();
    setPreview(undefined);
    setScrubIdx(null);
    return reset;
  }, [activeId, reset]);

  // Event handlers only accumulate input. Read geometry once per gesture and
  // write at most one transform per frame, with no React updates along the way.
  const pull = useCallback((raw: number) => {
    const m = motion.current;
    const direction = Math.sign(raw);
    const target = activeDeskIdx + direction;
    const edge = target < 0 || target >= desks.length;
    if (!m.direction) m.height = viewportRef.current?.clientHeight || window.innerHeight;
    if (direction !== m.direction) {
      m.direction = direction;
      setPreview(edge || !direction ? undefined : target);
    }
    m.raw = raw;
    m.distance = glideDistance(raw, m.height, edge);
    if (!m.frame) m.frame = requestAnimationFrame(() => {
      m.frame = 0;
      if (deskStackRef.current) deskStackRef.current.style.transform = translate(m.distance);
    });
  }, [activeDeskIdx, desks.length]);

  const settle = useCallback((idx: number, speed = 0) => {
    const m = motion.current;
    const stack = deskStackRef.current;
    const target = desks[idx];
    const step = target ? Math.sign(idx - activeDeskIdx) : 0;
    const height = viewportRef.current?.clientHeight || window.innerHeight;
    const to = step * height;
    const remaining = Math.abs(to - m.distance);
    clearTimeout(m.quiet);
    cancelAnimationFrame(m.frame);
    m.frame = 0;
    m.animation?.cancel();
    if (step) setPreview(idx);
    const done = () => {
      if (step && target) setActiveDeskId(target.id);
      else {
        reset();
        setPreview(undefined);
      }
    };
    if (!stack || remaining < 1 || prefersReducedMotion() || !stack.animate) {
      done();
      return;
    }
    const duration = Math.max(75, Math.min(205, 88 + 117 * remaining / height - Math.abs(speed) * 24));
    stack.style.transform = translate(m.distance);
    const animation = m.animation = stack.animate(
      [{ transform: translate(m.distance) }, { transform: translate(to) }],
      { duration, easing: "cubic-bezier(.2,.78,.28,1)", fill: "forwards" },
    );
    animation.onfinish = () => { if (m.animation === animation) done(); };
  }, [desks, activeDeskIdx, reset, setActiveDeskId]);

  const switchDeskByIndex = useCallback((idx: number, animate = true) => {
    const desk = desks[idx];
    if (!desk || idx === activeDeskIdx) return;
    if (!animate || Math.abs(idx - activeDeskIdx) > 1) setActiveDeskId(desk.id);
    else settle(idx);
  }, [activeDeskIdx, desks, setActiveDeskId, settle]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || blocked || desks.length < 2) return;
    const onWheel = (event: WheelEvent) => {
      const { target, deltaX, deltaY, deltaMode } = event;
      if (event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(deltaY) <= Math.abs(deltaX)) return;
      if (!(target instanceof Element) || target.closest(".pd-pane, .pd-discussion, .pd-whisper-wrap, dialog") ||
          !target.closest(".pd-desk-rail, .pd-topbar, .pd-viewport")) return;

      const m = motion.current;
      const now = performance.now();
      const gap = now - m.lastWheel;
      m.lastWheel = now;
      const delta = deltaMode === 1 ? deltaY * 28 : deltaMode === 2 ? deltaY * 180 : deltaY;
      const inertia = continuesWheelFling(m.tail, m.lastDelta, delta, gap);
      m.lastDelta = delta;
      if (touch.current || scrubIdx !== null || m.animation || inertia) return;
      m.tail = 0;
      pull(m.raw + delta);
      clearTimeout(m.quiet);
      const release = () => {
        const step = glideStep(m.distance, 0, m.height);
        m.tail = step;
        settle(activeDeskIdx + step);
      };
      if (Math.abs(m.distance) >= m.height * 0.45) release();
      else m.quiet = window.setTimeout(release, 55);
    };
    root.addEventListener("wheel", onWheel, { passive: true });
    return () => root.removeEventListener("wheel", onWheel);
  }, [blocked, desks.length, activeDeskIdx, scrubIdx, pull, settle]);

  function handleDeskPointerDown(e: ReactPointerEvent<HTMLElement>) {
    // A cancelled swipe may never emit a click. Never eat the next mouse press.
    if (e.isPrimary) suppressTopbarClickRef.current = false;
    if (!e.isPrimary || (e.pointerType !== "touch" && e.pointerType !== "pen")) return;
    if (blocked || desks.length < 2 || motion.current.animation) return;
    if ((e.target as Element).closest("input, textarea, select")) return;
    touch.current = { id: e.pointerId, x: e.clientX, y: e.clientY, last: e.clientY, time: e.timeStamp, velocity: 0, engaged: false };
  }

  function handleDeskPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const drag = touch.current;
    if (!drag || drag.id !== e.pointerId) return;
    const distance = drag.y - e.clientY;
    if (!drag.engaged) {
      if (Math.abs(distance) < 5 || Math.abs(distance) <= Math.abs(e.clientX - drag.x)) return;
      drag.engaged = true;
      suppressTopbarClickRef.current = e.currentTarget.classList.contains("pd-topbar");
      e.currentTarget.setPointerCapture(e.pointerId);
      clearTimeout(motion.current.quiet);
    }
    drag.velocity = (drag.last - e.clientY) / Math.max(1, e.timeStamp - drag.time);
    drag.last = e.clientY;
    drag.time = e.timeStamp;
    pull(distance);
  }

  function finishDeskTouch(e: ReactPointerEvent<HTMLElement>, cancelled: boolean) {
    const drag = touch.current;
    if (!drag || drag.id !== e.pointerId) return;
    touch.current = null;
    if (!drag.engaged) return;
    const m = motion.current;
    const speed = e.timeStamp - drag.time < 90 ? drag.velocity : 0;
    settle(activeDeskIdx + (cancelled ? 0 : glideStep(m.distance, speed, m.height)), speed);
  }

  function handleRailScrubMove(idx: number) {
    setScrubIdx(idx);
    const m = motion.current;
    clearTimeout(m.quiet);
    const offset = Math.min(180, (viewportRef.current?.clientHeight || window.innerHeight) * .26);
    pull(Math.sign(idx - activeDeskIdx) * offset);
    setPreview(idx === activeDeskIdx ? undefined : idx);
  }

  function handleRailScrubEnd(idx: number | null) {
    setScrubIdx(null);
    settle(idx ?? activeDeskIdx);
  }

  return {
    rootRef, viewportRef, deskStackRef, glidePreview, scrubIdx, switchDeskByIndex,
    handleDeskPointerDown, handleDeskPointerMove, finishDeskTouch, suppressTopbarClickRef,
    handleRailScrubMove, handleRailScrubEnd,
  };
}
