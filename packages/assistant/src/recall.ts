import type { AssistantMessage, ResourceRef } from "@lumio/schema";

export interface RecallQuery {
  query: string;
  day?: string;
  resource?: string;
  message?: string;
  offset?: number;
}

export interface Exchange {
  records: readonly AssistantMessage[];
  refs: ResourceRef[];
}

const historical = /早些|刚才|上次|继续|之前|回到|切回|回看|回顾|上回|刚刚|原话|聊过|提过|还记得|记得|讨论过|第[一二三四五六七八九\d]+[个种条项]|聊了|谈过|说过|说了|问过|讨论了|聊天记录|我们的对话|\b(?:back to|return to|previous|earlier|recall|discussed|continue|(?:we|I|you) (?:talk|discuss|say|ask|mention)(?:ed)?)\b/iu;
const numbered = /(?:^|\n|\s)(?:[12一二][.、)）]|[①②]|[-*] )|第[一二]种|方案[一二AB]|option [12AB]/iu;

export function recallTerms(query: string) {
  const terms = new Set<string>();
  for (const [word] of query.toLowerCase().replace(/\d{4}-\d\d-\d\d|昨天|昨晚|前天|今天|回到|切回|回看|刚才|刚刚|上次|上回|之前|聊了|说过|说了|谈过|问过|讨论了?|怎么样|怎么|继续|我们|那个|这个|什么|看看|第[一二三四五六七八九十\d]+[种个条项]|回顾|原话|记得|话题|聊过|提过|关于|一下|哪些|聊天记录|那天|的内容|\b(?:last night|yesterday|today|back to|return to|earlier|previous|discussed|discuss|talk|about|what|did|topic|continue|recall|that|the)\b/gu, " ")
    .slice(0, 800).matchAll(/[a-z0-9_-]{3,}|[\p{Script=Han}]+/gu)) {
    if (/^[a-z0-9_-]/u.test(word)) terms.add(word);
    else for (let i = 1; i < word.length; i++) terms.add(word.slice(i - 1, i + 1));
  }
  return [...terms].slice(0, 24);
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

export function isRecall(query: string) { return historical.test(query); }

export function recallDay(query: RecallQuery, now: string, zone?: string) {
  const day = query.day ?? query.query.match(/\b\d{4}-\d\d-\d\d\b/u)?.[0];
  if (day || !zone) return day;
  const delta = /前天/u.test(query.query) ? 2 : /昨天|昨晚|yesterday|last night/iu.test(query.query) ? 1 : /今天|today/iu.test(query.query) ? 0 : undefined;
  if (delta === undefined) return;
  const today = localDay(now, zone);
  return new Date(Date.parse(today) - delta * 86400000).toISOString().slice(0, 10);
}

/** Text excerpts only. Never synthesize tool results, replay actions or return provider state. */
export async function recall(history: readonly Exchange[], request: RecallQuery, now: string, zone: string | undefined,
  visible: (refs: ResourceRef[]) => Promise<boolean>, manual = false) {
  const terms = recallTerms(request.query);
  const day = recallDay(request, now, zone);
  const format = dayFormat(zone ?? "UTC");
  const ordinal = /第.种|第.个|第.条|第.项|first|second|third/iu.test(request.query);
  const candidates = [];
  for (const turn of history) {
    const question = turn.records[0], answer = turn.records.at(-1);
    if (question?.role !== "user" || answer?.role !== "assistant" || !answer.content.trim()) continue;
    if (request.message && question.id !== request.message && answer.id !== request.message) continue;
    if (request.resource && !turn.refs.some(r => r.id === request.resource)) continue;
    if (day && formattedDay(format, question.created) !== day) continue;
    const text = (question.content + "\n" + answer.content).toLowerCase();
    const hits = terms.filter(word => text.includes(word)).length;
    const options = ordinal && numbered.test(answer.content);
    if (!day && !request.resource && !request.message && !hits && !options && (manual || terms.length > 0 || !isRecall(request.query))) continue;
    // A day narrows a topical query. It must not make a zero-overlap
    // exchange relevant. Broad "what did we discuss today?" has no terms.
    if ((manual || day) && terms.length && !hits && !request.message && !(options && !manual)) continue;
    const reasons = [day && "date", request.resource && "topic", request.message && "message", hits && "keywords", options && "ordered_options"].filter(Boolean);
    if (!reasons.length) reasons.push("recent");
    candidates.push({ question, answer, refs: turn.refs, reasons, score: hits + (options ? 8 : 0) });
  }
  candidates.sort((a, b) => b.score - a.score || Date.parse(b.question.created) - Date.parse(a.question.created));
  const entries = [];
  const offset = request.offset ?? 0;
  for (const { question, answer, refs, reasons } of candidates.slice(0, 12)) {
    if (refs.length > 24 || !await visible(refs)) continue;
    const size = request.message ? 4000 : 1500;
    const questionText = question.content.slice(offset, offset + size);
    const replyText = answer.content.slice(offset, offset + size);
    const more = Math.max(question.content.length, answer.content.length) > offset + size;
    entries.push({ first_message: question.id, last_message: answer.id, created: question.created,
      question: questionText, reply: replyText, reasons, ...(more && { next_offset: offset + size }) });
    if (entries.length >= (manual ? 4 : 2)) break;
  }
  return { day, timezone: zone ?? "UTC", entries };
}

export function recallTool(set: (q: RecallQuery) => void) {
  return {
    spec: { name: "history__recall", description: "Read earlier authorized exchanges without changing the page. See recall.entries in the next context. Use message and next_offset to continue a long exchange. No actions.",
      input_schema: { type: "object", additionalProperties: false, properties: {
        query: { type: "string", maxLength: 256, description: "Words from the exchange" },
        day: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Local calendar date" },
        resource: { type: "string", description: "Topic resource ID" },
        message: { type: "string", description: "Original message ID" },
        offset: { type: "integer", minimum: 0 },
      } } },
    effect: "read" as const,
    async execute(args: Record<string, unknown>) {
      const { query = "", day, resource, message, offset } = args;
      if (typeof query !== "string" || query.length > 256 ||
          (day !== undefined && (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/u.test(day))) ||
          (resource !== undefined && (typeof resource !== "string" || resource.length > 64)) ||
          (message !== undefined && (typeof message !== "string" || !/^amsg_[0-9A-Z]{26}$/u.test(message))) ||
          (offset !== undefined && (!message || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)) ||
          !(query.trim() || day || resource || message)) return { error: "Provide a topic, date, message ID or keywords." };
      set({ query, day, resource, message, offset });
      return { status: "requested", result: "See recall in the current workbench data. Only visible sources are returned." };
    },
  };
}
