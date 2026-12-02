import type { Capture, CaptureCreate } from "@lumio/schema";
import { newRequestId } from "./commands.ts";

const SHARE_KEY = "lumio.web.share";
const URL_ONLY = /^https?:\/\/\S+$/i;

/** 系统分享进来的内容（main.ts 写入，Inbox 取出一次）。 */
export interface SharedCapture { url?: string; title?: string; text?: string }

/** 从分享参数里整理出要捕获的内容；什么都没有时返回 undefined。分享的 text 里常常只有一个链接。 */
export function sharedCapture(params: URLSearchParams): SharedCapture | undefined {
  const pick = (name: string) => params.get(name)?.trim() || undefined;
  let url = pick("url"), text = pick("text");
  const title = pick("title");
  if (!url && text && URL_ONLY.test(text)) { url = text; text = undefined; }
  if (!url && text) {
    const found = /https?:\/\/\S+/i.exec(text)?.[0];
    if (found && text.replace(found, "").trim().length < 200) { url = found; text = undefined; }
  }
  return url || text ? { ...(url ? { url } : {}), ...(title ? { title } : {}), ...(text ? { text } : {}) } : undefined;
}

export function stashShare(share: SharedCapture): void {
  try { sessionStorage.setItem(SHARE_KEY, JSON.stringify(share)); } catch { /* 存储不可用时放弃这次分享 */ }
}

export function takeShare(): SharedCapture | undefined {
  try {
    const raw = sessionStorage.getItem(SHARE_KEY);
    sessionStorage.removeItem(SHARE_KEY);
    return raw ? JSON.parse(raw) as SharedCapture : undefined;
  } catch { return undefined; }
}

/** 输入框里的文字 → 捕获请求：单独一个网址按链接存，其余按粘贴的正文存。 */
export function captureInput(value: string, channel: CaptureCreate["channel"], title?: string): CaptureCreate | undefined {
  const text = value.trim();
  if (!text) return undefined;
  const base = { request_id: newRequestId("capture"), channel, ...(title ? { title } : {}) };
  return URL_ONLY.test(text) ? { ...base, url: text } : { ...base, content: { format: "text", body: text } };
}

export function collectionCaptures(captures: readonly Capture[]): Capture[] {
  return captures.filter(capture => capture.triage !== "discard").sort((a, b) =>
    Number(b.state === "failed") - Number(a.state === "failed") || Date.parse(b.created) - Date.parse(a.created) || b.id.localeCompare(a.id));
}
