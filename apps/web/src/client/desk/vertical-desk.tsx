import { useRef, useState, type CSSProperties } from "react";
import { deskColor } from "./current-desk.tsx";
import { paperKey, type DeskModel } from "./state.ts";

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

/**
 * Lightweight zero-network desk silhouette shown ONLY during vertical glide/scrub transitions
 * so moving between desks never flashes blank and never fetches full document bodies.
 */
export function DeskPreviewLayer({
  desk,
  position,
  twoUp,
  leftAnchorId,
}: {
  desk: DeskModel;
  position: "above" | "below";
  twoUp: boolean;
  leftAnchorId?: string;
}) {
  const docs = desk.primaryDocs;
  const count = docs.length;
  const startIdx = (() => {
    if (count <= 1) return 0;
    const anchor = leftAnchorId ? docs.findIndex(p => paperKey(p) === leftAnchorId) : 0;
    const raw = anchor >= 0 ? anchor : 0;
    return twoUp ? Math.max(0, Math.min(count - 2, raw)) : Math.max(0, Math.min(count - 1, raw));
  })();
  const visibleCount = twoUp && count >= 2 ? 2 : 1;
  const shown = docs.slice(startIdx, startIdx + visibleCount);
  const mode = count === 0 ? "empty" : count === 1 ? "single" : twoUp ? "two-up" : "one-up";

  return (
    <div
      className={`pd-desk-preview ${position === "above" ? "is-above" : "is-below"}`}
      aria-hidden="true"
    >
      <div className="pd-desk-preview-badge">
        <span className="pd-desk-preview-bar" style={{ background: deskColor(desk.id) }} />
        <span className="truncate">{desk.name}</span>
      </div>

      {count === 0 ? (
        <div className="pd-empty-desk">
          <div className="pd-empty-desk-inner">
            <div className="pd-sheet-title">{desk.name}</div>
            {(desk.topic?.scope || desk.project?.goal) && (
              <p className="text-[13.5px] leading-relaxed text-[var(--pd-ink-3)] line-clamp-2">
                {desk.topic?.scope || desk.project?.goal}
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="pd-preview-strip" data-layout={mode} data-count={count}>
          {shown.map(doc => (
            <div key={paperKey(doc)} className="pd-preview-sheet">
              <div className="pd-preview-sheet-meta">
                {doc.kind === "note" ? "笔记" : doc.kind === "home" ? "主页" : "任务"}
              </div>
              <div className="pd-preview-sheet-title">{doc.title ?? doc.id}</div>
              <div className="pd-preview-lines">
                <span className="w-[82%]" />
                <span className="w-[94%]" />
                <span className="w-[68%]" />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
