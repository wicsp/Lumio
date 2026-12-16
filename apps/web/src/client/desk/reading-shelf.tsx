import { useEffect, useState } from "react";
import type { ReadingReceipt } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";

const labels = {
  queued: "排队中", assigned: "已接收", running: "精读中", done: "已完成",
  cancelled: "已取消", cancelling: "取消中", failed: "未完成", unknown: "待核实",
  unavailable: "原文已变", waiting_for_human: "待核实",
};
const active = (r: ReadingReceipt) => ["queued","assigned","running","cancelling"].includes(r.status);

export function ReadingShelf({ session, desk, sources, compact, revision, open, follow }: {
  session: Session; desk: string; sources?: string[]; compact?: boolean; revision?: boolean; follow?(job: string): void; open(id: string): void;
}) {
  const [items, setItems] = useState<ReadingReceipt[]>([]);
  const [expanded, expand] = useState(false);
  const [selected, select] = useState<ReadingReceipt>();
  const [error, setError] = useState("");
  const [version, refresh] = useState(0);
  useEffect(() => {
    if (!session.client.readings) return;
    let closed = false, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = 45000;
      try {
        const results = await session.client.readings();
        if (closed) return;
        setItems(results);
        if (results.some(active)) delay = 4000;
      } catch { delay = 15000; }
      if (!closed && compact) timer = setTimeout(poll, delay);
    };
    void poll();
    return () => { closed = true; clearTimeout(timer); };
  }, [session, version, revision, compact, desk]);
  useEffect(() => { select(undefined); expand(false); }, [desk]);
  const shown = compact ? items : items.filter(r => r.desk === desk || r.sources.some(s => sources?.includes(s)));
  if (!shown.length) return null;
  const count = shown.filter(active).length;
  const toggle = async (item: ReadingReceipt) => {
    setError("");
    if (selected?.job === item.job) { select(undefined); return; }
    try { select(await session.client.reading(item.job)); } catch (e) { setError(errorText(e)); }
  };
  return <div className={compact ? "relative text-xs self-end" : "my-3 text-xs"}>
    <button type="button" className="bg-[var(--pd-paper)] rounded-full py-1 px-2 shadow-sm" aria-expanded={expanded}
      onClick={() => { expand(!expanded); refresh(n => n + 1); select(undefined); }}>
      后台精读 · {count ? count + " 项进行中" : labels[shown[0]!.status]} {expanded ? "▾" : "▴"}
    </button>
    {expanded && <section aria-label="后台精读记录" className={(compact ? "absolute right-0 bottom-full z-30 w-[min(90vw,440px)] shadow-xl " : "") +
      "my-1 max-h-[55vh] overflow-y-auto bg-[var(--pd-paper)] text-[var(--pd-ink)] border border-[var(--pd-edge)] rounded-xl p-3"}>
      <div className="flex justify-between text-[var(--pd-ink-3)]">
        <span>{compact ? "全部书桌 · 最近精读" : "与本桌相关"}</span>
        <button type="button" onClick={() => refresh(n => n + 1)}>刷新</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {shown.map(row => <article key={row.job} className="py-3 border-b border-[var(--pd-edge)] last:border-none">
        <div className="flex items-start gap-2">
          <button type="button" className="flex-1 text-left break-words font-medium" onClick={() => void toggle(row)}>{row.question}</button>
          <span>{labels[row.status]}</span>
        </div>
        <div className="flex justify-between items-center mt-1 text-[var(--pd-ink-3)]">
          <span>{row.runtime} · {row.model} · {new Date(row.created).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}</span>
          {follow && <button type="button" onClick={() => { follow(row.job); expand(false); }}>补充问题</button>}
          {active(row) && row.status !== "cancelling" && <button type="button" onClick={() => {
            void session.client.cancelReading(row.job).then(() => refresh(n=>n+1)).catch(e => setError(errorText(e)));
          }}>取消精读</button>}
          {row.status === "done" && <button type="button" onClick={() => void toggle(row)}>{selected?.job===row.job ? "收起" : "查看报告"}</button>}
        </div>
        {row.error && <p>{row.error}</p>}
        {selected?.job === row.job && <div className="mt-2 leading-relaxed whitespace-pre-wrap break-words">
          <div className="text-[10px] opacity-60">{row.job}</div>
          {row.follows && <div className="text-[10px] opacity-60">补充自 {row.follows}</div>}
          {selected.error || selected.report?.answer}
          {selected.report?.evidence.map((e,i) => <blockquote key={i} className="mt-2 pl-2 border-l-2 border-[var(--pd-edge)]">
            <button type="button" className="underline" onClick={() => open(e.source)}>原文 [{row.sources.indexOf(e.source)+1}] ↗</button> {e.quote}
          </blockquote>)}
        </div>}
      </article>)}
    </section>}
  </div>;
}
