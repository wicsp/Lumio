import { t } from "../i18n.ts";
import type { DeskModel } from "./state.ts";

// Keep the mark stable across renames and reordering. The name carries the meaning.
export function deskColor(id: string) {
  if (id === "free") return "var(--pd-ink-3)";
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  // A golden-angle step separates even consecutive IDs.
  return `oklch(var(--pd-mark-lightness) 0.11 ${(hash * 137.508) % 360})`;
}

export function CurrentDesk({ desk }: { desk: DeskModel }) {
  return (
    <span className="pd-current-desk" role="status" title={desk.name}>
      <span className="sr-only">{t("Current desk")} </span>
      <bdi>{desk.name}</bdi>
    </span>
  );
}
