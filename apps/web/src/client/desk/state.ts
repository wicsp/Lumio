import type { DeskTopic, JobAttention, Proposal, ResourceRef, WorkAttention, WorkProject } from "@lumio/schema";

export const MAX_PRIMARY_DOCS = 4;
export const SINGLE_PANE_BREAKPOINT = 860;
export const GUTTER_WIDTH = 10;
/** Explicit user-chosen side-by-side stays open down to 880px (950px -> ~470px each). */
export const EXPLICIT_SPLIT_MIN_WIDTH = 880;
/** Unlocked temporary reference folds back into index when each pane would drop below 480px. */
export const TEMP_REF_MIN_PANE = 480;
export const TEMP_REF_MIN_WIDTH = TEMP_REF_MIN_PANE * 2 + GUTTER_WIDTH;
export const MIN_SPLIT_PANE_WIDTH = 320;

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
  | { kind: "ref"; paper: PaperRef; sourceTitle: string }
  | { kind: "approval"; decision: DeskDecision }
  | { kind: "job"; jobId: string; title?: string };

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
      ...data,
      activeDeskId: data.activeDeskId?.startsWith("desk_") ? undefined : data.activeDeskId,
      desks: Object.fromEntries(Object.entries(data.desks).filter(([id]) => !id.startsWith("desk_"))),
    }));
  } catch { /* ignore */ }
}

export type DeskMaterial =
  | { kind: "primary"; id: string; key: string; paper: PaperRef; index: number }
  | { kind: "reference"; id: "reference"; key: string; payload: RightSheetPayload };

export interface DeskSplitState {
  leftId: string;
  rightId: string;
  /** True when user explicitly arranged side-by-side; false for auto-opened temporary references. */
  locked: boolean;
}

export type DeskLayoutMode = "empty" | "touch-swipe" | "single" | "split";

export interface ResolvedDeskLayout {
  mode: DeskLayoutMode;
  leftId?: string;
  rightId?: string;
  focusedId?: string;
  activeSide: "left" | "right";
  /** True when a desired split is temporarily folded because available width is too narrow. */
  foldedSplit: boolean;
  /** Slender horizontal index is shown ONLY when offscreen materials exist (or single-pane >= 2). */
  showIndex: boolean;
  visibleIds: readonly string[];
}

export function isSinglePane(viewportWidth: number): boolean {
  return viewportWidth < SINGLE_PANE_BREAKPOINT;
}

export function buildDeskMaterials(
  deskId: string,
  primaryDocs: readonly PaperRef[],
  rightSheet?: RightSheetPayload,
): DeskMaterial[] {
  const list: DeskMaterial[] = primaryDocs.map((paper, index) => {
    const id = paperKey(paper);
    return { kind: "primary", id, key: `${deskId}:${id}`, paper, index };
  });
  if (rightSheet) {
    list.push({ kind: "reference", id: "reference", key: `${deskId}:ref`, payload: rightSheet });
  }
  return list;
}

export function materialLabel(mat: DeskMaterial): string {
  if (mat.kind === "primary") return mat.paper.title || mat.paper.id;
  if (mat.payload.kind === "approval") {
    const d = mat.payload.decision;
    return d.type === "proposal"
      ? d.item.operation.op
      : d.type === "round"
        ? d.taskTitle ?? d.item.title
        : d.taskTitle ?? "待你决定";
  }
  if (mat.payload.kind === "job") return mat.payload.title || "执行记录";
  return mat.payload.paper.title || mat.payload.paper.id;
}

export function materialPaper(mat: DeskMaterial | undefined): PaperRef | undefined {
  if (!mat) return undefined;
  if (mat.kind === "primary") return mat.paper;
  if (mat.payload.kind === "ref") return mat.payload.paper;
  return undefined;
}

export function paperToResourceRef(paper: PaperRef): ResourceRef {
  return {
    module: paper.kind === "note" ? "knowledge" : "work",
    id: paper.id,
    label: paper.title ?? paper.id,
  };
}

export function materialResourceRef(
  mat: DeskMaterial | undefined,
  fallbackProject?: WorkProject,
): ResourceRef | undefined {
  if (mat) {
    const paper = materialPaper(mat);
    if (paper) return paperToResourceRef(paper);
    if (mat.kind === "reference" && mat.payload.kind === "approval" && mat.payload.decision.type === "round") {
      return {
        module: "work",
        id: mat.payload.decision.item.task,
        label: mat.payload.decision.taskTitle ?? mat.payload.decision.item.title,
      };
    }
  }
  if (fallbackProject) {
    return { module: "work", id: fallbackProject.id, label: fallbackProject.title };
  }
  return undefined;
}

export function canKeepSplit(vw: number, locked: boolean): boolean {
  if (isSinglePane(vw)) return false;
  return locked ? vw >= EXPLICIT_SPLIT_MIN_WIDTH : vw >= TEMP_REF_MIN_WIDTH;
}

export function clampSplitRatio(ratio: number, viewportWidth: number): number {
  const usable = Math.max(1, viewportWidth - GUTTER_WIDTH);
  const minByPx = Math.min(0.45, MIN_SPLIT_PANE_WIDTH / usable);
  const min = Math.max(0.26, minByPx);
  const max = Math.min(0.74, 1 - minByPx);
  if (min >= max) return 0.5;
  return Math.max(min, Math.min(max, Number.isFinite(ratio) ? ratio : 0.5));
}

export function computeSplitWidths(viewportWidth: number, ratio: number): { left: number; right: number } {
  const usable = Math.max(200, Math.round(viewportWidth) - GUTTER_WIDTH);
  const clamped = clampSplitRatio(ratio, viewportWidth);
  const left = Math.round(usable * clamped);
  return { left, right: Math.max(100, usable - left) };
}

/**
 * Resolve the active desk's layout mode, visible pane(s), focus side, and index visibility.
 *
 * Rules:
 * - 0 materials -> empty desk.
 * - Narrow viewports (< 860px) -> touch-swipe single pane; index shown iff materials.length >= 2.
 * - Explicit split (locked=true) stays side-by-side down to 880px (950px -> ~470px each),
 *   temporarily folding below 880px and auto-restoring once width returns.
 * - Unlocked temporary reference stays side-by-side when each pane >= 480px (vw >= 970px),
 *   temporarily folding back into the index below 970px and auto-restoring once width returns.
 * - Index bar is shown ONLY when there are offscreen materials (materials.length > visibleIds.length).
 *   When 2 materials are both on screen -> NO index bar!
 */
export function resolveDeskLayout(
  materials: readonly DeskMaterial[],
  viewportWidth: number,
  focusedId: string | undefined,
  split: DeskSplitState | undefined,
): ResolvedDeskLayout {
  if (materials.length === 0) {
    return {
      mode: "empty",
      activeSide: "left",
      foldedSplit: false,
      showIndex: false,
      visibleIds: [],
    };
  }

  const ids = new Set(materials.map(m => m.id));
  const validSplit =
    split && split.leftId !== split.rightId && ids.has(split.leftId) && ids.has(split.rightId)
      ? split
      : undefined;

  const resolvedFocus =
    focusedId && ids.has(focusedId)
      ? focusedId
      : validSplit
        ? validSplit.leftId
        : materials[0]!.id;

  if (isSinglePane(viewportWidth)) {
    return {
      mode: "touch-swipe",
      leftId: resolvedFocus,
      focusedId: resolvedFocus,
      activeSide: "left",
      foldedSplit: Boolean(validSplit),
      showIndex: materials.length >= 2,
      visibleIds: [resolvedFocus],
    };
  }

  if (validSplit && canKeepSplit(viewportWidth, validSplit.locked)) {
    const activeSide: "left" | "right" = resolvedFocus === validSplit.rightId ? "right" : "left";
    const onScreenFocus = activeSide === "right" ? validSplit.rightId : validSplit.leftId;
    const visibleIds = [validSplit.leftId, validSplit.rightId];
    return {
      mode: "split",
      leftId: validSplit.leftId,
      rightId: validSplit.rightId,
      focusedId: onScreenFocus,
      activeSide,
      foldedSplit: false,
      showIndex: materials.length > visibleIds.length,
      visibleIds,
    };
  }

  return {
    mode: "single",
    leftId: resolvedFocus,
    focusedId: resolvedFocus,
    activeSide: "left",
    foldedSplit: Boolean(validSplit),
    showIndex: materials.length > 1,
    visibleIds: [resolvedFocus],
  };
}

// A folded pair still has a focused side. Keep it up to date even while only one sheet fits.
export function replaceFocusedSide(split: DeskSplitState, current: string | undefined, target: string): DeskSplitState {
  if (target === split.leftId || target === split.rightId) return split;
  return current === split.rightId
    ? { leftId: split.leftId, rightId: target, locked: true }
    : { ...split, leftId: target };
}

export function nextMaterialId(
  materials: readonly DeskMaterial[],
  currentId: string | undefined,
  dir: -1 | 1,
  excludeId?: string,
): string | undefined {
  if (materials.length === 0) return undefined;
  const start = currentId ? materials.findIndex(m => m.id === currentId) : 0;
  const idx = start >= 0 ? start : 0;
  for (let step = 1; step <= materials.length; step++) {
    const candidateIdx = idx + dir * step;
    if (candidateIdx < 0 || candidateIdx >= materials.length) break;
    const candidate = materials[candidateIdx];
    if (candidate && candidate.id !== excludeId) return candidate.id;
  }
  return undefined;
}

export function paperKey(paper: PaperRef): string {
  return `${paper.kind}:${paper.id}`;
}

export function addPrimaryPaper(
  current: readonly PaperRef[],
  paper: PaperRef,
): { list: PaperRef[]; added: boolean; full: boolean } {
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
