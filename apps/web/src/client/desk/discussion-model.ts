import type { DiscussionItem, DiscussionTarget, MainInput, DiscussionPage } from "@lumio/schema";

import type { WorkReply } from "@lumio/schema";

export function workLabel(row: WorkReply, zh: boolean) {
  const labels = {
    done: ["已完成", "Complete"], failed: ["执行失败", "Failed"],
    waiting_for_human: ["需要补充", "Input needed"], unknown: ["结果待核实", "Outcome unknown"],
    cancelled: ["已取消", "Cancelled"], queued: ["排队中", "Queued"],
    assigned: ["已派发", "Assigned"], running: ["执行中", "Running"],
  };
  return (zh ? `第 ${row.round} 轮` : `Round ${row.round}`) + " · " + labels[row.status][zh ? 0 : 1];
}

export function pendingReplies(rows: WorkReply[], seen: string[]) {
  return rows.filter(r => r.finished && !seen.includes(r.job))
    .sort((a,b) => Date.parse(b.finished!) - Date.parse(a.finished!));
}

export type DiscussionView = "all" | "desk" | "active";
export type LiveAnswer = { input: MainInput; text: string };
export type ReplyChoice = { target: DiscussionTarget; label: string; route?:import("@lumio/schema").InputRoute };
export type Utterance = NonNullable<DiscussionPage["utterances"]>[number];
// The slash is outside the request ID alphabet, so a notification cannot mark an input seen.
export const speechKey = (entry: Utterance) => "/speech/" + entry.id;

export function pendingSpeech(entries: Utterance[] | undefined, seen: string[]) {
  return [...new Map(entries?.map(row => [row.id, row])).values()]
    .filter(row => !seen.includes(speechKey(row)))
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
}

export function timeline(page: DiscussionPage, live?: string) {
  const messages = page.items.filter(row => row.request_id !== live)
    .map(row => ({ key: row.request_id, time: Date.parse(row.question.created), row }));
  const speech = [...new Map(page.utterances?.map(row => [row.id, row])).values()]
    .map(entry => ({ key: speechKey(entry), time: Date.parse(entry.created), entry }));
  return [...messages, ...speech].sort((a, b) => a.time - b.time);
}

export interface DiscussionMemory {
  utterances?: Utterance[];
  items: DiscussionItem[];
  before?: string;
  top: number;
  anchor?: string;
  offset?: number;
  reading: boolean;
}

/** Present a bounded first look without changing or summarizing the original. */
export function quickPreview(text:string) {
  const chars=Array.from(text.slice(0,400));
  if(chars.length<=160 && text.split("\n").length<=4) return text;
  const first=chars.slice(0,144).join("").split("\n").slice(0,3).join("\n").trimEnd();
  return first+"…";
}

export const DISCUSSION_MIN_WIDTH = 336;
export const DISCUSSION_MAX_WIDTH = 660;
export const DISCUSSION_MIN_DESK = 660;
export const DISCUSSION_DOCK_BREAKPOINT = DISCUSSION_MIN_DESK + DISCUSSION_MIN_WIDTH;

export function discussionMaxWidth(viewport: number) {
  return Math.max(DISCUSSION_MIN_WIDTH, Math.min(DISCUSSION_MAX_WIDTH, Math.floor(viewport) - DISCUSSION_MIN_DESK));
}

export function discussionWidth(viewport: number, preferred: number) {
  if (viewport < DISCUSSION_DOCK_BREAKPOINT) return { width: viewport, inset: 0 };
  const width = Math.max(DISCUSSION_MIN_WIDTH, Math.min(Math.round(preferred), discussionMaxWidth(viewport)));
  return { width, inset: width };
}

export function belongs(input: MainInput, desk: string, materials: readonly string[]) {
  return (
    input.focus?.scene?.desk === desk ||
    [input.focus?.primary?.id, input.focus?.scene?.right?.id].some((id) => !!id && materials.includes(id))
  );
}

/** Never match on the user's words. Replace live turns on arrival of their canonical result. */
export function combinePages(old: DiscussionMemory | undefined, page: DiscussionPage, older = false) {
  if (!old || !old.items.length) return page;
  if (!older && !page.items.some((r) => old.items.some((o) => o.turn === r.turn))) return page;
  const rows = new Map<string, DiscussionItem>();
  for (const item of older ? [...page.items, ...old.items] : [...old.items, ...page.items]) rows.set(item.turn, item);
  // Refresh replaces visible entries, including suppressed or revoked ones. An older
  // page can overlap the recent stream if Lumio replied to an earlier question.
  const refreshed = new Set(page.items.map(item => item.request_id));
  const retained = new Set(old.items.filter(item => !refreshed.has(item.request_id)).map(item => item.request_id));
  const history = older ? old.utterances : old.utterances?.filter(item => retained.has(item.request_id));
  const utterances = page.utterances && [...new Map(
    [...(history ?? []), ...page.utterances].map(item => [item.id, item]),
  ).values()];
  return { items: [...rows.values()], before: older ? page.before : old.before, utterances };
}
