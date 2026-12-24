import { ChevronDown } from "lucide-react";
import { t } from "../i18n.ts";
import type { DeskModel } from "./state.ts";

// Keep the mark stable across renames and reordering. The name carries the meaning.
export function deskColor(id: string) {
  if (id === "free") return "var(--pd-ink-4)";
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  // A golden-angle step separates even consecutive IDs.
  return `oklch(var(--pd-mark-lightness) 0.11 ${(hash * 137.508) % 360})`;
}

export function CurrentDesk({
  desk,
  onClick,
  expanded,
  showMenuHint,
}: {
  desk: DeskModel;
  onClick?(): void;
  expanded?: boolean;
  showMenuHint?: boolean;
}) {
  const label = (
    <span className="pd-current-desk-label" role="status">
      <span className="sr-only">{t("Current desk")} </span>
      <bdi>{desk.name}</bdi>
    </span>
  );
  if (!onClick) {
    return <span className="pd-current-desk" title={desk.name}>{label}</span>;
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={desk.name}
      aria-expanded={expanded}
      className="pd-current-desk pd-current-desk-btn"
    >
      {label}
      {showMenuHint && (
        <ChevronDown
          size={14}
          strokeWidth={1.6}
          className={`shrink-0 text-[var(--pd-ink-3)] transition-transform duration-150 ${expanded ? "rotate-180" : ""}`}
        />
      )}
    </button>
  );
}
