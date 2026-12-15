import { paperIdentity } from "@lumio/knowledge";
import type { AssistantToolCall } from "@lumio/schema";
import { normalizeCaptureUrl } from "./inbox-extract.ts";

export const maxPapers = 5;
function requestedCount(word: string) {
  if (/^(?:一|one)$/iu.test(word)) return 1;
  if (/^(?:两|二|two|both)$/iu.test(word)) return 2;
  if (/^(?:三|three)$/iu.test(word)) return 3;
  if (/^(?:四|four)$/iu.test(word)) return 4;
  if (/^(?:五|five)$/iu.test(word)) return 5;
  return Number(word);
}

export function refusesImport(text: string) {
  return /(?:不要|不能|别|不用|不必|无需|不想|禁止|暂不|先不|不允许|不需要|不再|莫|不)(?:再|自动|帮我|直接|先){0,3}(?:把.{0,16})?(?:收|存|导入|入库)|\b(?:do not|don't|don’t|never|without)\b.{0,35}\b(?:save|import)/iu.test(text);
}

// Only an explicit request can extend the current-message URL allowlist.
export function paperIntent(text: string) {
  if (!/(?:导入|入库|\bimport\b)/iu.test(text) || refusesImport(text) ||
      /[“”「」"‘’]|如何|怎么|示例|举例|假如|如果|能否|是否|为什么|[?？]|\b(?:example|if|how to|can i)\b/iu.test(text)) return;
  const number = text.match(/([一二两三四五六七八九十\d]+)\s*篇|\b(one|two|both|three|four|five|\d+)\b/iu);
  const word = (number?.[1] ?? number?.[2])?.toLowerCase();
  const count = word ? requestedCount(word) : undefined;
  if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > maxPapers)) return;
  if (/第.{1,3}篇|其中|除了|仅|只要|只导入|\b(?:first|second|except|only)\b/iu.test(text)) return;
  if (/(?:这|那|上面|上述|推荐的|刚才|前面|刚刚|之前|前一条|上一条).{0,15}(?:篇|论文)|\b(?:these|those|both|them|recommended papers)\b/iu.test(text))
    return { source: "reply" as const, count: count ?? (/[这那]篇/u.test(text) ? 1 : undefined) };
  if (/(?:搜|查找|检索|找|search|find)/iu.test(text) && /论文|篇|\bpapers?\b/iu.test(text))
    return { source: "search" as const, count };
}

export function canonicalPaper(raw: string) {
  try {
    if (raw.length > 2048) return;
    const url = new URL(normalizeCaptureUrl(raw));
    const kind = url.hostname === "arxiv.org" ? "arxiv" : url.hostname === "doi.org" ? "doi" : undefined;
    if (!kind || url.port || url.username || url.password || url.search) return;
    if (paperIdentity(url.href, kind)) return url.href;
  } catch { /* Not a recognized paper URL. */ }
}

// Only a standalone, explicitly labelled alternatives section can delimit a
// primary list. Never satisfy a count by slicing an undifferentiated list.
export function recommendedPapers(answer: string, count?: number) {
  const heading = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?(?:(?:[一二两三四五\d]+[个篇])?(?:可替换的?)?备选(?:论文|方案)?|(?:optional )?alternatives?)(?:\*\*)?[ \t]*(?:（[^）\n]{0,48}）|\([^\n)]{0,48}\))?[：:]?[ \t]*$/imu.exec(answer);
  if (!heading) return paperLinks(answer);
  const primary = paperLinks(answer.slice(0, heading.index));
  const tail = answer.slice(heading.index + heading[0].length);
  if (!count || primary.length !== count || !paperLinks(tail).length ||
      /^[ \t]*(?:#{1,6}\s|(?:\*\*[^*\n]+\*\*)[ \t]*$)/mu.test(tail)) return [];
  return primary;
}

function paperLinks(answer: string) {
  const papers = new Set<string>();
  // Read the final answer only, never URL-shaped substrings inside arbitrary URLs.
  for (const match of answer.matchAll(/https?:\/\/[^\s<>"'，。！？；、）】]+|\barxiv\s*[:：]\s*(\d{4}\.\d{4,5}(?:v\d+)?)\b|\bdoi\s*[:：]\s*(10\.\d{4,9}\/[^\s<>"'，。！？；、）】]+)/giu)) {
    const raw = match[1] ? "https://arxiv.org/abs/" + match[1] : match[2] ? "https://doi.org/" + match[2] : match[0];
    const paper = canonicalPaper(raw.replace(/[.,;!?)\]*]+$/, ""));
    if (paper) papers.add(paper);
    if (papers.size > maxPapers) return [];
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
