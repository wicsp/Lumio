import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { ArrowLeft, ArrowLeftToLine, ArrowRight, ArrowRightToLine, GripHorizontal } from "lucide-react";

export interface EditMemoryEntry {
  editing: boolean;
  anchor?: number;
  head?: number;
}

export interface SheetReorderProps {
  index: number;
  total: number;
  onMove(toIndex: number): void;
  onStartDrag?(event: ReactPointerEvent<HTMLElement>): void;
}

/**
 * Tactile reorder handle at the top of primary sheets:
 * - Drag directly left/right to rearrange sheets on the horizontal strip (mouse & touch).
 * - Click / tap (without dragging) to open a compact move menu (no drag required; keyboard & touch friendly).
 */
export function SheetReorderHandle({ reorder }: { reorder?: SheetReorderProps }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const movedRef = useRef(false);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMenuOpen(false);
      wrapRef.current?.querySelector("button")?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  if (!reorder || reorder.total < 2) return null;
  const { index, total, onMove, onStartDrag } = reorder;

  return (
    <div ref={wrapRef} className="pd-reorder-wrap">
      <button
        type="button"
        aria-label="拖动或点击调整纸张顺序"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="按住拖动重排顺序 · 点击可快速移动"
        className={`pd-drag-handle ${menuOpen ? "is-open" : ""}`}
        onPointerDown={e => {
          if (e.button !== 0 && e.pointerType === "mouse") return;
          movedRef.current = false;
          const startX = e.clientX;
          const startY = e.clientY;
          const track = (ev: PointerEvent) => {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
              movedRef.current = true;
              setMenuOpen(false);
            }
          };
          const stop = () => {
            window.removeEventListener("pointermove", track);
            window.removeEventListener("pointerup", stop);
            window.removeEventListener("pointercancel", stop);
          };
          window.addEventListener("pointermove", track);
          window.addEventListener("pointerup", stop);
          window.addEventListener("pointercancel", stop);
          onStartDrag?.(e);
        }}
        onClick={() => {
          if (movedRef.current) {
            movedRef.current = false;
            return;
          }
          setMenuOpen(v => !v);
        }}
      >
        <GripHorizontal size={14} strokeWidth={1.6} />
      </button>

      {menuOpen && (
        <div role="menu" aria-label="移动纸张位置" className="pd-reorder-menu">
          <button
            type="button"
            role="menuitem"
            disabled={index <= 0}
            onClick={() => {
              setMenuOpen(false);
              onMove(index - 1);
            }}
            className="pd-reorder-item"
          >
            <ArrowLeft size={13} strokeWidth={1.6} />
            <span className="flex-1">向左移</span>
            <kbd className="pd-kbd">⌥[</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={index >= total - 1}
            onClick={() => {
              setMenuOpen(false);
              onMove(index + 1);
            }}
            className="pd-reorder-item"
          >
            <ArrowRight size={13} strokeWidth={1.6} />
            <span className="flex-1">向右移</span>
            <kbd className="pd-kbd">⌥]</kbd>
          </button>
          {total >= 3 && index > 1 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                onMove(0);
              }}
              className="pd-reorder-item"
            >
              <ArrowLeftToLine size={13} strokeWidth={1.6} />
              <span className="flex-1">移到最前</span>
            </button>
          )}
          {total >= 3 && index < total - 2 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                onMove(total - 1);
              }}
              className="pd-reorder-item"
            >
              <ArrowRightToLine size={13} strokeWidth={1.6} />
              <span className="flex-1">移到最后</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Start drag-reorder from non-interactive empty space in a sheet's sticky top bar (mouse only). */
export function maybeStartBarDrag(
  e: ReactPointerEvent<HTMLElement>,
  reorder?: SheetReorderProps,
) {
  if (!reorder || reorder.total < 2 || !reorder.onStartDrag) return;
  if (e.pointerType !== "mouse" || e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest("button, a, input, select, textarea, summary, [role=menu], .pd-reorder-wrap")) return;
  reorder.onStartDrag(e);
}

/**
 * Preserves per-document scrollTop across desk switches, promotion, resize, and
 * orientation changes; and detects when the main document title has scrolled out
 * of view so the sticky pane header reveals a short title.
 */
export function usePaneScroll(
  scrollRef: RefObject<HTMLDivElement | null>,
  titleRef: RefObject<HTMLElement | null>,
  scrollKey: string,
  contentReady: boolean,
  scrollMemory?: Map<string, number>,
) {
  const [titleScrolledOut, setTitleScrolledOut] = useState(false);
  const restoredForRef = useRef<string | undefined>(undefined);

  const checkTitle = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (scroller.scrollTop <= 16) {
      setTitleScrolledOut(false);
      return;
    }
    const titleEl = titleRef.current;
    if (!titleEl) {
      setTitleScrolledOut(scroller.scrollTop > 56);
      return;
    }
    const scrollerTop = scroller.getBoundingClientRect().top;
    const titleBottom = titleEl.getBoundingClientRect().bottom;
    setTitleScrolledOut(titleBottom <= scrollerTop + 44);
  }, [scrollRef, titleRef]);

  const handleScroll = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (contentReady && scrollMemory) {
      scrollMemory.set(scrollKey, scroller.scrollTop);
    }
    checkTitle();
  }, [scrollRef, scrollKey, contentReady, scrollMemory, checkTitle]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !contentReady) return;
    if (restoredForRef.current !== scrollKey || scroller.scrollTop === 0) {
      const saved = scrollMemory?.get(scrollKey);
      if (saved !== undefined && saved > 0 && scroller.scrollTop !== saved) {
        scroller.scrollTop = saved;
      }
      restoredForRef.current = scrollKey;
      checkTitle();
    }
  }, [contentReady, scrollKey, scrollRef, scrollMemory, checkTitle]);

  useEffect(() => {
    if (contentReady) checkTitle();
  }, [contentReady, checkTitle]);

  return { titleScrolledOut, handleScroll };
}
