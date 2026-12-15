import type { AssistantModelRequest } from "@lumio/schema";

// Estimate a fully serialized request, including tool arguments and provider
// continuations. Tokenization and image charges vary between providers.
export function estimateRequestTokens(text: string) {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) cjk++;
  }
  return Math.ceil(cjk * 0.75 + (text.length - cjk) * 0.27);
}

const cost = (value: unknown) => estimateRequestTokens(JSON.stringify(value));
const optional = ["topic_candidates", "notices", "related", "summaries", "desk_brief", "display_requests", "working_notes"];

/** Only the workbench has a structured data tail. Treat the current user message,
 * live tool pairs, explicit preferences and rules as indivisible. Never edit stored history. */
export function budgetRequest(request: AssistantModelRequest, currentCount: number, window = 128000, minimalDesk = false) {
  const first = request.messages[0]!;
  const split = first.content.lastIndexOf("\n") + 1;
  const prefix = first.content.slice(0, split);
  const data = JSON.parse(first.content.slice(split)) as Record<string, unknown>;
  const reserve = Math.min(8192, Math.ceil(window * 0.2)) + Math.ceil(window * 0.05);
  const limit = window - reserve;
  // Keep one freshly authorized copy of a day index, even after a redundant lookup.
  // Do not redirect excerpts, other pages or results from earlier turns.
  const index = data.recall as { day?: string; page?: number; next_page?: number } | undefined;
  let referenced = false;
  if (index?.day && index.page === 0) {
    const serialized = JSON.stringify(index);
    for (const message of request.messages.slice(-currentCount)) {
      if (message.role !== "tool" || message.content !== serialized) continue;
      message.content = JSON.stringify({ day: index.day, page: 0, next_page: index.next_page,
        entries: [], see: "This page is already in recall.entries. Use those entries." });
      referenced = true;
    }
  }
  const initial = cost(request);
  const removed: string[] = [];
  const trace = { window, reserve, initial, limit, tools: cost(request.tools), removed,
    focus: !!data.focus, topic: Array.isArray(data.anchors) ? data.anchors.length : 0 };
  // The live tool transcript grows on every step. Its size belongs to the
  // local measurement, never in the prefix before that same transcript.
  data.context_plan = { window, reserve, limit, tools: trace.tools, removed, focus: trace.focus, topic: trace.topic };
  function measure() {
    first.content = prefix + JSON.stringify(data);
    return cost(request);
  }
  // The target bounds proactive context, never the size of the user's work.
  const target = Math.min(limit, 31000 + cost(request.messages.slice(-currentCount)));
  let used = measure();
  for (const key of optional) {
    if (used <= target) break;
    const value = data[key];
    if (!value || (Array.isArray(value) && !value.length)) continue;
    removed.push(key);
    delete data[key];
    used = measure();
  }
  if ((minimalDesk || used > target) && Array.isArray(data.anchors)) {
    for (const item of data.anchors) if (item.content !== undefined) {
      delete item.content;
      item.read_by_id = true;
      if (!removed.includes("anchor_bodies")) removed.push("anchor_bodies");
    }
    used = measure();
  }
  // Drop older complete exchanges together, keeping the immediately preceding
  // exchange until the hard limit. Never cut through an assistant/tool pairing.
  const history = data.history as { included_turns: number; omitted_turns: number; complete: boolean };
  while (used > target && request.messages.length > currentCount + 1) {
    const next = request.messages.findIndex((m, i) => i > 1 && m.role === "user");
    if (next < 2 || (next === request.messages.length - currentCount && used <= limit)) break;
    request.messages.splice(1, next - 1);
    if (!removed.includes("older_turns")) removed.push("older_turns");
    if (history) {
      history.included_turns--;
      history.omitted_turns++;
      history.complete = false;
    }
    if (request.messages.length === currentCount + 1) data.preceding_turn = null;
    used = measure();
  }
  for (const key of ["compact_turns", "recall", "desk_index", "focus_observation", "displayed_suggestions", "anchors"]) {
    if (used <= limit) break;
    if (!data[key] || (key === "recall" && referenced)) continue;
    removed.push(key);
    if (key === "compact_turns" && Array.isArray(data.compact_turns) && history) {
      history.omitted_turns += data.compact_turns.length;
      history.included_turns -= data.compact_turns.length;
      data.preceding_turn = null;
    }
    delete data[key];
    used = measure();
  }
  return { fits: used <= limit, used, trace };
}
