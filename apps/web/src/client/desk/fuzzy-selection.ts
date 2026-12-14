export type SelectionGranularity = "raw" | "sentence" | "paragraph";

export interface SnappedSelection {
  docId: string;
  docTitle: string;
  raw: string;
  sentence: string;
  paragraph: string;
  granularity: SelectionGranularity;
}

export interface ViewportExcerpt {
  docId: string;
  docTitle: string;
  excerpt: string;
}

const SENTENCE_END = /[。！？!?\n]/;

function clampGraphemes(text: string, max = 480): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(cleaned)];
  if (segments.length <= max) return cleaned;
  return segments.slice(0, max - 1).map(s => s.segment).join("") + "…";
}

/**
 * Snaps a rough/fuzzy text selection to clean word/raw, sentence, and paragraph boundaries
 * so users never have to drag-select with pixel precision.
 */
export function snapSelection(
  fullText: string,
  rawExact: string,
): { raw: string; sentence: string; paragraph: string; defaultGranularity: SelectionGranularity } {
  const raw = rawExact.trim();
  if (!raw || !fullText) {
    return { raw, sentence: raw, paragraph: raw, defaultGranularity: "raw" };
  }

  const idx = fullText.indexOf(raw);
  if (idx < 0) {
    return { raw, sentence: raw, paragraph: raw, defaultGranularity: "raw" };
  }

  // Expand to paragraph boundary (\n\n or single \n if markdown block)
  let pStart = fullText.lastIndexOf("\n\n", idx);
  pStart = pStart < 0 ? 0 : pStart + 2;
  let pEnd = fullText.indexOf("\n\n", idx + raw.length);
  pEnd = pEnd < 0 ? fullText.length : pEnd;
  const paragraph = fullText.slice(pStart, pEnd).trim() || raw;

  // Expand to sentence boundary within the paragraph
  let sStart = idx;
  while (sStart > pStart) {
    const ch = fullText[sStart - 1] ?? "";
    if (SENTENCE_END.test(ch) || (ch === "." && /\s/.test(fullText[sStart] ?? ""))) break;
    sStart--;
  }
  let sEnd = idx + raw.length;
  while (sEnd < pEnd) {
    const ch = fullText[sEnd] ?? "";
    sEnd++;
    if (SENTENCE_END.test(ch) || (ch === "." && /\s/.test(fullText[sEnd] ?? " "))) break;
  }
  const sentence = fullText.slice(sStart, sEnd).trim() || raw;

  // Short terms (<= 14 chars, e.g. an unfamiliar paper term) default to "raw";
  // longer rough drags default to snapped "sentence" for effortless reading flow.
  const defaultGranularity: SelectionGranularity =
    raw.length <= 14 ? "raw" : sentence.length <= 360 ? "sentence" : "paragraph";

  return { raw, sentence, paragraph, defaultGranularity };
}

export function activeSelectionText(selection: SnappedSelection): string {
  const chosen =
    selection.granularity === "raw"
      ? selection.raw
      : selection.granularity === "sentence"
        ? selection.sentence
        : selection.paragraph;
  return clampGraphemes(chosen, 480);
}
