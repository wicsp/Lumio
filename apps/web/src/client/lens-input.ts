export type LensAction = "previous" | "next" | "confirm" | "toggle" | "clear";
export type LensInput = (dispatch: (action: LensAction) => void) => () => void;
export function keyAction(key: string): LensAction | undefined {
  switch (key) {
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
      return "previous";
    case "ArrowRight":
    case "ArrowDown":
    case "PageDown":
      return "next";
    case "Enter":
      return "confirm";
    case " ":
    case "MediaPlayPause":
      return "toggle";
    case "Escape":
    case "MediaStop":
      return "clear";
  }
}

// Only a focused, foreground display panel owns these keys. No BLE discovery or media-session takeover.
export function keyboardRing(panel: HTMLElement): LensInput {
  return (dispatch) => {
    function press(e: KeyboardEvent) {
      if (
        document.hidden ||
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey
      )
        return;
      const target = e.target as HTMLElement;
      if (target.closest("input,textarea,select,[contenteditable]")) return;
      const action = keyAction(e.key);
      if (!action || (target.closest("button") && ["Enter", " "].includes(e.key))) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) dispatch(action);
    }
    panel.addEventListener("keydown", press);
    return () => panel.removeEventListener("keydown", press);
  };
}

// Four fixed baselines on 540 × 220. The upstream text block limit counts UTF-16 units.
export function lensPages(text: string): string[][] {
  const rows: string[] = [];
  const clean = text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "");
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let row = "",
    cells = 0;
  function flush() {
    if (row.trim()) rows.push(row);
    row = "";
    cells = 0;
  }
  for (const { segment } of segments.segment(clean)) {
    if (segment === "\n") {
      flush();
      continue;
    }
    const width = /^[ -~]$/.test(segment) ? 1 : 2;
    if (row.length + segment.length > 22 || cells + width > 36) flush();
    if (segment.length > 22) throw new RangeError("LENS_GRAPHEME");
    row += segment;
    cells += width;
  }
  flush();
  const result: string[][] = [];
  for (let i = 0; i < rows.length; i += 4) result.push(rows.slice(i, i + 4));
  return result;
}
