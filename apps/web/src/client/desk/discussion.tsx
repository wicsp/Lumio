import { ago } from "../format.ts";
import { jobExecutor, type TaskIndex, useJobHeading } from "./job-heading.ts";
import { openLens } from "../lens.ts";
import { replyFailure } from "./reply-failure.ts";
import { CurrentDesk } from "./current-desk.tsx";
import { ResearchLine, studying } from "./research.tsx";
import { memo, useState, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import { X, ArrowDown, CornerDownLeft, ChevronRight, Clock3 } from "lucide-react";
import type { DiscussionItem, DiscussionPage, Job, MainInputReceipt, ResourceRef } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { t, lang } from "../i18n.ts";
import { noteLinkTarget, renderMarkdown } from "../utils/markdown.ts";
import type { DeskDecision, DeskModel, PaperRef } from "./state.ts";
import { pendingInputs } from "../main-outbox.ts";
import { useResource } from "./resources.ts";
import {
  quickPreview,
  workLabel,
  timeline,
  type Utterance,
  belongs,
  combinePages,
  type DiscussionMemory,
  type DiscussionView,
  type ReplyChoice,
  type LiveAnswer,
} from "./discussion-model.ts";

interface Props {
  openSettings(): void;
  session: Session;
  conversation?: string;
  live?: LiveAnswer;
  version: number;
  desk: DeskModel;
  desks: DeskModel[];
  reference?: PaperRef;
  jobs: Job[];
  taskById: TaskIndex;
  research: import("@lumio/schema").ResearchStatus[];
  decisions: DeskDecision[];
  view: DiscussionView;
  setView(v: DiscussionView): void;
  unread: ReadonlySet<string>;
  openAt?: string;
  read(id: string): void;
  readJob?(id: string): void;
  width: number;
  maxWidth?: number;
  resize(n: number): void;
  docked: boolean;
  close(): void;
  reply(choice: ReplyChoice): void;
  openDocument(id: string): void;
  openRef(paper: PaperRef, source: string): void;
  openDecision(d: DeskDecision): void;
  openJob(id: string, title?: string): void;
  followJob(id: string): void;
}

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="pd-markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />;
});

function Heading({ primary, right, name }: { primary?: ResourceRef; right?: ResourceRef; name?: string }) {
  const source = [name, primary?.label, right?.label].filter(Boolean).join(" · ");
  return source ? (
    <span title={source} className="pd-disc-source">
      {source}
    </span>
  ) : null;
}

function deliveryLabel(state: NonNullable<MainInputReceipt["delivery"]>) {
  return lang() === "zh"
    ? {
        pending: "待投递",
        sent: "等待确认",
        delivered: "已送达",
        next: "下一轮处理",
        unknown: "送达待核实",
        blocked: "等待研究完成",
        cancelled: "已取消",
      }[state]
    : state;
}

function Receipts({ row, unified }: { row?: DiscussionItem; unified?: boolean }) {
  const zh = lang() === "zh";
  const deliveries = row?.deliveries?.map(d => (
    <div key={JSON.stringify([d.seq, d.route])} className="pd-disc-question mt-2">
      <small className="block text-[11px] text-[var(--pd-ink-3)] mb-1">
        {d.route.kind === "fast"
          ? t("Steer fast reply")
          : d.route.kind === "research"
            ? t("Steer research")
            : t("Wait for result")}{" "}
        · {deliveryLabel(d.state)}
      </small>
      <p>{d.text}</p>
    </div>
  ));
  return (
    <>
      {!!deliveries?.length &&
        (unified ? (
          <details>
            <summary>
              {zh ? "补充记录" : "Follow-ups"} · {deliveries.length}
            </summary>
            {deliveries}
          </details>
        ) : (
          deliveries
        ))}
      {!!row?.actions?.length && (
        <details>
          <summary>
            {zh ? "工具记录" : "Actions"} · {row.actions.length}
            {row.actions.some(a => ["unknown", "conflict", "failed"].includes(a.state)) &&
              (zh ? " · 请核对" : " · Review")}
          </summary>
          <div className="mt-1.5 space-y-1 pl-3 border-l border-[var(--pd-edge)] text-[12px] text-[var(--pd-ink-2)]">
            {row.actions.map((a, i) => (
              <p key={i}>
                {zh ? (a.role === "fast" ? "快答" : "研究") : a.role} · <span className="pd-mono">{a.name}</span> ·{" "}
                {zh
                  ? {
                      running: "进行中",
                      done: "已完成",
                      shared: "已阻止重复提交",
                      conflict: "操作冲突",
                      unknown: "结果待核实",
                      failed: "未成功",
                    }[a.state]
                  : a.state}
              </p>
            ))}
          </div>
        </details>
      )}
    </>
  );
}

function steer(p: Props, request_id: string, label: string) {
  return (
    <button
      type="button"
      className="pd-disc-reply"
      data-steer="fast"
      onClick={() => p.reply({ label, target: { role: "user", request_id }, route: { kind: "fast" } })}
    >
      {t("Steer fast reply")}
    </button>
  );
}

function ActiveJob({ job, p }: { job: Job; p: Props }) {
  const heading = useJobHeading(p.session, p.taskById, job);
  const open = () => p.openJob(job.spec.id, heading);
  return (
    <article>
      <button type="button" className="pd-link-btn pd-job-title" onClick={open}>
        <span>{heading ?? t("Loading…")}</span>
        <ChevronRight size={14} strokeWidth={1.6} className="shrink-0" />
      </button>
      <div className="pd-job-info">
        <span className="text-[var(--pd-sage)]">
          {job.status === "running" ? t("Running in background") : t("Queued")}
        </span>
        <span>{jobExecutor(job)}</span>
        <span>{ago(job.spec.created)}</span>
      </div>
      <div className="flex flex-wrap gap-3">
        <button type="button" className="pd-link-btn" onClick={open}>{t("Execution details")}</button>
        <button type="button" className="pd-link-btn" onClick={() => p.followJob(job.spec.id)}>
          {t("Discuss this run")}
        </button>
      </div>
    </article>
  );
}

function Activity({ p, items }: { p: Props; items: MainInputReceipt[] }) {
  const pending = p.research.filter(studying);
  const jobs = p.jobs.filter(
    job => !p.research.some(r => r.job === job.spec.id) && (job.status === "running" || job.status === "queued"),
  );
  return (
    <div className="pd-disc-body pd-activity">
      {pending.map(r => (
        <article key={r.job}>
          <small className="pd-mono">#{r.seq}</small>
          <p className="text-[13.5px] text-[var(--pd-ink)]">{r.preview}</p>
          <ResearchLine reply={p.reply} result={r} session={p.session} />
        </article>
      ))}
      {pending.length + items.length + jobs.length + p.decisions.length === 0 && (
        <p className="pd-disc-empty">{t("No ongoing work")}</p>
      )}
      {items.map(row => (
        <article key={row.request_id}>
          <small>
            {row.delivery
              ? deliveryLabel(row.delivery)
              : row.status === "running"
                ? t("In progress")
                : row.attachments > row.uploaded.length
                  ? t("Waiting for files")
                  : t("Saved, awaiting reply")}
          </small>
          <p className="text-[13.5px] text-[var(--pd-ink)]">{row.input?.message}</p>
          <div className="flex flex-wrap gap-2">
            {row.input && row.status === "running" && steer(p, row.request_id, row.input.message)}
            {row.input && !row.delivery && (
              <button
                type="button"
                className="pd-link-btn"
                onClick={() =>
                  p.reply({ label: row.input!.message, target: { request_id: row.request_id, role: "user" } })
                }
              >
                {t("Follow up next turn")}
              </button>
            )}
          </div>
        </article>
      ))}
      {p.decisions.map((decision, i) => (
        <article key={i}>
          <small className="!text-[var(--pd-crimson)]">{t("Needs your decision")}</small>
          <button
            type="button"
            className="pd-link-btn text-[13.5px] !text-[var(--pd-ink)] hover:!text-[var(--pd-accent)]"
            onClick={() => p.openDecision(decision)}
          >
            <span>
              {decision.type === "proposal"
                ? decision.item.operation.op
                : decision.taskTitle ?? (decision.type === "round" ? decision.item.title : t("Agent run"))}
            </span>
            <ChevronRight size={14} strokeWidth={1.6} />
          </button>
        </article>
      ))}
      {jobs.map(job => <ActiveJob key={job.spec.id} job={job} p={p} />)}
    </div>
  );
}

function Timeline({
  p,
  materials,
  memory,
  originJump,
}: {
  originJump: { current: string | undefined };
  p: Props;
  materials: string[];
  memory: DiscussionMemory;
}) {
  const { session, conversation, version, unread, read } = p;
  const [page, show] = useState<DiscussionPage>(() => ({
    items: memory.items,
    before: memory.before,
    utterances: memory.utterances,
  }));
  const initial = useRef(page);
  const [error, fail] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string>();
  const [saveFailed, setSaveFailed] = useState<string>();
  const pane = useRef<HTMLDivElement>(null);
  const latest = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const [jumpTo, setJump] = useState<string | undefined>(originJump.current);
  const live = p.live && (p.view === "all" || belongs(p.live.input, p.desk.id, materials)) ? p.live : undefined;
  const rows = useMemo(() => timeline(page, live?.input.request_id), [page, live?.input.request_id]);
  const request = live?.input.request_id ?? rows.at(-1)?.key;
  const unified = page.utterances !== undefined;
  const origin = (id?: string) => p.desks.find(d => d.id === id)?.name ?? (id ? t("Earlier desk") : undefined);

  async function load(older = false) {
    if (!conversation) return;
    const n = ++generation.current;
    setLoading(true);
    fail(undefined);
    try {
      const next = await session.client.discussion({
        conversation,
        ...(older && { before: memory.before }),
        ...(p.view === "desk" && { desk: p.desk.id, materials }),
      });
      if (n !== generation.current) return;
      const merged = combinePages(memory, next, older);
      const box = pane.current;
      if (
        !older &&
        box &&
        page.items.length &&
        !memory.reading &&
        merged.items.at(-1)?.turn === page.items.at(-1)?.turn &&
        box.scrollHeight - box.clientHeight - box.scrollTop > 48
      ) {
        remember(box);
        memory.reading = true;
      }
      memory.utterances = merged.utterances;
      memory.items = merged.items;
      memory.before = merged.before;
      show(merged);
    } catch (e) {
      if (n === generation.current && (older || !page.items.length)) fail(e);
    } finally {
      if (n === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => {
      generation.current++;
    };
  }, [conversation, version]);

  function jump() {
    const box = pane.current;
    if (!box || !latest.current) return;
    memory.reading = false;
    memory.anchor = undefined;
    box.scrollTop += latest.current.getBoundingClientRect().top - box.getBoundingClientRect().top - 16;
  }

  function remember(box: HTMLElement) {
    const top = box.getBoundingClientRect().top;
    const anchor = Array.from(box.querySelectorAll<HTMLElement>("[data-request]")).find(
      n => n.getBoundingClientRect().bottom > top,
    );
    memory.anchor = anchor?.dataset.request;
    memory.offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
    memory.top = box.scrollTop;
    const distance = (latest.current?.getBoundingClientRect().top ?? top) - top;
    memory.reading =
      distance > 32 || (distance < -24 && (!live || box.scrollHeight - box.clientHeight - box.scrollTop > 48));
  }

  function locate(id: string) {
    const box = pane.current;
    const source = Array.from(box?.querySelectorAll<HTMLElement>("[data-request]") ?? []).find(
      el => el.dataset.request === id,
    );
    if (!box || !source) return false;
    box.scrollTop += source.getBoundingClientRect().top - box.getBoundingClientRect().top - 16;
    remember(box);
    return true;
  }

  useLayoutEffect(() => {
    const box = pane.current;
    if (!box) return;
    if (jumpTo) {
      if (locate(jumpTo)) {
        originJump.current = undefined;
        setJump(undefined);
        return;
      }
      if (jumpTo.startsWith("/speech/")) {
        if (!loading && page !== initial.current) {
          originJump.current = undefined;
          setJump(undefined);
        }
        return;
      }
      if (!loading && page.before && !error) {
        void load(true);
        return;
      }
      if (!page.before && !loading && page.items.length) {
        originJump.current = undefined;
        setJump(undefined);
      }
      return;
    }
    if (memory.reading) {
      const anchor = Array.from(box.querySelectorAll<HTMLElement>("[data-request]")).find(
        n => n.dataset.request === memory.anchor,
      );
      if (anchor)
        box.scrollTop += anchor.getBoundingClientRect().top - box.getBoundingClientRect().top - (memory.offset ?? 0);
      else box.scrollTop = memory.top;
    } else jump();
  }, [page, request, jumpTo, p.width]);

  const follow = useRef(true);
  useEffect(() => {
    follow.current = true;
  }, [request]);

  useLayoutEffect(() => {
    if (live?.text && follow.current && !memory.reading && pane.current)
      pane.current.scrollTop = pane.current.scrollHeight;
  }, [live?.text]);

  useEffect(() => {
    const box = pane.current;
    if (!box) return;
    const mark = () => {
      if (document.visibilityState !== "visible") return;
      const rect = box.getBoundingClientRect();
      box.querySelectorAll<HTMLElement>("[data-read-job]").forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.top >= rect.top && r.top < rect.bottom) p.readJob?.(el.dataset.readJob!);
      });
      box.querySelectorAll<HTMLElement>("[data-read]").forEach(el => {
        const r = el.getBoundingClientRect();
        const id = el.dataset.read!;
        if (r.top >= rect.top && r.top < rect.bottom && unread.has(id)) read(id);
      });
    };
    mark();
    box.addEventListener("scroll", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      box.removeEventListener("scroll", mark);
      document.removeEventListener("visibilitychange", mark);
    };
  }, [page, unread, read, p.readJob]);

  useLayoutEffect(() => {
    const box = pane.current;
    if (!box || live) return;
    const observer = new ResizeObserver(() => {
      if (memory.reading || jumpTo) return;
      jump();
    });
    for (const el of box.querySelectorAll("article")) observer.observe(el);
    return () => observer.disconnect();
  }, [page, live?.input.request_id, jumpTo]);

  const firstUnread = rows.find(item => unread.has(item.key));

  function showOrigin(id: string) {
    if (locate(id)) return;
    if (p.view === "desk") {
      originJump.current = id;
      p.setView("all");
    } else setJump(id);
  }

  function utterance(entry: Utterance, key: string) {
    const parent = page.items.find(item => item.request_id === entry.request_id);
    return (
      <article key={key} data-request={key} data-read-job={key} data-utterance={entry.id} ref={key === request ? latest : undefined}>
        <div className="pd-disc-meta">
          <span className="font-medium text-[var(--pd-ink-2)]">Lumio</span>
          <time title={new Date(entry.created).toLocaleString()}>
            {new Date(entry.created).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </time>
        </div>
        <button type="button" className="pd-disc-origin" onClick={() => showOrigin(entry.request_id)}>
          ↳ {parent?.question.content.slice(0, 64) ?? t("Earlier question")}
        </button>
        <div className="pd-disc-answer">
          <Markdown text={entry.content} />
        </div>
        {entry.typst === "pending" ? (
          <div className="mt-3 space-y-2">
            <button
              type="button"
              className="pd-btn pd-btn-primary pd-btn-sm"
              disabled={!!saving}
              onClick={async () => {
                setSaving(entry.job);
                setSaveFailed(undefined);
                try {
                  await session.client.publishTypst(entry.job);
                  await load();
                } catch {
                  setSaveFailed(entry.job);
                } finally {
                  setSaving(undefined);
                }
              }}
            >
              {saving === entry.job ? t("Saving…") : t("Save PDF and source")}
            </button>
            {saveFailed === entry.job && (
              <p role="alert" className="pd-alert">
                {t("Delivery not saved. Check device availability, manifest and file versions before retrying.")}
              </p>
            )}
          </div>
        ) : (
          entry.typst && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="pd-btn pd-btn-primary pd-btn-sm"
                onClick={() => {
                  if (entry.typst && entry.typst !== "pending") p.openDocument(entry.typst.note);
                }}
              >
                {t("Open document")}
              </button>
              <button type="button" className="pd-btn pd-btn-sm" data-library-file={entry.typst.zip}>
                {t("Download source")}
              </button>
            </div>
          )
        )}
        <button
          type="button"
          className="pd-disc-reply"
          onClick={() =>
            p.reply({
              label: parent?.question.content ?? t("Earlier question"),
              target: { request_id: entry.request_id, role: "user" },
            })
          }
        >
          <CornerDownLeft size={13} strokeWidth={1.6} />
          <span>{t("Continue from here")}</span>
        </button>
      </article>
    );
  }

  function exchange(row: DiscussionItem) {
    const { request_id, question, answer, reply_to } = row;
    const shorter =
      !unified &&
      answer &&
      row.research?.mode === "answer" &&
      (row.research.state === "done" || studying(row.research)) &&
      quickPreview(answer.content);
    const runs = (
      <>
        {row.status === "running" && steer(p, request_id, question.content)}
        {row.research && <ResearchLine reply={p.reply} key={row.research.job} result={row.research} session={session} />}
        {row.work?.map(report => (
          <section
            key={report.job}
            data-read-job={!unified && report.finished ? report.job : undefined}
            className="pd-callout mt-3 space-y-1.5"
            aria-live={unified ? undefined : "polite"}
          >
            <small className="block text-[11.5px] font-semibold text-[var(--pd-ink-2)]">
              {workLabel(report, lang() === "zh")} · {report.title}
            </small>
            {report.summary && <Markdown text={report.summary} />}
            <button type="button" className="pd-link-btn" onClick={() => p.openJob(report.job, report.title)}>
              {lang() === "zh" ? "查看执行记录" : "View run"}
            </button>
          </section>
        ))}
      </>
    );
    const issue = replyFailure(row.error, row.status === "unknown");
    const parent = reply_to && page.items.find(m => m.request_id === reply_to.request_id);
    return (
      <article key={request_id} data-request={request_id} ref={request_id === request ? latest : undefined}>
        <div className="pd-disc-meta">
          <Heading primary={row.primary} right={row.right} name={origin(row.desk ?? row.linked_desk)} />
          <time title={new Date(row.sent ?? question.created).toLocaleString()}>
            {new Date(row.sent ?? question.created).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </time>
        </div>
        {reply_to && (
          <button type="button" className="pd-disc-origin" onClick={() => showOrigin(reply_to.request_id)}>
            ↳ {parent?.question.content.slice(0, 64) ?? t("Earlier question")}
          </button>
        )}
        <div className="pd-disc-question">
          <Markdown text={question.content} />
        </div>
        <MessageNotes session={session} message={question.id} onPullRef={p.openRef} />
        <div className="pd-disc-answer" data-read={request_id}>
          {answer &&
            (shorter && shorter !== answer.content ? (
              <details className="pd-fast-reply">
                <summary>
                  <span>{shorter}</span> {t("Full reply")}
                </summary>
                <Markdown text={answer.content} />
              </details>
            ) : (
              <Markdown text={answer.content} />
            ))}
          {row.status === "done" && answer?.content.trim() && (
            <button type="button" className="lens-open" onClick={() => openLens(session.client, answer.content)}>
              {t("Send to glasses")}
            </button>
          )}
          {row.presentation && (
            <small className="pd-disc-receipt">
              {row.presentation === "stale"
                ? t("Page changed. The requested view was not opened.")
                : t("View deferred while you were working.")}
            </small>
          )}
          {row.status !== "done" && (
            <small className="inline-block mt-2 text-[12px] text-[var(--pd-ink-3)]">
              {row.status === "running"
                ? t("Still working")
                : row.status === "cancelled"
                  ? t("Stopped")
                  : issue.text}
              {issue.review && <button type="button" className="pd-link-btn ml-2" onClick={p.openSettings}>
                {lang() === "zh" ? "主助手设置" : "Assistant settings"}
              </button>}
            </small>
          )}
        </div>
        <Receipts row={row} unified={unified} />
        {unified ? (
          (row.status === "running" || (row.research && row.research.state !== "silent") || !!row.work?.length) && (
            <details className="pd-run-details">
              <summary>{t("Execution details")}</summary>
              {runs}
            </details>
          )
        ) : (
          runs
        )}
        <button
          type="button"
          className="pd-disc-reply"
          onClick={() =>
            p.reply({ label: question.content, target: { request_id, role: answer ? "assistant" : "user" } })
          }
        >
          <CornerDownLeft size={13} strokeWidth={1.6} />
          <span>{t("Continue from here")}</span>
        </button>
      </article>
    );
  }

  return (
    <>
      <div
        className="pd-disc-body"
        ref={pane}
        onScroll={e => {
          const box = e.currentTarget;
          follow.current = box.scrollHeight - box.clientHeight - box.scrollTop < 48;
          remember(box);
        }}
        onClick={e => {
          const link = (e.target as Element).closest<HTMLElement>("[data-note],[data-resource]");
          const note = link && noteLinkTarget(link.dataset);
          if (note) {
            e.preventDefault();
            p.openRef({ kind: "note", id: note }, t("Discussion"));
          }
        }}
      >
        {page.before && (
          <button
            type="button"
            className="pd-earlier"
            disabled={loading}
            onClick={() => {
              if (pane.current) {
                remember(pane.current);
                memory.reading = true;
              }
              void load(true);
            }}
          >
            {t("Earlier messages")}
          </button>
        )}
        {error != null && (
          <div className="my-3">
            <button type="button" className="pd-btn pd-btn-sm" onClick={() => void load()}>
              {lang() === "zh" ? "讨论暂未更新" : "Discussion unavailable"} · {t("Retry")}
            </button>
          </div>
        )}
        {!rows.length && !live && !error && (
          <p className="pd-disc-empty">{loading ? t("Loading…") : t("No messages in this view")}</p>
        )}
        {rows.map(item => ("row" in item ? exchange(item.row) : utterance(item.entry, item.key)))}
        {live && (
          <article data-request={live.input.request_id} ref={latest}>
            <div className="pd-disc-meta">
              <Heading primary={live.input.focus?.primary} name={origin(live.input.focus?.scene?.desk)} />
            </div>
            <div className="pd-disc-question">{live.input.message}</div>
            {!unified && steer(p, live.input.request_id, live.input.message)}
            <Receipts unified={unified} row={page.items.find(r => r.request_id === live.input.request_id)} />
            <div className="pd-disc-answer">
              {live.text ? <Markdown text={live.text} /> : <span className="text-[13px] text-[var(--pd-ink-3)]">{t("Still working")}</span>}
            </div>
          </article>
        )}
      </div>
      <div className="pd-disc-footer">
        {firstUnread && (
          <button type="button" onClick={() => locate(firstUnread.key)}>
            {t("New reply")}
          </button>
        )}
        <button type="button" onClick={jump}>
          <ArrowDown size={13} strokeWidth={1.6} />
          <span>
            {!live && rows.at(-1)?.key.startsWith("/speech/")
              ? lang() === "zh"
                ? "最新回复"
                : "Latest reply"
              : t("Latest question")}
          </span>
        </button>
      </div>
    </>
  );
}

// Each authenticated workspace owns its own positions. Closing the rail doesn't close the conversation.
const bookmarks = new WeakMap<Session, Map<string, DiscussionMemory>>();

export function Discussion(p: Props) {
  const { session, view, desk, conversation, version } = p;
  const scoped = view === "desk";
  const originJump = useRef<string | undefined>(p.openAt);
  const [tick, poll] = useState(0);

  useEffect(() => {
    if (view !== "active") return;
    const timer = window.setInterval(() => {
      if (!document.hidden) poll(n => n + 1);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [view]);

  const materials = [...new Set([...desk.primaryDocs.map(d => d.id), ...(p.reference ? [p.reference.id] : [])])];
  const key = JSON.stringify([conversation, scoped ? desk.id : "all", scoped ? materials : []]);
  const memory = useMemo(() => {
    let map = bookmarks.get(session);
    if (!map) {
      map = new Map();
      bookmarks.set(session, map);
    }
    if (!map.has(key)) {
      if (map.size >= 12) map.delete(map.keys().next().value!);
      map.set(key, { items: [], top: 0, reading: false });
    }
    return map.get(key)!;
  }, [session, key]);

  const waiting = useResource(
    conversation ? "pd:pending:" + conversation : undefined,
    version + tick,
    () => pendingInputs(session.client, conversation!),
    view === "active" && !!conversation,
  );
  const activeJobs = p.jobs.filter(j => j.status === "running" || j.status === "queued").length + p.decisions.length;

  return (
    <aside className="pd-discussion" aria-label={t("Discussion")}>
      {p.docked && (
        <div
          className="pd-disc-handle"
          role="separator"
          tabIndex={0}
          aria-label={t("Resize discussion")}
          aria-orientation="vertical"
          aria-valuenow={p.width}
          aria-valuemin={336}
          aria-valuemax={p.maxWidth ?? 660}
          onPointerDown={e => {
            e.currentTarget.setPointerCapture(e.pointerId);
            e.preventDefault();
          }}
          onPointerMove={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              const viewportW = document.documentElement.clientWidth || window.innerWidth;
              p.resize(viewportW - e.clientX);
            }
          }}
          onKeyDown={e => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              p.resize(p.width + (e.key === "ArrowLeft" ? 24 : -24));
            }
          }}
        />
      )}
      <header>
        <div className="pd-disc-title">
          <div className="flex items-center gap-2 min-w-0">
            <img src="/assets/icon.svg" alt="" aria-hidden="true" className="h-[18px] w-[18px] rounded-[4px] shrink-0" />
            <strong className="shrink-0 font-semibold text-[var(--pd-ink)]">Lumio</strong>
          </div>
          {!p.docked && <CurrentDesk desk={desk} />}
          <button
            type="button"
            className="pd-icon-btn shrink-0"
            aria-label={t("Collapse discussion")}
            title={t("Collapse discussion")}
            onClick={p.close}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>
        <div className="pd-disc-tabs">
          {(["all", "desk", "active"] as const).map(tab => (
            <button key={tab} type="button" onClick={() => p.setView(tab)} aria-pressed={view === tab}>
              <span>{tab === "all" ? t("All discussions") : tab === "desk" ? t("Current desk") : t("In progress")}</span>
              {tab === "all" && p.unread.size > 0 && <b>{p.unread.size}</b>}
              {tab === "active" && activeJobs + Number(!!p.live) + Number(p.research.some(studying)) > 0 && (
                <Clock3 size={13} strokeWidth={1.6} className="text-[var(--pd-accent)]" />
              )}
            </button>
          ))}
        </div>
        {scoped && p.docked && <div className="pd-disc-scope">{desk.name}</div>}
      </header>
      {view === "active" ? (
        <>
          {waiting.error != null && <p className="pd-alert mx-4 mt-3">{errorText(waiting.error)}</p>}
          <Activity p={p} items={waiting.data ?? []} />
        </>
      ) : (
        <Timeline originJump={originJump} key={key} p={p} memory={memory} materials={materials} />
      )}
    </aside>
  );
}

function MessageNotes({
  session,
  message,
  onPullRef,
}: {
  session: Session;
  message: string;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
}) {
  const [open, setOpen] = useState(false);
  const links = useResource(open ? "notes:" + message : undefined, 0, () => session.client.messageNotes(message), open);
  return (
    <details className="mt-2 text-[12px]" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-[var(--pd-ink-3)]">{t("Notes from this message")}</summary>
      <div className="mt-1.5 pl-3 border-l border-[var(--pd-edge)] space-y-1">
        {links.error !== undefined && <span className="text-[var(--pd-crimson)]">{errorText(links.error)}</span>}
        {links.data?.length === 0 && <span className="text-[var(--pd-ink-3)]">{t("No linked notes yet.")}</span>}
        {links.data?.map(row => (
          <button
            key={row.note}
            type="button"
            className="block py-1 text-left text-[var(--pd-accent)] hover:underline"
            onClick={() => onPullRef({ kind: "note", id: row.note, title: row.title }, t("Notes from this message"))}
          >
            {row.title}
          </button>
        ))}
      </div>
    </details>
  );
}
