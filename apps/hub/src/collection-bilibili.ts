import { CAPTURE_LIMITS, CollectionSource, type CollectionSource as Source } from "@lumio/schema";
import { fetchCapture, type CaptureNetwork } from "./inbox-fetch.ts";

const apiHost = "api.bilibili.com";
const apiTarget = (url: URL) => url.protocol === "https:" && !url.port && url.hostname === apiHost;
const subtitleTarget = (url: URL) => url.protocol === "https:" && !url.port &&
  ["hdslb.com", "bilivideo.com", "bilibili.com"].some(host => url.hostname === host || url.hostname.endsWith("." + host));
const json = (type: string) => /^(?:application\/json|text\/plain)(?:;|$)/i.test(type);

async function jsonAt<T>(url: string, signal: AbortSignal, network: CaptureNetwork, allowed = apiTarget): Promise<T | undefined> {
  try {
    const response = await fetchCapture(url, signal, network, json, allowed);
    return JSON.parse(response.body) as T;
  } catch { signal.throwIfAborted(); }
}

type VideoReply = { code?: number; data?: {
  aid?: number; title?: string; desc?: string; cid?: number; pages?: { cid?: number }[];
} };
type Track = { lan?: string; subtitle_url?: string; ai_type?: number };
type PlayerReply = { data?: { subtitle?: { subtitles?: Track[] } } };
const score = (track: Track) => (/^ai-/i.test(track.lan ?? "") || track.ai_type ? 0 : 10) + (/^zh/i.test(track.lan ?? "") ? 2 : 0);

export async function readBilibiliSource(url: string, signal: AbortSignal, network: CaptureNetwork): Promise<Source | undefined> {
  const parsed = new URL(url);
  const id = parsed.pathname.split("/").filter(Boolean).at(-1)!;
  const query = id.startsWith("av") ? "aid=" + id.slice(2) : "bvid=" + encodeURIComponent(id);
  const info = await jsonAt<VideoReply>(`https://${apiHost}/x/web-interface/view?${query}`, signal, network);
  if (info?.code !== 0 || !info.data) return;
  const { title, desc, aid, pages, cid } = info.data;
  const part = Number(parsed.searchParams.get("p") ?? 1);
  const partCid = pages?.[part - 1]?.cid ?? (part === 1 ? cid : undefined);
  const source = {
    kind: "video" as const, url,
    title: typeof title === "string" ? title.trim().slice(0, 500) || undefined : undefined,
    description: typeof desc === "string" ? desc.trim().slice(0, CAPTURE_LIMITS.max_content_chars) || undefined : undefined,
  };
  if (Number.isSafeInteger(aid) && Number.isSafeInteger(partCid)) {
    for (const endpoint of ["wbi/v2", "v2"]) {
      const list = await jsonAt<PlayerReply>(`https://${apiHost}/x/player/${endpoint}?aid=${aid}&cid=${partCid}`, signal, network);
      const tracks = list?.data?.subtitle?.subtitles;
      if (!Array.isArray(tracks)) continue;
      for (const track of tracks.filter(item => typeof item?.subtitle_url === "string").sort((a, b) => score(b) - score(a)).slice(0, 3)) {
        const captionUrl = URL.parse(track.subtitle_url!, "https://www.bilibili.com");
        if (!captionUrl || !subtitleTarget(captionUrl)) continue;
        const caption = await jsonAt<{ body?: { content?: string }[] }>(captionUrl.href, signal, network, subtitleTarget);
        if (!Array.isArray(caption?.body)) continue;
        const text = caption.body.map(cue => typeof cue?.content === "string" ? cue.content.trim() : "").filter(Boolean)
          .join("\n").slice(0, CAPTURE_LIMITS.max_content_chars).trim();
        if (text) return CollectionSource.parse({ ...source, subtitles: { state: "available", text, language: track.lan?.slice(0, 32) } });
      }
    }
  }
  return CollectionSource.parse({ ...source, subtitles: { state: "unavailable" } });
}
