import type { DeskTopic, JobAttention, Proposal, ResourceRef, WorkAttention, WorkProject } from "@lumio/schema";

export const MAX_PRIMARY_DOCS = 4;
/** Available width at which 2+ sheets naturally lay side-by-side (A B -> B C -> C D). */
export const TWO_UP_MIN_WIDTH = 900;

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

export interface DeskReference {
  payload: RightSheetPayload;
  /** Material ID that opened this reference; placed immediately to its right on the strip. */
  afterId?: string;
}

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
  | { kind: "reference"; id: "reference"; key: string; payload: RightSheetPayload; afterId?: string };

export type StripLayoutMode = "empty" | "single" | "two-up" | "one-up";

export function isTwoUp(viewportWidth: number): boolean {
  return viewportWidth >= TWO_UP_MIN_WIDTH;
}

export function resolveStripMode(count: number, viewportWidth: number): StripLayoutMode {
  if (count <= 0) return "empty";
  if (count === 1) return "single";
  return isTwoUp(viewportWidth) ? "two-up" : "one-up";
}

export function buildDeskMaterials(
  deskId: string,
  primaryDocs: readonly PaperRef[],
  rightRef?: DeskReference,
): DeskMaterial[] {
  const list: DeskMaterial[] = primaryDocs.map((paper, index) => {
    const id = paperKey(paper);
    return { kind: "primary", id, key: `${deskId}:${id}`, paper, index };
  });
  if (rightRef) {
    const refMat: DeskMaterial = {
      kind: "reference",
      id: "reference",
      key: `${deskId}:ref`,
      payload: rightRef.payload,
      afterId: rightRef.afterId,
    };
    const anchorIdx = rightRef.afterId ? list.findIndex(item => item.id === rightRef.afterId) : -1;
    if (anchorIdx >= 0) {
      list.splice(anchorIdx + 1, 0, refMat);
    } else {
      list.push(refMat);
    }
  }
  return list;
}

export function referencePrimaryInsertIndex(
  primaryDocs: readonly PaperRef[],
  rightRef?: DeskReference,
): number {
  if (!rightRef?.afterId) return primaryDocs.length;
  const idx = primaryDocs.findIndex(paper => paperKey(paper) === rightRef.afterId);
  return idx >= 0 ? idx + 1 : primaryDocs.length;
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

export function resolveFallbackVisibleIds(
  materials: readonly DeskMaterial[],
  mode: StripLayoutMode,
  leftAnchorId: string | undefined,
  focusedId: string | undefined,
): string[] {
  if (mode === "empty" || materials.length === 0) return [];
  if (mode === "single") return [materials[0]!.id];

  const findIdx = (id?: string) => (id ? materials.findIndex(m => m.id === id) : -1);
  const anchorIdx = findIdx(leftAnchorId);
  const focusIdx = findIdx(focusedId);

  if (mode === "one-up") {
    const idx = anchorIdx >= 0 ? anchorIdx : focusIdx >= 0 ? focusIdx : 0;
    return [materials[idx]!.id];
  }

  // two-up: show a contiguous pair [leftIdx, leftIdx + 1]
  const rawIdx = anchorIdx >= 0 ? anchorIdx : focusIdx >= 0 ? focusIdx : 0;
  const maxStart = Math.max(0, materials.length - 2);
  const startIdx = Math.max(0, Math.min(maxStart, rawIdx));
  return materials.slice(startIdx, startIdx + 2).map(m => m.id);
}

export interface PaneBox {
  id: string;
  left: number;
  right: number;
  width: number;
}

/**
 * Determine which panes are substantively visible inside the horizontal strip viewport.
 * Adjacent peeking page edges (~16-44px) fall well below the visibility threshold so
 * offscreen papers never leak into AI context.
 */
export function computeVisibleIdsFromGeometry(
  panes: readonly PaneBox[],
  stage: { left: number; right: number },
  maxVisible: number,
): string[] {
  if (panes.length === 0 || maxVisible <= 0) return [];
  const scored: Array<{ id: string; overlap: number; ratio: number; order: number }> = [];
  for (let i = 0; i < panes.length; i++) {
    const p = panes[i]!;
    if (p.width <= 0) continue;
    const overlap = Math.max(0, Math.min(p.right, stage.right) - Math.max(p.left, stage.left));
    const ratio = overlap / p.width;
    scored.push({ id: p.id, overlap, ratio, order: i });
  }
  const substantial = scored.filter(item => item.ratio >= 0.45 && item.overlap >= 120);
  if (substantial.length > 0) {
    if (substantial.length <= maxVisible) return substantial.map(item => item.id);
    return [...substantial]
      .sort((a, b) => b.overlap - a.overlap)
      .slice(0, maxVisible)
      .sort((a, b) => a.order - b.order)
      .map(item => item.id);
  }
  const best = [...scored].sort((a, b) => b.overlap - a.overlap)[0];
  return best && best.overlap > 0 ? [best.id] : [panes[0]!.id];
}

export function nextMaterialId(
  materials: readonly DeskMaterial[],
  currentId: string | undefined,
  dir: -1 | 1,
): string | undefined {
  if (materials.length === 0) return undefined;
  const start = currentId ? materials.findIndex(m => m.id === currentId) : 0;
  const idx = start >= 0 ? start : 0;
  const candidateIdx = idx + dir;
  if (candidateIdx < 0 || candidateIdx >= materials.length) return undefined;
  return materials[candidateIdx]?.id;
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

export function insertPrimaryPaperAt(
  current: readonly PaperRef[],
  paper: PaperRef,
  index: number,
): { list: PaperRef[]; added: boolean; full: boolean } {
  const key = paperKey(paper);
  if (current.some(item => paperKey(item) === key)) {
    return { list: [...current], added: false, full: false };
  }
  if (current.length >= MAX_PRIMARY_DOCS) {
    return { list: [...current], added: false, full: true };
  }
  const next = [...current];
  const clamped = Math.max(0, Math.min(next.length, index));
  next.splice(clamped, 0, paper);
  return { list: next, added: true, full: false };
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
