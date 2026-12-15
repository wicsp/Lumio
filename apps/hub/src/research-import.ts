import { paperIdentity } from "@lumio/knowledge";
import type { AssistantToolCall } from "@lumio/schema";
import { normalizeCaptureUrl } from "./inbox-extract.ts";

export const maxPapers = 5;
export function canonicalPaper(raw: string) {
  try {
    if (raw.length > 2048) return;
    const url = new URL(normalizeCaptureUrl(raw));
    const kind = url.hostname === "arxiv.org" ? "arxiv" : url.hostname === "doi.org" ? "doi" : undefined;
    if (!kind || url.port || url.username || url.password || url.search) return;
    if (paperIdentity(url.href, kind)) return url.href;
  } catch { /* Not a recognized paper URL. */ }
}

// Parse identifiers only. The agent, not the URL allowlist, selects a subset.
export function paperLinks(answer: string) {
  const papers = new Set<string>();
  // Read the final answer only, never URL-shaped substrings inside arbitrary URLs.
  for (const match of answer.matchAll(/https?:\/\/[^\s<>"'，。！？；、）】]+|\barxiv\s*[:：]\s*(\d{4}\.\d{4,5}(?:v\d+)?)\b|\bdoi\s*[:：]\s*(10\.\d{4,9}\/[^\s<>"'，。！？；、）】]+)/giu)) {
    const raw = match[1] ? "https://arxiv.org/abs/" + match[1] : match[2] ? "https://doi.org/" + match[2] : match[0];
    const paper = canonicalPaper(raw.replace(/[.,;!?)\]*]+$/, ""));
    if (paper) papers.add(paper);
  }
  return [...papers];
}

export function returnedBySearch(calls: AssistantToolCall[], paper: string) {
  return calls.some(call => {
    if (call.name !== "web__search" || call.private_read || call.status !== "succeeded") return false;
    const results = (call.result as { results?: unknown })?.results;
    return Array.isArray(results) && results.some(item => typeof item?.url === "string" && canonicalPaper(item.url) === paper);
  });
}

export async function recentPaper(paper: string, reply: (offset?: number) => Promise<string | undefined>) {
  for (let i = 0; i < 3; i++) {
    const answer = await reply(i);
    if (answer === undefined) break;
    if (paperLinks(answer).includes(paper)) return true;
  }
  return false;
}
