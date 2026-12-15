import type { DeskTopic, JobAttention, Proposal, WorkAttention, WorkProject } from "@lumio/schema";

export const MAX_PRIMARY_DOCS = 4;
export const SPINE_WIDTH = 42;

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
  | { kind: "chat"; afterPrimaryId: string }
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

/**
 * Invariant two-page width engine:
 * - Summary sheet (00): compact max 380px (or 30% vw)
 * - 1 pane total: 100% viewport width
 * - Summary + 1 primary: summary on left, sole primary fills remaining viewport width
 * - 2+ non-summary panes: invariant (vw - 1 spine) / 2 so opening/closing a Reference
 *   NEVER changes existing primary pane width -> zero flash, zero scrollLeft drift!
 * - Narrow viewports (< 860px): 1 full viewport pane at a time for clean mobile/iPad swipe.
 */
export function computePaneWidths(roles: readonly PaneRole[], viewportWidth: number): number[] {
  const vw = Math.max(320, viewportWidth);
  const total = roles.length;
  if (vw < 860) {
    return roles.map(() => vw);
  }
  const summaryW = Math.min(380, Math.floor(vw * 0.30));
  const twoPageW = Math.max(440, Math.floor((vw - SPINE_WIDTH) / 2));

  return roles.map(role => {
    if (role === "summary") return summaryW;
    if (total === 1) return vw;
    if (total === 2 && roles[0] === "summary") return Math.max(440, vw - summaryW);
    return twoPageW;
  });
}

export function computeTargetScrollLeft(widths: readonly number[], targetIndex: number, viewportWidth: number): number {
  const spine = viewportWidth < 860 ? 0 : SPINE_WIDTH;
  let left = 0;
  for (let i = 0; i < targetIndex && i < widths.length; i++) {
    left += Math.max(0, (widths[i] ?? 0) - spine);
  }
  return Math.max(0, left);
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
