import { CAPTURE_LIMITS, CollectionSource } from "@lumio/schema";
import { bilibiliTranscript, snapshotPage, youtubeTranscript } from "./inject.ts";
import { buildCapture, strategyFor, transcriptText, type PageSnapshot, type TranscriptResult } from "./page.ts";

export async function collectPage(tabId: number, url: string, title: string | undefined, requestId: string,
  document?: { id: string; page: PageSnapshot }) {
  const strategy = strategyFor(url);
  if (strategy === "unsupported") return;
  const target = { tabId, ...(document ? { documentIds: [document.id] } : {}) };
  let page = document?.page;
  let transcript: TranscriptResult | undefined;
  let unreadable = false;
  try {
    if (strategy === "page" && !page) page = (await chrome.scripting.executeScript({ target, func: snapshotPage }))[0]?.result as PageSnapshot | undefined;
    else if (strategy === "bilibili" || strategy === "youtube") {
      transcript = (await chrome.scripting.executeScript({ target, world: "MAIN", func: strategy === "bilibili" ? bilibiliTranscript : youtubeTranscript }))[0]?.result as TranscriptResult | undefined;
    }
  } catch { unreadable = true; }
  const built = buildCapture({ strategy, url, title, page, transcript, requestId });
  const base = { url, title: built.request.title };
  const clip = (text: string | undefined) => text?.trim().slice(0, CAPTURE_LIMITS.max_content_chars) || undefined;
  const caption = transcript && clip(transcriptText(transcript));
  const address = new URL(url);
  const repository = address.hostname === "github.com" && /^\/[^/]+\/[^/]+\/?$/.test(address.pathname);
  const intro = repository && clip(page?.description);
  const source: CollectionSource = strategy === "youtube" || strategy === "bilibili"
    ? { ...base, kind: "video", description: clip(transcript?.description),
      subtitles: caption ? { state: "available", text: caption, language: transcript?.lang } : { state: "unavailable" } }
    : built.request.content ? { ...base, kind: repository ? "repository" : "page",
      content: intro ? { format: "text", body: intro } : built.request.content }
    : { ...base, kind: "link" };
  return { source: CollectionSource.parse(source), built, unreadable };
}
