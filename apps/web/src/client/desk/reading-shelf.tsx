import { renderMarkdown } from "../utils/markdown.ts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReadingCommand, ReadingReceipt } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { active, readingFeed, type Row } from "./reading-feed.ts";

const labels = {
  queued: "排队中", assigned: "已接收", running: "精读中", done: "已完成",
  cancelled: "已取消", cancelling: "取消中", failed: "未完成", unknown: "待核实",
  unavailable: "原文已变", waiting_for_human: "待核实",
};

export function ReadingShelf({ session, desk, sources, compact, revision, open, follow }: {
  session: Session; desk: string; sources?: string[]; compact?: boolean; revision?: boolean; follow?(job: string): void; open(id: string): void;
}) {
  const feed = readingFeed(session.client);
  const items = useSyncExternalStore(feed.subscribe, feed.snapshot);
  const { refresh } = feed;
  const [expanded, expand] = useState(false);
  const [selected, select] = useState<ReadingReceipt>();
  const [error, setError] = useState("");
  const previous = useRef(revision);
  useEffect(() => {
    if (!compact) return;
    const reconnect = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("online",reconnect);
    document.addEventListener("visibilitychange",reconnect);
    return () => {
      window.removeEventListener("online",reconnect);
      document.removeEventListener("visibilitychange",reconnect);
    };
  }, [compact, refresh]);
  useEffect(() => {
    if (previous.current && !revision) void refresh();
    previous.current = revision;
  }, [refresh, revision]);
  useEffect(() => { select(undefined); expand(false); }, [desk]);
  const shown = compact ? items : items.filter(r => r.desk === desk || r.sources.some(s => sources?.includes(s)));
  if (!shown.length) return null;
  const count = shown.filter(active).length;
  const unread = shown.filter(item => item.event);
  const command = async (input: ReadingCommand) => {
    try {
      await session.client.readingCommand(input);
      await refresh();
    } catch (e) { setError(errorText(e)); }
  };
  const toggle = async (item: Row) => {
    setError("");
    if (selected?.job === item.job && selected.status === item.status) { select(undefined); return; }
    try {
      const detail = await session.client.reading(item.job);
      select(detail);
      if (item.event && detail.report) await command({job:item.job,ack:item.event});
    } catch (e) { setError(errorText(e)); }
  };
  return <div className={compact ? "relative text-xs self-end" : "my-3 text-xs"}>
    <button type="button" className="bg-[var(--pd-paper)] rounded-full py-1 px-2 shadow-sm" aria-expanded={expanded}
      onClick={() => { expand(!expanded); void refresh(); select(undefined); }}>
      后台精读 · {unread.length && !revision ? <span role="status" className="font-semibold">{unread.length} 项待查看</span> : count ? count + " 项进行中" : labels[shown[0]!.status]} {expanded ? "▾" : "▴"}
    </button>
    {expanded && <section aria-label="后台精读记录" className={(compact ? "pd-reading-history absolute right-0 bottom-full z-30 w-[min(90vw,440px)] shadow-xl " : "") +
      "my-1 max-h-[min(45vh,calc(var(--viewport-height,100dvh)-160px))] overflow-y-auto bg-[var(--pd-paper)] text-[var(--pd-ink)] border border-[var(--pd-edge)] rounded-xl p-3"}>
      <div className="flex justify-between text-[var(--pd-ink-3)]">
        <span>{compact ? "全部书桌 · 最近精读" : "与本桌相关"}</span>
        <button type="button" onClick={() => void refresh()}>刷新</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {shown.map(row => <article key={row.job} className="py-3 border-b border-[var(--pd-edge)] last:border-none">
        <div className="flex items-start gap-2">
          <button type="button" className="flex-1 text-left break-words font-medium" onClick={() => void toggle(row)}>{row.question}</button>
          {row.event && <button type="button" className="underline" onClick={() => void command({job:row.job,ack:row.event!})}>标为已读</button>}
          <span>{labels[row.status]}</span>
        </div>
        {row.waiting && <p className="mt-1 text-[var(--pd-ink-3)]">{{
          offline:"设备离线，等待原设备重新连接",capacity:"等待可用名额，主对话优先",dependency:"等待各篇精读交付"
        }[row.waiting]}</p>}
        {active(row) && row.status !== "cancelling" && row.subscribed !== undefined &&
          <button type="button" aria-pressed={row.subscribed} className="mt-1 underline"
            onClick={() => void command({job:row.job,subscribed:!row.subscribed})}>
            {row.subscribed ? "取消完成提醒" : "完成时提醒我"}
          </button>}
        <div className="flex justify-between items-center mt-1 text-[var(--pd-ink-3)]">
          <span>{row.runtime} · {row.model} · {new Date(row.created).toLocaleString([], {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</span>
          {follow && <button type="button" onClick={() => { follow(row.job); expand(false); }}>补充问题</button>}
          {active(row) && row.status !== "cancelling" && <button type="button" onClick={() => {
            void session.client.cancelReading(row.job).then(refresh).catch(e => setError(errorText(e)));
          }}>取消精读</button>}
          {row.status === "done" && <button type="button" onClick={() => void toggle(row)}>{selected?.job===row.job && selected.report ? "收起" : "查看报告"}</button>}
        </div>
        {row.workers?.map((w,i) => <p className="mt-1" key={w.job}>
          [{i+1}] {w.runtime} · {w.method} · {w.model} · {labels[w.status]}
        </p>)}
        {row.workers && <p>汇总 · {row.status === "queued" ? "等待精读交付" : labels[row.status]}</p>}
        {row.error && <p>{row.error}</p>}
        {selected?.job === row.job && <div className="mt-2 leading-relaxed break-words">
          <div className="text-[10px] opacity-60">{row.job}</div>
          {row.follows && <div className="text-[10px] opacity-60">补充自 {row.follows}</div>}
          {selected.report && selected.workers?.length === 2 && <h4 className="mt-3 font-semibold">跨篇分析</h4>}
          {selected.error || (selected.report && <div className="pd-markdown" dangerouslySetInnerHTML={{__html:renderMarkdown(selected.report.answer)}} />)}
          {selected.workers?.length === 2 && selected.workers.map((w,i) => w.report && <details className="mt-3" key={w.job} open>
            <summary className="font-semibold cursor-pointer">精读 [{i+1}] · {w.runtime}</summary><div className="pd-markdown" dangerouslySetInnerHTML={{__html:renderMarkdown(w.report.answer)}} />
          </details>)}
          {selected.report?.evidence.map((e,i) => <blockquote key={i} className="mt-2 pl-2 border-l-2 border-[var(--pd-edge)]">
            <button type="button" className="underline" onClick={() => open(e.source)}>原文 [{row.sources.indexOf(e.source)+1}] ↗</button> {e.quote}
          </blockquote>)}
        </div>}
      </article>)}
    </section>}
  </div>;
}
