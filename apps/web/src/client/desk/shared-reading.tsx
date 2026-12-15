import { useState } from "react";
import type { SharedReading } from "@lumio/schema";
import { t } from "../i18n.ts";

export function ReadingSources({ data, open }: { data: SharedReading; open(id: string): void }) {
  const [filter, setFilter] = useState("");
  const { original, passages } = data;
  if (!original && !passages.length) return null;
  const titles = new Map(passages.map((p) => [p.note, p.title]));
  const visible = titles.has(filter) ? filter : "";
  return (
    <section className="space-y-4 mt-10 border-t border-[var(--pd-edge)] pt-5 text-[13px] text-[var(--pd-ink-2)]">
      {original && (
        <details>
          <summary className="cursor-pointer font-semibold">{t("Original text")}</summary>
          <div className="mt-3 whitespace-pre-wrap break-words leading-relaxed">{original.body}</div>
        </details>
      )}
      {!!passages.length && (
        <>
          <div className="flex flex-wrap gap-2 items-center justify-between">
            <h3 className="font-semibold">{t("Related passages")}</h3>
            {titles.size > 1 && (
              <select
                aria-label={t("Filter by source")}
                className="max-w-[60%] text-xs bg-transparent"
                value={visible}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="">{t("All sources")}</option>
                {[...titles].map(([id, title]) => (
                  <option value={id} key={id}>
                    {title}
                  </option>
                ))}
              </select>
            )}
          </div>
          {passages
            .filter((p) => !visible || p.note === visible)
            .map((p, i) => (
              <article key={p.note + i} className="border-l-2 border-[var(--pd-edge-strong)] pl-3">
                <button type="button" className="text-xs text-[var(--pd-ochre)] hover:underline" onClick={() => open(p.note)}>
                  {p.kind === "ai" ? t("AI interpretation") : p.kind === "reference" ? t("Cited in") : t("Source")} ·{" "}
                  {p.title} ↗
                </button>
                {p.stale && (
                  <div className="text-xs text-[var(--pd-crimson)]">{t("Source changed. Verify this passage.")}</div>
                )}
                <div className="mt-1 whitespace-pre-wrap break-words leading-relaxed">{p.excerpt}</div>
              </article>
            ))}
        </>
      )}
    </section>
  );
}
