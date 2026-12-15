import type { AssistantMessage, ResourceRef } from "@lumio/schema";

export interface RecallQuery {
  query: string;
  day?: string;
  resource?: string;
  message?: string;
  offset?: number;
  page?: number;
}

export interface Exchange {
  records: readonly AssistantMessage[];
  refs: ResourceRef[];
  status?: string;
}

// Only an explicit search argument from the agent is used for text retrieval.
// No domain terms, interrogatives or date words are interpreted here.
function searchTerms(query: string) {
  return [...new Set(query.trim().toLowerCase().split(/\s+/u).filter(Boolean))].slice(0,24);
}

export function localDay(date: string, zone: string) {
  return formattedDay(dayFormat(zone), date);
}

function dayFormat(timeZone: string) {
  return new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
}

function formattedDay(format: Intl.DateTimeFormat, date: string) {
  const fields = format.formatToParts(new Date(date));
  return ["year","month","day"].map(k => fields.find(f => f.type === k)?.value).join("-");
}

/** Text excerpts only. Never synthesize tool results, replay actions or return provider state. */
export async function recall(history: readonly Exchange[], request: RecallQuery, zone: string | undefined,
  visible: (refs: ResourceRef[]) => Promise<boolean>) {
  const terms = searchTerms(request.query);
  const day = request.day;
  const format = dayFormat(zone ?? "UTC");
  const candidates = [];
  for (const turn of history) {
    const question = turn.records[0], answer = turn.records.at(-1);
    if (question?.role !== "user") continue;
    const incomplete = turn.status !== undefined && turn.status !== "done";
    if (!incomplete && (answer?.role !== "assistant" || !answer.content.trim())) continue;
    const response = incomplete ? undefined : answer;
    if (request.message && question.id !== request.message && response?.id !== request.message) continue;
    if (request.resource && !turn.refs.some(r => r.id === request.resource)) continue;
    if (day && formattedDay(format, question.created) !== day) continue;
    const text = (question.content + "\n" + (response?.content ?? "")).toLowerCase();
    const userHits = terms.filter(word => question.content.toLowerCase().includes(word)).length;
    const hits = terms.filter(word => text.includes(word)).length;
    if (!request.message && terms.length && !hits) continue;
    const reasons = [day && "date", request.resource && "topic", request.message && "message", hits && "keywords"].filter(Boolean);
    if (!reasons.length) reasons.push("recent");
    candidates.push({ question, answer: response, status: turn.status, refs: turn.refs, reasons, score: userHits * (terms.length + 1) + hits });
  }
  candidates.sort((a, b) => b.score - a.score || Date.parse(b.question.created) - Date.parse(a.question.created));
  const entries = [];
  const offset = request.offset ?? 0;
  for (const { question, answer, status, refs, reasons } of candidates.slice(0, 12)) {
    if (refs.length > 24 || !await visible(refs)) continue;
    const size = request.message ? 4000 : 1500;
    const questionText = question.content.slice(offset, offset + size);
    const replyText = answer?.content.slice(offset, offset + size);
    const more = Math.max(question.content.length, answer?.content.length ?? 0) > offset + size;
    entries.push({ first_message: question.id, last_message: answer?.id, created: question.created, ...(status && { status }),
      question: questionText, reply: replyText, reasons, ...(more && { next_offset: offset + size }) });
    if (entries.length >= 4) break;
  }
  return { day, timezone: zone ?? "UTC", entries };
}

// Page by visible user utterances, not by successful replies. A failed
// operation is still part of the user's day but its draft is not an answer.
export async function dayIndex(history: readonly Exchange[], day: string, timezone: string,
  visible: (refs: ResourceRef[]) => Promise<boolean>, page = 0, pageSize = 24) {
  const format = dayFormat(timezone);
  const entries = [];
  let skip = page * pageSize;
  for (const turn of history) {
    const user = turn.records[0], reply = turn.records.at(-1);
    if (user?.role !== "user" || formattedDay(format, user.created) !== day ||
        turn.refs.length > 24 || !await visible(turn.refs)) continue;
    if (skip > 0) { skip--; continue; }
    if (entries.length === pageSize) return { day, timezone, entries, page, next_page: page + 1 };
    const answer = turn.status === "done" && reply?.role === "assistant" ? reply.content : "";
    entries.push({ first_message: user.id, created: user.created, status: turn.status,
      question: user.content.slice(0, 140), ...(answer && { reply: answer.slice(0, 90) }),
      ...(user.content.length > 140 || answer.length > 90 ? { excerpt: true } : {}), reasons: ["date"] });
  }
  return { day, timezone, entries, page };
}

export function recallTool(set: (q: RecallQuery, call?: string) => void, append = false) {
  return {
    spec: { name: "history__recall", description: append ? "Read authorized exchanges. For a day index use day and optional zero-based page. For details use message and next_offset as offset. Each call returns its own result within the requested day." : "Read earlier authorized exchanges without changing the page. See recall.entries in the next context. Use message and next_offset to continue a long exchange. No actions.",
      input_schema: { type: "object", additionalProperties: false, properties: {
        query: { type: "string", maxLength: 256, description: "Words from the exchange" },
        day: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Local calendar date" },
        resource: { type: "string", description: "Topic resource ID" },
        message: { type: "string", description: "Original message ID" },
        offset: { type: "integer", minimum: 0 },
        ...(append && { page: { type: "integer", minimum: 0 } }),
      } } },
    effect: "read" as const,
    async execute(args: Record<string, unknown>, context?: { request: string }) {
      const { query = "", day, resource, message, offset, page } = args;
      if (typeof query !== "string" || query.length > 256 ||
          (day !== undefined && (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/u.test(day))) ||
          (resource !== undefined && (typeof resource !== "string" || resource.length > 64)) ||
          (message !== undefined && (typeof message !== "string" || !/^amsg_[0-9A-Z]{26}$/u.test(message))) ||
          (offset !== undefined && (!message || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)) ||
          (page !== undefined && (!append || typeof page !== "number" || !Number.isSafeInteger(page) || page < 0 || message || resource || query.trim())) ||
          !(query.trim() || day || resource || message)) return { error: "Provide a topic, date, message ID or keywords." };
      set({ query, day, resource, message, offset, ...(page !== undefined && { page }) }, context?.request);
      if (append) return { status: "requested" };
      return { status: "requested", result: "See recall in the current workbench data. Only visible sources are returned." };
    },
  };
}
