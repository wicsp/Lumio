import { FocusSnapshot, type ResourceRef, type TextQuoteAnchor } from "@lumio/schema";
import type { PaperRef } from "./state.ts";

// A primary placement moves focus itself. Only that single, turn-local transition
// may continue the placement sequence on the desk where the request originated.
export function placementIsCurrent(desk: string, initial: string | undefined, placed: string | undefined,
    current: { desk: string; primary?: string }, target?: string) {
  return current.desk === desk && (!target || target === desk) &&
    (current.primary === initial || (!!placed && current.primary === placed));
}

export function withReference(focus: FocusSnapshot | undefined, paper?: PaperRef) {
  if (!focus?.primary || !paper || paper.id === focus.primary.id) return focus;
  const ref: ResourceRef = {
    module: paper.kind === "note" ? "knowledge" : "work",
    id: paper.id,
    label: paper.title || "Related material",
  };
  const parsed = FocusSnapshot.safeParse({ ...focus, selected: [ref] });
  return parsed.success ? parsed.data : focus;
}

// Match rendered text across inline markup. Never guess between equal matches.
export function quoteOffset(text: string, anchor: TextQuoteAnchor) {
  const exact = anchor.exact.replace(/\s+/gu, "");
  if (!exact) return;
  const prefix = anchor.prefix?.replace(/\s+/gu, "") ?? "";
  const suffix = anchor.suffix?.replace(/\s+/gu, "") ?? "";
  let best = -1, winner: number | undefined;
  for (let at = text.indexOf(exact); at >= 0; at = text.indexOf(exact, at + 1)) {
    let left = 0, right = 0;
    while (left < prefix.length && prefix[prefix.length - left - 1] === text[at - left - 1]) left++;
    while (right < suffix.length && suffix[right] === text[at + exact.length + right]) right++;
    const score = left + right;
    if (score > best) { best = score; winner = at; }
    else if (score === best) winner = undefined;
  }
  if (winner !== undefined) return { start: winner, end: winner + exact.length };
}

export function revealQuote(root: HTMLElement, anchor: TextQuoteAnchor): boolean {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const spans: { node: Node; start: number; end: number }[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const start = text.length;
    text += node.textContent?.replace(/\s+/gu, "") ?? "";
    if (text.length > start) spans.push({ node, start, end: text.length });
  }
  const match = quoteOffset(text, anchor);
  const selection = window.getSelection();
  if (!match || !selection) return false;
  const range = document.createRange();
  for (const span of spans) {
    if (span.end <= match.start || span.start >= match.end) continue;
    const raw = span.node.textContent ?? "";
    let offset = span.start;
    for (let i = 0; i < raw.length; i++) {
      if (/\s/u.test(raw[i]!)) continue;
      if (offset === match.start) range.setStart(span.node, i);
      if (++offset === match.end) range.setEnd(span.node, i + 1);
    }
  }
  selection.removeAllRanges();
  selection.addRange(range);
  const pane = root.closest(".pd-pane-content");
  if (pane) pane.scrollBy({ top: range.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3 });
  return true;
}

export function presentedInDesk(id: string, slot: "primary" | "reference" | "annotation", body?: string) {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return false;
  const selector = slot === "annotation" ? "[data-pd-annotation]" : "[data-pd-loaded]";
  for (const node of document.querySelectorAll<HTMLElement>(selector)) {
    if (slot === "annotation") {
      if (node.dataset.pdAnnotation !== id || node.dataset.pdBody !== body) continue;
    } else if (node.dataset.pdLoaded !== id || Boolean(node.closest(".pd-pane.reference")) !== (slot === "reference")) continue;
    if (node.closest(".collapsed, [hidden], [aria-hidden=true], [data-peeking]")) continue;
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (rect.width && rect.height && node.contains(document.elementFromPoint(x, y))) return true;
  }
  return false;
}

export async function confirmPresentation(id: string, slot: "primary" | "reference" | "annotation", signal: AbortSignal, body?: string, timeout = 5000) {
  const deadline = performance.now() + timeout;
  do {
    await new Promise(resolve => setTimeout(resolve, 80));
    if (signal.aborted || document.visibilityState !== "visible") break;
    if (presentedInDesk(id, slot, body)) return "presented" as const;
  } while (performance.now() < deadline);
  return "deferred" as const;
}

// Capture synchronously before opening the conversation or awaiting network IO.
// Left and right panes carry equal weight: the focused pane (including a right temporary
// reference) is observed as primary, and the companion pane on screen as secondary.
function visibleLoadedPanels() {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-pd-loaded]")).filter(node =>
    !node.closest(".collapsed, [hidden], [aria-hidden=true], [data-peeking]") && node.getBoundingClientRect().width > 0);
}

function panelForFocus(id: string | undefined) {
  if (!id) return undefined;
  const loaded = visibleLoadedPanels().filter(node => node.dataset.pdLoaded === id);
  return loaded.find(node => Boolean(node.closest(".pd-pane.active"))) ?? loaded[0];
}

function panelForRelated(id: string | undefined, exclude?: HTMLElement) {
  if (!id) return undefined;
  const loaded = visibleLoadedPanels().filter(node => node.dataset.pdLoaded === id && node !== exclude);
  return loaded[0];
}

function onScreen(el: Element) {
  const r = el.getBoundingClientRect();
  const x = (Math.max(r.left, 0) + Math.min(r.right, innerWidth)) / 2;
  const y = (Math.max(r.top, 0) + Math.min(r.bottom, innerHeight)) / 2;
  return r.width > 0 && r.height > 0 && el.contains(document.elementFromPoint(x, y));
}

// Use only the runs in view, especially when the reader pans a two-column draft.
export function readingText(line: Element, pane: DOMRect) {
  if (!line.hasAttribute("data-pdf-page")) return line.textContent ?? "";
  const strip = line.closest(".pd-page-strip")?.getBoundingClientRect() ?? pane;
  let excerpt = line.getAttribute("aria-label") ?? "";
  for (const run of line.querySelectorAll("text")) {
    const rect = run.getBoundingClientRect();
    if (rect.bottom <= pane.top || rect.top >= pane.bottom ||
        rect.right <= strip.left || rect.left >= strip.right) continue;
    excerpt += " " + run.textContent;
    if (excerpt.length >= 320) break;
  }
  return excerpt;
}

function visibleText(root?: HTMLElement) {
  if (!root) return;
  const text: string[] = [];
  const pane = root.getBoundingClientRect();
  for (const line of root.querySelectorAll("[data-pdf-page],[data-reading] :is(p,h1,h2,h3,li,blockquote),.cm-content .cm-line")) {
    if (!onScreen(line) || line.querySelector("p,li")) continue;
    text.push(readingText(line, pane).trim());
    if (text.join(" ").length >= 320) break;
  }
  return text.join(" ").replace(/\s+/gu, " ").slice(0, 320) || undefined;
}

export function observeDesk(base: FocusSnapshot | undefined, desk: string, revision: number, relatedPaper?: PaperRef) {
  const primary = panelForFocus(base?.primary?.id);
  const secondary = panelForRelated(relatedPaper?.id, primary);
  const right = relatedPaper && relatedPaper.id !== base?.primary?.id ? {
    module: relatedPaper.kind === "note" ? "knowledge" : "work",
    id: relatedPaper.id,
    revision: secondary?.dataset.revision,
  } : undefined;
  const displayed = primary ? Array.from(primary.querySelectorAll<HTMLElement>("[data-suggestion]"))
    .filter(onScreen).map(n => n.dataset.suggestion!).slice(0, 8) : [];
  const scene = {
    desk,
    revision,
    captured_at: new Date().toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    displayed,
    viewport: visibleText(primary),
    right,
    right_viewport: right && visibleText(secondary),
    draft: primary?.dataset.draft ? true : undefined,
  };
  const focus = {
    ...base,
    primary: base?.primary && { ...base.primary, revision: primary?.dataset.revision ?? base.primary.revision },
  };
  for (const candidate of [
    scene,
    { ...scene, right_viewport: undefined, viewport: undefined },
    { ...scene, right: undefined, right_viewport: undefined, viewport: undefined },
  ]) {
    const parsed = FocusSnapshot.safeParse({ ...focus, scene: candidate });
    if (parsed.success) return parsed.data;
  }
  return withReference(base, relatedPaper);
}
