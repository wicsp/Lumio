import type { DiscussionItem, DiscussionTarget, MainInput, DiscussionPage } from "@lumio/schema";

export type DiscussionView = "all" | "desk" | "active";
export type LiveAnswer = { input: MainInput; text: string };
export type ReplyChoice = { target: DiscussionTarget; label: string };
export interface DiscussionMemory {
  items: DiscussionItem[];
  before?: string;
  top: number;
  anchor?: string;
  offset?: number;
  reading: boolean;
}

export function discussionWidth(viewport: number, preferred: number) {
  if (viewport < 1060) return { width: viewport, inset: 0 };
  const width = Math.max(336, Math.min(Math.round(preferred), Math.min(660, viewport - 660)));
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
  return { items: [...rows.values()], before: older ? page.before : old.before };
}
