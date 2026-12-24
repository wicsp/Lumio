import type { DeskTopic, JobAttention, Proposal, WorkAttention, WorkProject } from "@lumio/schema";

export const MAX_PRIMARY_DOCS = 4;
export const SPINE_WIDTH = 42;
export const SINGLE_PANE_BREAKPOINT = 860;

export type PaperKind = "home" | "note" | "task";

export interface PaperRef {
  kind: PaperKind;
  id: string;
  title?: string;
}

export type DeskDecision =
  | { type: "round"; item: WorkAttention; taskTitle?: string }
  | { type: "proposal"; item: Proposal }
  | { type: "live"; item: JobAttention[number]; taskTitle?: string };

export type RightSheetPayload =
  | { kind: "ref"; paper: PaperRef; sourceTitle: string; afterPrimaryId: string }
  | { kind: "approval"; decision: DeskDecision; afterPrimaryId: string }
  | { kind: "job"; jobId: string; title?: string; afterPrimaryId: string };

export interface DeskModel {
  id: string;
  topic?: DeskTopic;
  name: string;
  project?: WorkProject;
  primaryDocs: PaperRef[];
}

export interface PersistedDeskMap {
  version: 1;
  activeDeskId?: string;
  desks: Record<string, PaperRef[]>;
}

function storageKey(hub: string): string {
  return `lumio.web.paper-desk.v1:${encodeURIComponent(hub)}`;
}

export function loadPersistedDesks(hub: string): PersistedDeskMap {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey(hub));
    if (!raw) return { version: 1, desks: {} };
    const parsed = JSON.parse(raw) as Partial<PersistedDeskMap>;
    if (parsed && parsed.version === 1 && parsed.desks && typeof parsed.desks === "object") {
      return {
        version: 1,
        activeDeskId: typeof parsed.activeDeskId === "string" ? parsed.activeDeskId : undefined,
        desks: parsed.desks,
      };
    }
  } catch { /* storage may be unavailable */ }
  return { version: 1, desks: {} };
}

export function savePersistedDesks(hub: string, data: PersistedDeskMap): void {
  try {
    globalThis.localStorage?.setItem(storageKey(hub), JSON.stringify({
      ...data, activeDeskId: data.activeDeskId?.startsWith("desk_") ? undefined : data.activeDeskId,
      desks: Object.fromEntries(Object.entries(data.desks).filter(([id]) => !id.startsWith("desk_"))),
    }));
  } catch { /* ignore */ }
}

export type PaneRole = "summary" | "primary" | "reference";

export type DeskSlot =
  | { kind: "summary"; id: "summary"; key: string }
  | { kind: "primary"; id: string; key: string; paper: PaperRef; num: number }
  | { kind: "reference"; id: "reference"; key: string; payload: RightSheetPayload };

export function isSinglePane(viewportWidth: number): boolean {
  return viewportWidth < SINGLE_PANE_BREAKPOINT;
}

export function buildDeskSlots(
  deskId: string,
  primaryDocs: readonly PaperRef[],
  rightSheet?: RightSheetPayload,
): DeskSlot[] {
  const slots: DeskSlot[] = [{ kind: "summary", id: "summary", key: `${deskId}:summary` }];
  let insertedRef = false;
  primaryDocs.forEach((paper, idx) => {
    const pKey = paperKey(paper);
    slots.push({ kind: "primary", id: pKey, key: `${deskId}:${pKey}`, paper, num: idx + 1 });
    if (rightSheet && rightSheet.afterPrimaryId === pKey) {
      slots.push({ kind: "reference", id: "reference", key: `${deskId}:ref`, payload: rightSheet });
      insertedRef = true;
    }
  });
  if (rightSheet && !insertedRef) {
    slots.push({ kind: "reference", id: "reference", key: `${deskId}:ref`, payload: rightSheet });
  }
  return slots;
}

// A refreshed free desk may suggest different notes. Never restore a missing tab.
export function currentDeskSlot(slots: readonly DeskSlot[], previous?: string, primary?: string): string {
  if (previous && slots.some(slot => slot.id === previous)) return previous;
  if (primary && slots.some(slot => slot.id === primary)) return primary;
  const papers = slots.filter(slot => slot.kind === "primary");
  return papers.length >= 2 ? papers[0]!.id : "summary";
}

/**
 * Invariant two-page width engine:
 * - Summary sheet (00): compact max 380px (or 30% vw)
 * - 1 pane total: 100% viewport width
 * - Summary + 1 primary: summary on left, sole primary fills remaining viewport width
 * - 2+ non-summary panes: invariant (vw - 1 spine) / 2 so opening/closing a Reference
 *   NEVER changes existing primary pane width -> zero flash, zero scrollLeft drift,
 *   and exact fit down to 860px (including 900x1440 vertical monitors).
 * - Narrow viewports (< 860px): 1 full viewport pane at a time for clean mobile/iPad swipe.
 */
export function computePaneWidths(roles: readonly PaneRole[], viewportWidth: number): number[] {
  const vw = Math.max(320, Math.round(viewportWidth));
  const total = roles.length;
  if (isSinglePane(vw)) {
    return roles.map(() => vw);
  }
  const summaryW = Math.min(380, Math.floor(vw * 0.30));
  const twoPageW = Math.floor((vw - SPINE_WIDTH) / 2);

  return roles.map(role => {
    if (role === "summary") return summaryW;
    if (total === 1) return vw;
    if (total === 2 && roles[0] === "summary") return Math.max(twoPageW, vw - summaryW);
    return twoPageW;
  });
}

export function computeTargetScrollLeft(widths: readonly number[], targetIndex: number, viewportWidth: number): number {
  const spine = isSinglePane(viewportWidth) ? 0 : SPINE_WIDTH;
  let left = 0;
  for (let i = 0; i < targetIndex && i < widths.length; i++) {
    left += Math.max(0, (widths[i] ?? 0) - spine);
  }
  return Math.max(0, left);
}

/**
 * Resolve which pane index to scroll to so a focused slot remains readable after
 * rotation, Split View resize, desk switch, or discussion docking.
 */
export function resolveTargetSlotIndex(
  slots: readonly DeskSlot[],
  focusedSlotId: string | undefined,
  viewportWidth: number,
  fallbackPrimaryId?: string,
): number {
  if (slots.length === 0) return 0;
  const idx = focusedSlotId ? slots.findIndex(slot => slot.id === focusedSlotId) : -1;
  if (idx >= 0) {
    const slot = slots[idx]!;
    if (slot.kind === "reference" && !isSinglePane(viewportWidth)) {
      const prev = idx > 0 ? slots[idx - 1] : undefined;
      if (prev && prev.id === slot.payload.afterPrimaryId) return idx - 1;
      if (slot.payload.afterPrimaryId === "summary" && slots.length === 2) return 0;
    }
    return idx;
  }
  if (fallbackPrimaryId) {
    const fb = slots.findIndex(slot => slot.id === fallbackPrimaryId);
    if (fb >= 0) return fb;
  }
  return 0;
}

/**
 * Return the indices of panes currently open (not collapsed into a 42px spine)
 * at a given horizontal scrollLeft.
 */
export function visibleSlotSpread(
  widths: readonly number[],
  scrollLeft: number,
  viewportWidth: number,
): number[] {
  const total = widths.length;
  if (total === 0) return [];
  const vw = Math.max(320, Math.round(viewportWidth));
  let totalWidth = 0;
  for (const w of widths) totalWidth += w;
  const maxScroll = Math.max(0, totalWidth - vw);
  const x = Math.max(0, Math.min(scrollLeft, maxScroll));

  if (isSinglePane(vw)) {
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < total; i++) {
      const dist = Math.abs(computeTargetScrollLeft(widths, i, vw) - x);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    return [best];
  }

  const actualLeft: number[] = [];
  let cursor = 0;
  for (let i = 0; i < total; i++) {
    const natLeft = cursor - x;
    const stickyLeft = i * SPINE_WIDTH;
    const rightPinLeft = vw - (total - i) * SPINE_WIDTH;
    actualLeft.push(Math.max(stickyLeft, Math.min(natLeft, rightPinLeft)));
    cursor += widths[i] ?? 0;
  }

  const open: number[] = [];
  let widestIdx = 0;
  let widest = -1;
  for (let i = 0; i < total; i++) {
    const nextLeft = i + 1 < total ? (actualLeft[i + 1] ?? vw) : vw;
    const visible = Math.max(0, nextLeft - (actualLeft[i] ?? 0));
    if (visible > widest) {
      widest = visible;
      widestIdx = i;
    }
    const minOpen = Math.min((widths[i] ?? 0) * 0.5, Math.max(120, SPINE_WIDTH * 3));
    if (visible >= minOpen) open.push(i);
  }
  return open.length > 0 ? open : [widestIdx];
}

export function resolveScrolledSlotId(
  slots: readonly DeskSlot[],
  widths: readonly number[],
  scrollLeft: number,
  viewportWidth: number,
  currentSlotId?: string,
): string | undefined {
  const spread = visibleSlotSpread(widths, scrollLeft, viewportWidth);
  if (spread.length === 0) return currentSlotId;
  if (currentSlotId && spread.some(i => slots[i]?.id === currentSlotId)) {
    return currentSlotId;
  }
  const firstIdx = spread[0];
  return firstIdx !== undefined ? slots[firstIdx]?.id : currentSlotId;
}

export function paperKey(paper: PaperRef): string {
  return `${paper.kind}:${paper.id}`;
}

export function addPrimaryPaper(current: readonly PaperRef[], paper: PaperRef): { list: PaperRef[]; added: boolean; full: boolean } {
  const key = paperKey(paper);
  if (current.some(item => paperKey(item) === key)) {
    return { list: [...current], added: false, full: false };
  }
  if (current.length >= MAX_PRIMARY_DOCS) {
    return { list: [...current], added: false, full: true };
  }
  return { list: [...current, paper], added: true, full: false };
}

export function reorderPrimaryPapers(current: readonly PaperRef[], fromIdx: number, toIdx: number): PaperRef[] {
  if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= current.length || toIdx >= current.length) {
    return [...current];
  }
  const next = [...current];
  const [moved] = next.splice(fromIdx, 1);
  if (!moved) return [...current];
  next.splice(toIdx, 0, moved);
  return next;
}
