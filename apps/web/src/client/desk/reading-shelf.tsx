import { renderMarkdown } from "../utils/markdown.ts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BookOpen, ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import type { ReadingCommand, ReadingReceipt } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { active, readingFeed, type Row } from "./reading-feed.ts";

const labels = {
  queued: "排队中",
  assigned: "已接收",
  running: "精读中",
  done: "已完成",
  cancelled: "已取消",
  cancelling: "取消中",
  failed: "未完成",
  unknown: "待核实",
  unavailable: "原文已变",
  waiting_for_human: "待核实",
};

export function ReadingShelf({
  session,
  desk,
  sources,
  compact,
  revision,
  open,
  follow,
}: {
  session: Session;
  desk: string;
  sources?: string[];
  compact?: boolean;
  revision?: boolean;
  follow?(job: string): void;
  open(id: string): void;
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
    const reconnect = () => {
      if (!document.hidden) void refresh();
    };
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", reconnect);
    return () => {
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
    };
  }, [compact, refresh]);

  useEffect(() => {
    if (previous.current && !revision) void refresh();
    previous.current = revision;
  }, [refresh, revision]);

  useEffect(() => {
    select(undefined);
    expand(false);
  }, [desk]);

  const shown = compact ? items : items.filter(r => r.desk === desk || r.sources.some(s => sources?.includes(s)));
  if (!shown.length) return null;
  const count = shown.filter(active).length;
  const unread = shown.filter(item => item.event);

  const command = async (input: ReadingCommand) => {
    try {
      await session.client.readingCommand(input);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const toggle = async (item: Row) => {
    setError("");
    if (selected?.job === item.job && selected.status === item.status) {
      select(undefined);
      return;
    }
    try {
      const detail = await session.client.reading(item.job);
      select(detail);
      if (item.event && detail.report) await command({ job: item.job, ack: item.event });
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <div className={compact ? "relative text-[12px] self-end max-w-full" : "text-[12px]"}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          expand(!expanded);
          void refresh();
          select(undefined);
        }}
        className="inline-flex items-center gap-2 rounded-full border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)]/95 backdrop-blur-md px-3 py-1.5 text-[12px] font-medium text-[var(--pd-ink-2)] hover:text-[var(--pd-ink)] shadow-[var(--pd-shadow-subtle)] transition-colors"
      >
        <BookOpen size={13} strokeWidth={1.6} className="text-[var(--pd-accent)] shrink-0" />
        <span>
          后台精读 ·{" "}
          {unread.length && !revision ? (
            <span role="status" className="font-semibold text-[var(--pd-accent)]">
              {unread.length} 项待查看
            </span>
          ) : count ? (
            <span className="text-[var(--pd-sage)]">{count} 项进行中</span>
          ) : (
            labels[shown[0]!.status]
          )}
        </span>
        {expanded ? <ChevronDown size={13} strokeWidth={1.6} /> : <ChevronUp size={13} strokeWidth={1.6} />}
      </button>

      {expanded && (
        <section
          aria-label="后台精读记录"
          className={
            (compact
              ? "pd-reading-history absolute right-0 bottom-full z-30 w-[min(90vw,460px)] shadow-[var(--pd-shadow-float)] mb-2 "
              : "mt-2 ") +
            "max-h-[min(45vh,calc(var(--viewport-height,100dvh)-160px))] overflow-y-auto bg-[var(--pd-paper)] text-[var(--pd-ink)] border border-[var(--pd-edge-strong)] rounded-2xl p-3.5"
          }
        >
          <div className="flex items-center justify-between pb-2.5 border-b border-[var(--pd-edge)] text-[11.5px] text-[var(--pd-ink-3)]">
            <span className="font-medium">{compact ? "全部书桌 · 最近精读" : "与本桌相关"}</span>
            <button
              type="button"
              className="pd-link-btn !text-[11.5px] !text-[var(--pd-ink-3)] hover:!text-[var(--pd-ink)]"
              onClick={() => void refresh()}
            >
              <RefreshCw size={11.5} strokeWidth={1.6} />
              <span>刷新</span>
            </button>
          </div>
          {error && <p role="alert" className="pd-alert mt-2">{error}</p>}
          <div className="divide-y divide-[var(--pd-edge)]">
            {shown.map(row => (
              <article key={row.job} className="py-3 space-y-1.5">
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    className="flex-1 text-left break-words text-[13px] font-medium text-[var(--pd-ink)] hover:text-[var(--pd-accent)] transition-colors"
                    onClick={() => void toggle(row)}
                  >
                    {row.question}
                  </button>
                  {row.event && (
                    <button
                      type="button"
                      className="pd-link-btn shrink-0"
                      onClick={() => void command({ job: row.job, ack: row.event! })}
                    >
                      标为已读
                    </button>
                  )}
                  <span className={`pd-tag shrink-0 ${active(row) ? "is-sage" : row.status === "failed" ? "is-crimson" : ""}`}>
                    {labels[row.status]}
                  </span>
                </div>

                {row.waiting && (
                  <p className="text-[11.5px] text-[var(--pd-ink-3)]">
                    {{
                      offline: "设备离线，等待原设备重新连接",
                      capacity: "等待可用名额，主对话优先",
                      dependency: "等待各篇精读交付",
                    }[row.waiting]}
                  </p>
                )}

                {active(row) && row.status !== "cancelling" && row.subscribed !== undefined && (
                  <div>
                    <button
                      type="button"
                      aria-pressed={row.subscribed}
                      className="pd-link-btn"
                      onClick={() => void command({ job: row.job, subscribed: !row.subscribed })}
                    >
                      {row.subscribed ? "取消完成提醒" : "完成时提醒我"}
                    </button>
                  </div>
                )}

                <div className="flex flex-wrap justify-between items-center gap-2 text-[11.5px] text-[var(--pd-ink-3)]">
                  <span className="pd-mono">
                    {row.runtime} · {row.model} ·{" "}
                    {new Date(row.created).toLocaleString([], {
                      month: "numeric",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                  <div className="flex items-center gap-2.5">
                    {follow && (
                      <button
                        type="button"
                        className="pd-link-btn"
                        onClick={() => {
                          follow(row.job);
                          expand(false);
                        }}
                      >
                        补充问题
                      </button>
                    )}
                    {active(row) && row.status !== "cancelling" && (
                      <button
                        type="button"
                        className="pd-link-btn !text-[var(--pd-crimson)]"
                        onClick={() => {
                          void session.client.cancelReading(row.job).then(refresh).catch(e => setError(errorText(e)));
                        }}
                      >
                        取消精读
                      </button>
                    )}
                    {row.status === "done" && (
                      <button type="button" className="pd-link-btn" onClick={() => void toggle(row)}>
                        {selected?.job === row.job && selected.report ? "收起" : "查看报告"}
                      </button>
                    )}
                  </div>
                </div>

                {row.workers?.map((w, i) => (
                  <p className="pd-mono text-[11px] text-[var(--pd-ink-3)]" key={w.job}>
                    [{i + 1}] {w.runtime} · {w.method} · {w.model} · {labels[w.status]}
                  </p>
                ))}
                {row.workers && (
                  <p className="text-[11.5px] text-[var(--pd-ink-3)]">
                    汇总 · {row.status === "queued" ? "等待精读交付" : labels[row.status]}
                  </p>
                )}
                {row.error && <p className="pd-alert">{row.error}</p>}

                {selected?.job === row.job && (
                  <div className="mt-2.5 pt-2.5 border-t border-[var(--pd-edge)] space-y-2.5 leading-relaxed break-words">
                    <div className="pd-mono text-[10.5px] text-[var(--pd-ink-4)]">
                      {row.job}
                      {row.follows && ` · 补充自 ${row.follows}`}
                    </div>
                    {selected.report && selected.workers?.length === 2 && (
                      <h4 className="font-semibold text-[13px] text-[var(--pd-ink)]">跨篇分析</h4>
                    )}
                    {selected.error || (
                      selected.report && (
                        <div className="pd-markdown text-[13.5px]" dangerouslySetInnerHTML={{ __html: renderMarkdown(selected.report.answer) }} />
                      )
                    )}
                    {selected.workers?.length === 2 &&
                      selected.workers.map(
                        (w, i) =>
                          w.report && (
                            <details className="pd-disclosure" key={w.job} open>
                              <summary>
                                精读 [{i + 1}] · {w.runtime}
                              </summary>
                              <div
                                className="pd-markdown text-[13px] pt-2"
                                dangerouslySetInnerHTML={{ __html: renderMarkdown(w.report.answer) }}
                              />
                            </details>
                          ),
                      )}
                    {selected.report?.evidence.map((e, i) => (
                      <blockquote key={i} className="pd-callout text-[12px]">
                        <button type="button" className="pd-link-btn mr-1.5" onClick={() => open(e.source)}>
                          原文 [{row.sources.indexOf(e.source) + 1}] ↗
                        </button>
                        {e.quote}
                      </blockquote>
                    ))}
                  </div>
                )}
              </article>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
