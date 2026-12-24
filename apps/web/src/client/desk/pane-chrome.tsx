import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowLeftRight, Columns2, Maximize2 } from "lucide-react";

export interface PaneLayoutControls {
  canSwap?: boolean;
  onSwap?(): void;
  canSingle?: boolean;
  onSingle?(): void;
  canSplit?: boolean;
  onSplit?(): void;
}

export function PaneLayoutButtons({ controls }: { controls?: PaneLayoutControls }) {
  if (!controls) return null;
  const { canSwap, onSwap, canSingle, onSingle, canSplit, onSplit } = controls;
  if (!canSwap && !canSingle && !canSplit) return null;
  return (
    <>
      {canSplit && onSplit && (
        <button
          type="button"
          onClick={onSplit}
          title="并排查看另一篇材料"
          aria-label="并排查看"
          className="pd-sheet-action pd-sheet-layout-btn"
        >
          <Columns2 size={13.5} strokeWidth={1.6} />
          <span className="pd-sheet-action-label">并排</span>
        </button>
      )}
      {canSwap && onSwap && (
        <button
          type="button"
          onClick={onSwap}
          title="交换左右两栏"
          aria-label="交换两栏"
          className="pd-sheet-action pd-sheet-layout-btn"
        >
          <ArrowLeftRight size={13.5} strokeWidth={1.6} />
        </button>
      )}
      {canSingle && onSingle && (
        <button
          type="button"
          onClick={onSingle}
          title="回到单栏居中阅读"
          aria-label="回单栏"
          className="pd-sheet-action pd-sheet-layout-btn"
        >
          <Maximize2 size={13} strokeWidth={1.6} />
          <span className="pd-sheet-action-label">单栏</span>
        </button>
      )}
    </>
  );
}

/**
 * Preserves per-document scrollTop across hidden/visible switches, pane swaps,
 * split folding, and orientation changes; and detects when the main document
 * title has scrolled out of view so the sticky pane header reveals a short title.
 */
export function usePaneScroll(
  scrollRef: RefObject<HTMLDivElement | null>,
  titleRef: RefObject<HTMLElement | null>,
  scrollKey: string,
  isVisible: boolean,
  scrollMemory?: Map<string, number>,
) {
  const [titleScrolledOut, setTitleScrolledOut] = useState(false);
  const wasVisible = useRef(isVisible);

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
    if (isVisible && scrollMemory) {
      scrollMemory.set(scrollKey, scroller.scrollTop);
    }
    checkTitle();
  }, [scrollRef, scrollKey, isVisible, scrollMemory, checkTitle]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (isVisible && (!wasVisible.current || scroller.scrollTop === 0)) {
      const saved = scrollMemory?.get(scrollKey);
      if (saved !== undefined && saved > 0 && scroller.scrollTop !== saved) {
        scroller.scrollTop = saved;
      }
      checkTitle();
    }
    wasVisible.current = isVisible;
  }, [isVisible, scrollKey, scrollRef, scrollMemory, checkTitle]);

  useEffect(() => {
    if (isVisible) checkTitle();
  }, [isVisible, checkTitle]);

  return { titleScrolledOut, handleScroll };
}
