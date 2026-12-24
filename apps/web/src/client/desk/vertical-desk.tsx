import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { deskColor } from "./current-desk.tsx";
import { type DeskModel } from "./state.ts";

/**
 * Quiet, permanent left-edge desk-dot rail:
 * - Subtle dots at rest; reveals desk name tooltip only on hover, focus, or scrub.
 * - Click a dot to jump; press and drag vertically along the rail to scrub across multiple desks.
 * - Releasing back on the current desk cancels without switching.
 */
export function DeskRail({
  desks,
  activeDeskIdx,
  scrubIdx,
  onSelectDesk,
  onScrubMove,
  onScrubEnd,
}: {
  desks: readonly DeskModel[];
  activeDeskIdx: number;
  scrubIdx: number | null;
  onSelectDesk(idx: number): void;
  onScrubMove(idx: number): void;
  onScrubEnd(idx: number | null): void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const dotRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pointerRef = useRef<{
    pointerId: number;
    startY: number;
    lastIdx: number;
    scrubbing: boolean;
  } | null>(null);

  if (desks.length <= 1) return null;

  function indexFromClientY(clientY: number): number {
    let bestIdx = activeDeskIdx;
    let bestDist = Infinity;
    for (let i = 0; i < desks.length; i++) {
      const btn = dotRefs.current[i];
      if (!btn) continue;
      const rect = btn.getBoundingClientRect();
      const center = rect.top + rect.height / 2;
      const dist = Math.abs(clientY - center);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  const shownIdx = scrubIdx ?? hoverIdx;

  return (
    <nav
      className={`pd-desk-rail ${scrubIdx !== null ? "is-scrubbing" : ""}`}
      aria-label="书桌切换轨"
      onPointerLeave={() => {
        if (scrubIdx === null) setHoverIdx(null);
      }}
    >
      <div
        className="pd-desk-rail-track"
        onPointerDown={e => {
          if (e.button !== 0 && e.pointerType === "mouse") return;
          const idx = indexFromClientY(e.clientY);
          e.currentTarget.setPointerCapture(e.pointerId);
          pointerRef.current = {
            pointerId: e.pointerId,
            startY: e.clientY,
            lastIdx: idx,
            scrubbing: false,
          };
          setHoverIdx(idx);
        }}
        onPointerMove={e => {
          const drag = pointerRef.current;
          if (!drag || drag.pointerId !== e.pointerId) return;
          const idx = indexFromClientY(e.clientY);
          if (drag.scrubbing ? idx === drag.lastIdx : Math.abs(e.clientY - drag.startY) <= 6 && idx === drag.lastIdx) return;
          drag.scrubbing = true;
          drag.lastIdx = idx;
          setHoverIdx(idx);
          onScrubMove(idx);
        }}
        onPointerUp={e => {
          const drag = pointerRef.current;
          if (!drag || drag.pointerId !== e.pointerId) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          const idx = indexFromClientY(e.clientY);
          pointerRef.current = null;
          setHoverIdx(null);
          if (drag.scrubbing) {
            onScrubEnd(idx);
          } else {
            onSelectDesk(idx);
          }
        }}
        onPointerCancel={e => {
          const drag = pointerRef.current;
          if (!drag || drag.pointerId !== e.pointerId) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          pointerRef.current = null;
          setHoverIdx(null);
          onScrubEnd(null);
        }}
      >
        {desks.map((desk, idx) => {
          const isCurrent = idx === activeDeskIdx;
          const isTarget = scrubIdx === idx;
          const isTipVisible = shownIdx === idx;
          return (
            <div key={desk.id} className="pd-desk-dot-slot">
              <button
                ref={el => {
                  dotRefs.current[idx] = el;
                }}
                type="button"
                aria-label={"切换到" + desk.name}
                aria-current={isCurrent ? "true" : undefined}
                className={`pd-desk-dot ${isCurrent ? "is-current" : ""} ${isTarget ? "is-target" : ""}`}
                style={{ "--dot-color": deskColor(desk.id) } as CSSProperties}
                onClick={event => { if (event.detail === 0) onSelectDesk(idx); }}
                onPointerEnter={() => {
                  if (!pointerRef.current) setHoverIdx(idx);
                }}
                onFocus={() => setHoverIdx(idx)}
                onBlur={() => setHoverIdx(prev => (prev === idx ? null : prev))}
                onKeyDown={e => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    const next = Math.min(desks.length - 1, idx + 1);
                    dotRefs.current[next]?.focus();
                    onSelectDesk(next);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    const prev = Math.max(0, idx - 1);
                    dotRefs.current[prev]?.focus();
                    onSelectDesk(prev);
                  } else if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectDesk(idx);
                  }
                }}
              >
                <span className="pd-desk-dot-core" />
              </button>
              {isTipVisible && (
                <span className="pd-desk-rail-tip" role="tooltip">
                  <span className="pd-desk-rail-tip-bar" style={{ background: deskColor(desk.id) }} />
                  <span className="truncate">{desk.name}</span>
                </span>
              )}
            </div>
          );
        })}
      </div>
    </nav>
  );
}

// Only visited desks retain editors. Nearby unvisited desks warm a screenful of
// read-only paper after the active desk settles. Nothing survives the app session.
export function useDeskWindow(desks: readonly DeskModel[], current: number, preview?: number) {
  const recent = useRef<string[]>([]);
  const id = desks[current]!.id;
  const [ready, setReady] = useState<string>();
  const visited = [id, ...recent.current.filter(key => key !== id && desks.some(d => d.id === key))].slice(0, 5);
  useLayoutEffect(() => { recent.current = visited; });
  useEffect(() => {
    const timer = window.setTimeout(() => setReady(id), 320);
    return () => window.clearTimeout(timer);
  }, [id]);

  return desks.flatMap((desk, index) => {
    const active = index === current;
    const adjacent = Math.abs(index - current) === 1;
    const warm = !visited.includes(desk.id);
    if (warm && index !== preview && !(adjacent && ready === id)) return [];
    const alongside = preview === undefined ? adjacent : index === preview;
    const side = active ? "current" : !alongside ? "parked" : index < current ? "above" : "below";
    return [{ desk, active, warm, side }];
  });
}

// Leaving the viewport suspends rendering of the paper tree, including periodic
// refreshes. The next activation gets current props without rebuilding the DOM.
export const DeskContents = memo(function DeskContents({ render }: {
  active: boolean;
  layout: string;
  render(): ReactNode;
}) {
  return render();
}, (before, after) => !before.active && !after.active && before.layout === after.layout);
