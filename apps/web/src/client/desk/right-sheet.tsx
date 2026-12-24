import { useRef, useState } from "react";
import { ArrowRight, X } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { artifactPresentation } from "../artifact-row.ts";
import { answerCommand, newRequestId } from "../commands.ts";
import { ago } from "../format.ts";
import { t } from "../i18n.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import type { SnappedSelection, ViewportExcerpt } from "./fuzzy-selection.ts";
import { PaneLayoutButtons, usePaneScroll, type PaneLayoutControls } from "./pane-chrome.tsx";
import { useResource } from "./resources.ts";
import { NoteSheet } from "./note-sheet.tsx";
import { TaskSheet } from "./task-sheet.tsx";
import type { DeskDecision, PaperRef, RightSheetPayload } from "./state.ts";

function ApprovalSheetBody({
  decision,
  session,
  isVisible = true,
  scrollKey,
  scrollMemory,
  paneControls,
  onClose,
  onRefresh,
  onSpeak,
}: {
  decision: DeskDecision;
  session: Session;
  isVisible?: boolean;
  scrollKey?: string;
  scrollMemory?: Map<string, number>;
  paneControls?: PaneLayoutControls;
  onClose(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const [flipped, setFlipped] = useState(false);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLElement | null>(null);
  const { titleScrolledOut, handleScroll } = usePaneScroll(
    scrollRef,
    titleRef,
    scrollKey ?? "ref:approval",
    isVisible,
    scrollMemory,
  );

  async function acceptProposal() {
    if (decision.type !== "proposal" || busy) return;
    setBusy(true);
    setError("");
    try {
      await session.client.acceptProposal(decision.item.id);
      onRefresh();
      onClose();
      onSpeak("已批准该提议。");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function rejectProposal() {
    if (decision.type !== "proposal" || busy) return;
    setBusy(true);
    setError("");
    try {
      await session.client.rejectProposal(decision.item.id);
      onRefresh();
      onClose();
      onSpeak("已拒绝该提议。");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function answerRound() {
    if (decision.type !== "round" || !reply.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const detail = await session.client.workTask(decision.item.task);
      await session.client.workCommand(answerCommand(detail.task, detail.task.next_target?.target, reply.trim()));
      onRefresh();
      onClose();
      onSpeak("已回复并继续执行。");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  const title =
    decision.type === "proposal"
      ? decision.item.operation.op
      : decision.type === "round"
        ? decision.taskTitle ?? decision.item.title
        : decision.taskTitle ?? t("Agent run");

  const summary =
    decision.type === "proposal"
      ? decision.item.reason ?? "等待你确认此高权限或外部操作。"
      : decision.type === "round"
        ? decision.item.question ?? decision.item.summary ?? "Agent 等待你的答复或验收。"
        : decision.item.kind === "question"
          ? "Agent 运行中提出了问题，等待你的答复。"
          : "Agent 正在等待你的授权以继续执行。";

  return (
    <div ref={scrollRef} onScroll={handleScroll} className="pd-pane-content">
      <div className={`pd-sheet-bar pd-paper-actions ${titleScrolledOut && !flipped ? "is-scrolled" : ""}`}>
        <div className="pd-sheet-meta">
          {titleScrolledOut && !flipped ? (
            <span className="pd-sheet-sticky-title" title={title}>{title}</span>
          ) : (
            <span className="pd-tag is-crimson">待你决定</span>
          )}
        </div>
        <div className="pd-sheet-actions">
          <button
            type="button"
            onClick={() => setFlipped(v => !v)}
            className={`pd-sheet-action ${flipped ? "is-active" : ""}`}
          >
            {flipped ? "正面" : "技术详情"}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("Close")}
            className="pd-sheet-action"
          >
            <X size={14} strokeWidth={1.6} />
          </button>
          <PaneLayoutButtons controls={paneControls} />
        </div>
      </div>

      {!flipped ? (
        <div className="pd-front space-y-5">
          <h1 ref={el => { titleRef.current = el; }} className="pd-sheet-title">{title}</h1>

          <div
            className="pd-markdown text-[14.5px]"
            dangerouslySetInnerHTML={{ __html: renderMarkdown(summary) }}
          />

          {error && <p role="alert" className="pd-alert">{error}</p>}

          <textarea
            rows={3}
            value={reply}
            onChange={e => setReply(e.target.value)}
            placeholder={decision.type === "round" ? "输入你的回答或验收意见…" : "可选：补充理由或意见…"}
            className="pd-textarea"
          />

          <div className="flex flex-wrap items-center gap-2">
            {decision.type === "proposal" && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void acceptProposal()}
                  className="pd-btn pd-btn-primary"
                >
                  批准执行
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void rejectProposal()}
                  className="pd-btn pd-btn-danger"
                >
                  拒绝
                </button>
              </>
            )}
            {decision.type === "round" && (
              <button
                type="button"
                disabled={busy || !reply.trim()}
                onClick={() => void answerRound()}
                className="pd-btn pd-btn-primary"
              >
                发送回复并继续
              </button>
            )}
            <button type="button" onClick={onClose} className="pd-btn pd-btn-ghost">
              稍后处理
            </button>
          </div>
        </div>
      ) : (
        <div className="pd-back space-y-4">
          <div className="text-[11.5px] font-medium text-[var(--pd-ink-3)]">纸张背面 · 原始技术参数</div>
          <pre className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-surface-2)] p-4 pd-mono text-[12px] whitespace-pre-wrap overflow-x-auto leading-relaxed">
            {JSON.stringify(decision.item, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

function JobSheetBody({
  jobId,
  title,
  session,
  revision,
  isVisible = true,
  scrollKey,
  scrollMemory,
  paneControls,
  onPullRef,
  onClose,
  onRefresh,
  onSpeak,
}: {
  jobId: string;
  title?: string;
  session: Session;
  revision: number;
  isVisible?: boolean;
  scrollKey?: string;
  scrollMemory?: Map<string, number>;
  paneControls?: PaneLayoutControls;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onClose(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const detail = useResource(`pd:job:${jobId}`, revision, () => session.client.job(jobId), true);
  const artifacts = useResource(`pd:job-art:${jobId}`, revision, () => session.client.jobArtifacts(jobId), true);
  const [flipped, setFlipped] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLElement | null>(null);
  const { titleScrolledOut, handleScroll } = usePaneScroll(
    scrollRef,
    titleRef,
    scrollKey ?? `ref:job:${jobId}`,
    isVisible && Boolean(detail.data),
    scrollMemory,
  );

  const job = detail.data;
  const isLive = job ? job.status === "queued" || job.status === "running" : false;
  const engineLabel = job
    ? `${job.spec.run.kind === "agent" ? job.spec.run.engine : "Command"} @ ${job.spec.runtime}`
    : "";

  async function stopJob() {
    if (!job || stopping) return;
    setStopping(true);
    setError("");
    try {
      await session.client.cancelJob(job.spec.id);
      onRefresh();
      onSpeak("已请求停止本次运行。");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setStopping(false);
    }
  }

  const headingText = title || job?.spec.source?.task || job?.spec.id || jobId;

  return (
    <div ref={scrollRef} onScroll={handleScroll} className="pd-pane-content">
      <div className={`pd-sheet-bar pd-paper-actions ${titleScrolledOut && !flipped ? "is-scrolled" : ""}`}>
        <div className="pd-sheet-meta">
          {titleScrolledOut && !flipped ? (
            <span className="pd-sheet-sticky-title" title={headingText}>{headingText}</span>
          ) : (
            <>
              <span className={`pd-tag ${isLive ? "is-sage" : job?.status === "failed" ? "is-crimson" : ""}`}>
                {isLive && <span className="h-1.5 w-1.5 rounded-full bg-[var(--pd-sage)] animate-pulse" />}
                执行记录 · {job?.status ?? "加载中"}
              </span>
              {engineLabel && <span className="pd-mono text-[11.5px]">{engineLabel}</span>}
              {job?.spec.created && <span className="pd-mono text-[11.5px]">{ago(job.spec.created)}</span>}
            </>
          )}
        </div>
        <div className="pd-sheet-actions">
          {isLive && (
            <button
              type="button"
              disabled={stopping}
              onClick={() => void stopJob()}
              className="pd-sheet-action is-crimson"
            >
              {stopping ? "停止中…" : "停止运行"}
            </button>
          )}
          <button
            type="button"
            onClick={() => setFlipped(v => !v)}
            className={`pd-sheet-action ${flipped ? "is-active" : ""}`}
          >
            {flipped ? "正面" : "原始数据"}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("Close")}
            className="pd-sheet-action"
          >
            <X size={14} strokeWidth={1.6} />
          </button>
          <PaneLayoutButtons controls={paneControls} />
        </div>
      </div>

      {!flipped ? (
        <div className="pd-front space-y-5">
          <h1 ref={el => { titleRef.current = el; }} className="pd-sheet-title">
            {headingText}
          </h1>

          {job?.spec.source?.task && (
            <div>
              <button
                type="button"
                onClick={() => onPullRef({ kind: "task", id: job.spec.source!.task! }, "执行记录")}
                className="pd-link-btn"
              >
                <span>查看所属任务</span>
                <ArrowRight size={13} strokeWidth={1.6} />
              </button>
            </div>
          )}

          {detail.loading && !job && <p className="text-[13px] text-[var(--pd-ink-3)]">{t("Loading…")}</p>}
          {detail.error !== undefined && <p role="alert" className="pd-alert">{errorText(detail.error)}</p>}
          {error && <p role="alert" className="pd-alert">{error}</p>}

          {job?.result?.question && (
            <div className="pd-callout is-crimson space-y-1.5">
              <div className="text-[11.5px] font-semibold text-[var(--pd-crimson)]">Agent 等待你的答复</div>
              <div className="pd-markdown text-[14px] text-[var(--pd-ink)]" dangerouslySetInnerHTML={{ __html: renderMarkdown(job.result.question) }} />
            </div>
          )}

          {job?.result?.report ? (
            <div
              className="pd-markdown"
              onClick={event => {
                const targetNote = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
                if (!targetNote) return;
                event.preventDefault();
                onPullRef({ kind: "note", id: targetNote }, title ?? "执行记录");
              }}
              dangerouslySetInnerHTML={{ __html: renderMarkdown(job.result.report) }}
            />
          ) : (
            <p className="text-[13.5px] text-[var(--pd-ink-3)]">
              {isLive ? "Agent 正在执行中，产出汇报生成后会实时显示在这里…" : "本次运行未生成文字汇报。"}
            </p>
          )}

          {artifacts.data && artifacts.data.length > 0 && (
            <section className="pt-5 border-t border-[var(--pd-edge)] space-y-2">
              <div className="pd-section-label">
                产出文件 <span className="pd-mono font-normal text-[var(--pd-ink-4)] ml-1">{artifacts.data.length}</span>
              </div>
              <div className="divide-y divide-[var(--pd-edge)]">
                {artifacts.data.map(file => {
                  const pres = artifactPresentation(file);
                  return (
                    <div key={file.id} className="flex items-center justify-between gap-3 py-2.5 text-[13px]">
                      <span className="truncate font-medium text-[var(--pd-ink)]">{pres.label || pres.filename}</span>
                      <span className="shrink-0 pd-mono text-[11.5px] text-[var(--pd-ink-3)]">
                        {Math.max(1, Math.round(file.size / 1024))} KB
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="pd-back space-y-4">
          <div className="text-[11.5px] font-medium text-[var(--pd-ink-3)]">纸张背面 · 原始执行记录</div>
          <pre className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-surface-2)] p-4 pd-mono text-[12px] whitespace-pre-wrap overflow-x-auto leading-relaxed">
            {JSON.stringify(job ?? { id: jobId }, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

export function RightSheetBody({
  payload,
  onResolveReference,
  session,
  revision,
  isFocused = true,
  isVisible = true,
  scrollKey,
  scrollMemory,
  paneControls,
  onSelectContext,
  onViewportContext,
  onPullRef,
  onPromote,
  onClose,
  onRefresh,
  onSpeak,
}: {
  payload: RightSheetPayload;
  onResolveReference(paper: PaperRef): void;
  session: Session;
  revision: number;
  isFocused?: boolean;
  isVisible?: boolean;
  scrollKey?: string;
  scrollMemory?: Map<string, number>;
  paneControls?: PaneLayoutControls;
  onSelectContext?(selection: SnappedSelection): void;
  onViewportContext?(viewport: ViewportExcerpt): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onPromote(): void;
  onClose(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  if (payload.kind === "approval") {
    return (
      <ApprovalSheetBody
        decision={payload.decision}
        session={session}
        isVisible={isVisible}
        scrollKey={scrollKey}
        scrollMemory={scrollMemory}
        paneControls={paneControls}
        onClose={onClose}
        onRefresh={onRefresh}
        onSpeak={onSpeak}
      />
    );
  }
  if (payload.kind === "job") {
    return (
      <JobSheetBody
        jobId={payload.jobId}
        title={payload.title}
        session={session}
        revision={revision}
        isVisible={isVisible}
        scrollKey={scrollKey}
        scrollMemory={scrollMemory}
        paneControls={paneControls}
        onPullRef={onPullRef}
        onClose={onClose}
        onRefresh={onRefresh}
        onSpeak={onSpeak}
      />
    );
  }
  if (payload.paper.kind === "task") {
    return (
      <TaskSheet
        key={`ref:task:${payload.paper.id}`}
        id={payload.paper.id}
        session={session}
        revision={revision}
        isReference
        isVisible={isVisible}
        scrollKey={scrollKey}
        scrollMemory={scrollMemory}
        paneControls={paneControls}
        sourceTitle={payload.sourceTitle}
        onTitleResolved={title => {
          if (payload.paper.title !== title) onResolveReference({ ...payload.paper, title });
        }}
        onPullRef={onPullRef}
        onPromote={onPromote}
        onCloseRef={onClose}
        onRefresh={onRefresh}
        onSpeak={onSpeak}
      />
    );
  }
  return (
    <NoteSheet
      key={`ref:note:${payload.paper.id}`}
      onTitleResolved={(title, id) => {
        const nextId = id ?? payload.paper.id;
        if (payload.paper.id !== nextId || payload.paper.title !== title) {
          onResolveReference({ kind: "note", title, id: nextId });
        }
      }}
      id={payload.paper.id}
      session={session}
      revision={revision}
      isReference
      isFocused={isFocused}
      isVisible={isVisible}
      scrollKey={scrollKey}
      scrollMemory={scrollMemory}
      paneControls={paneControls}
      sourceTitle={payload.sourceTitle}
      onSelectContext={onSelectContext}
      onViewportContext={onViewportContext}
      onPullRef={onPullRef}
      onPromote={onPromote}
      onCloseRef={onClose}
      onRefresh={onRefresh}
      onSpeak={onSpeak}
    />
  );
}

// Keep unused import lint clean if needed
void newRequestId;
