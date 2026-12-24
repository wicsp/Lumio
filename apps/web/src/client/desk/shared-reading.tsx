import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import type { SharedReading } from "@lumio/schema";
import { t } from "../i18n.ts";

export function ReadingSources({ data, open }: { data: SharedReading; open(id: string): void }) {
  const [filter, setFilter] = useState("");
  const { original, passages } = data;
  if (!original && !passages.length) return null;
  const titles = new Map(passages.map(p => [p.note, p.title]));
  const visible = titles.has(filter) ? filter : "";
  return (
    <section className="space-y-5 mt-10 border-t border-[var(--pd-edge)] pt-6 text-[13.5px] text-[var(--pd-ink-2)]">
      {original && (
        <details className="pd-disclosure !border-t-0 !pt-0">
          <summary className="font-semibold text-[var(--pd-ink)]">{t("Original text")}</summary>
          <div className="mt-3 whitespace-pre-wrap break-words leading-relaxed text-[13.5px] text-[var(--pd-ink-2)]">
            {original.body}
          </div>
        </details>
      )}
      {!!passages.length && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap gap-2 items-center justify-between">
            <h3 className="pd-section-label">{t("Related passages")}</h3>
            {titles.size > 1 && (
              <select
                aria-label={t("Filter by source")}
                className="pd-select !w-auto max-w-[65%] !h-7 text-[12px]"
                value={visible}
                onChange={e => setFilter(e.target.value)}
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
          <div className="space-y-3.5">
            {passages
              .filter(p => !visible || p.note === visible)
              .map((p, i) => (
                <article key={p.note + i} className="border-l-2 border-[var(--pd-edge-strong)] pl-3.5 space-y-1">
                  <button
                    type="button"
                    className="pd-link-btn !text-[12px] !text-[var(--pd-ochre)]"
                    onClick={() => open(p.note)}
                  >
                    <span>
                      {p.kind === "ai" ? t("AI interpretation") : p.kind === "reference" ? t("Cited in") : t("Source")} ·{" "}
                      {p.title}
                    </span>
                    <ArrowUpRight size={12} strokeWidth={1.6} />
                  </button>
                  {p.stale && (
                    <div className="text-[12px] text-[var(--pd-crimson)]">{t("Source changed. Verify this passage.")}</div>
                  )}
                  <div className="whitespace-pre-wrap break-words leading-relaxed text-[13px] text-[var(--pd-ink-2)]">
                    {p.excerpt}
                  </div>
                </article>
              ))}
          </div>
        </div>
      )}
    </section>
  );
}
