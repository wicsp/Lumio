import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { errorText, type Session } from "../api.ts";
import { artifactPresentation } from "../artifact-row.ts";
import { answerCommand, newRequestId } from "../commands.ts";
import { ago } from "../format.ts";
import { t } from "../i18n.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import { useResource } from "./resources.ts";
import { NoteSheet } from "./note-sheet.tsx";
import { TaskSheet } from "./task-sheet.tsx";
import type { DeskDecision, PaperRef, RightSheetPayload } from "./state.ts";

function ApprovalSheetBody({
  decision,
  session,
  onClose,
  onRefresh,
  onSpeak,
}: {
  decision: DeskDecision;
  session: Session;
  onClose(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const [flipped, setFlipped] = useState(false);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function acceptProposal() {
    if (decision.type !== "proposal" || busy) return;
    setBusy(true);
    setError("");
    try {
      await session.client.acceptProposal(decision.item.id);
      onRefresh();
      onClose();
      onSpeak("✓ 已批准该提议。");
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
      onSpeak("✓ 已回复并继续执行。");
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
    <div className="pd-pane-content">
      <div className="absolute top-3.5 right-4 z-10 flex items-center gap-1">
        <button
          type="button"
          onClick={() => setFlipped(v => !v)}
          className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
        >
          {flipped ? "翻回人话意图" : "翻面看技术详情"}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
        >
          暂缓收走 ×
        </button>
      </div>

      {!flipped ? (
        <div className="pd-front space-y-5">
          <div className="flex items-center gap-2 text-[11.5px] text-[var(--pd-ink-3)]">
            <span className="rounded px-1.5 py-0.5 font-semibold text-[11px] bg-[var(--pd-crimson-soft)] text-[var(--pd-crimson)]">
              L2 待你拍板 · 人话意图卡
            </span>
          </div>

          <h1 className="pd-serif text-[21px] font-bold leading-snug text-[var(--pd-ink)]">
            {title}
          </h1>

          <div
            className="pd-markdown text-[14.5px]"
            dangerouslySetInnerHTML={{ __html: renderMarkdown(summary) }}
          />

          {error && (
            <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
              {error}
            </p>
          )}

          <textarea
            rows={3}
            value={reply}
            onChange={e => setReply(e.target.value)}
            placeholder={decision.type === "round" ? "输入你的回答或验收意见…" : "可选：补充一句理由或意见…"}
            className="w-full rounded-xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] p-3 text-[13.5px] focus:outline-none"
          />

          <div className="flex flex-wrap gap-2">
            {decision.type === "proposal" && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void acceptProposal()}
                  className="rounded-lg bg-[var(--pd-ink)] px-4 py-2 text-xs font-medium text-[var(--pd-paper)] disabled:opacity-45"
                >
                  批准执行
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void rejectProposal()}
                  className="rounded-lg border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] px-3.5 py-2 text-xs text-[var(--pd-crimson)] disabled:opacity-45"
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
                className="rounded-lg bg-[var(--pd-ink)] px-4 py-2 text-xs font-medium text-[var(--pd-paper)] disabled:opacity-45"
              >
                发送回复并继续
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--pd-edge)] px-3.5 py-2 text-xs text-[var(--pd-ink-2)]"
            >
              先等等
            </button>
          </div>
        </div>
      ) : (
        <div className="pd-back space-y-3">
          <div className="text-[11.5px] text-[var(--pd-ink-3)]">纸张背面 · 原始技术参数</div>
          <pre className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] p-3.5 pd-mono text-xs whitespace-pre-wrap overflow-x-auto leading-relaxed">
            {JSON.stringify(decision.item, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

function MessageNotes({session,message,onPullRef}:{session:Session;message:string;onPullRef(paper:PaperRef,sourceTitle:string):void}) {
  const [open,setOpen]=useState(false);
  const links=useResource(open?"notes:"+message:undefined,0,()=>session.client.messageNotes(message),open);
  return <details className="mt-2 text-xs" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-[var(--pd-ink-3)]">{t("Notes from this message")}</summary>
    {links.error!==undefined && <span>{errorText(links.error)}</span>}
    {links.data?.length===0 && t("No linked notes yet.")}
    {links.data?.map(row=><button key={row.note} className="block py-2 underline" onClick={()=>
      onPullRef({kind:"note",id:row.note,title:row.title},t("Notes from this message"))}>{row.title}</button>)}
  </details>;
}

// Keep only a position, scoped to the current authenticated client. A different last
// question always takes priority over the bookmark.
const chatPositions = new WeakMap<Session, { conversation: string; question: string; top: number }>();

function ChatSheetBody({
  session,
  conversationId,
  live,
  version,
  onPullRef,
  onClose,
}: {
  session: Session;
  conversationId?: string;
  live?: { question: string; text: string };
  version: number;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onClose(): void;
}) {
  const history = useResource(
    conversationId ? `pd:chat:${conversationId}` : undefined,
    version,
    () => session.client.conversationMessages(conversationId!),
    Boolean(conversationId),
  );

  const pane = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLDivElement>(null);
  const latest = useRef<HTMLDivElement>(null);
  const following = useRef(false);
  // Only the streaming answer needs to be parsed again on each delta.
  const messages = useMemo(() => (history.data?.messages ?? []).map(msg => ({
    ...msg, html: renderMarkdown(msg.content),
  })), [history.data]);
  const last = messages.findLastIndex(msg => msg.role === "user");
  const question = live ? "live" : messages[last]?.id;
  const start = live ? (messages.at(-1)?.role === "user" && messages.at(-1)?.content === live.question
    ? messages.length - 1 : messages.length) : last < 0 ? messages.length : last;
  function questionOffset(box: HTMLElement) {
    return (latest.current?.getBoundingClientRect().top ?? 0) - box.getBoundingClientRect().top
      - (box.firstElementChild?.clientHeight ?? 0) - 12;
  }
  function jump() {
    const box = pane.current;
    if (box && latest.current) box.scrollTop += questionOffset(box);
  }

  useLayoutEffect(() => {
    const box = pane.current;
    if (!box || !question || !conversationId || !history.data) return;
    const saved = chatPositions.get(session);
    following.current = !!live;
    if (!live && saved?.conversation === conversationId && saved.question === question) box.scrollTop = saved.top;
    else jump();
    // Earlier messages can reflow after the final text arrives (fonts, formulae, pane width).
    // Keep the question anchored until the reader deliberately scrolls away.
    if (live || !previous.current) return;
    const observer = new ResizeObserver(() => {
      const bookmark = chatPositions.get(session);
      if (bookmark?.conversation !== conversationId || bookmark.question !== question) jump();
    });
    observer.observe(previous.current);
    return () => observer.disconnect();
  }, [conversationId, question, history.data, session]);

  useLayoutEffect(() => {
    const box = pane.current;
    if (box && live?.text && following.current) box.scrollTop = box.scrollHeight;
  }, [live?.text]);

  const message = (msg: (typeof messages)[number]) => (
    <div
      key={msg.id}
      className={
        msg.role === "user"
          ? "self-end max-w-[86%] rounded-2xl rounded-tr-sm bg-[var(--pd-accent-soft)] px-3.5 py-2.5 text-[13.5px] leading-relaxed text-[var(--pd-ink)]"
          : "min-w-0 px-1 py-2"
      }
    >
      <div
        className="pd-markdown text-[13.5px]"
        dangerouslySetInnerHTML={{ __html: msg.html }}
        onClick={event => {
          const targetNote = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
          if (!targetNote) return;
          event.preventDefault();
          onPullRef({ kind: "note", id: targetNote }, "助手对话");
        }}
      />
      {msg.role==="user" && <MessageNotes session={session} message={msg.id} onPullRef={onPullRef}/>}
    </div>
  );

  return (
    <div ref={pane} className="pd-pane-content pd-chat-scroll" onScroll={event => {
      const box = event.currentTarget;
      if (live) following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
      else if (conversationId && question) {
        if (Math.abs(questionOffset(box)) < 4) chatPositions.delete(session);
        else chatPositions.set(session, { conversation: conversationId, question, top: box.scrollTop });
      }
    }}>
      <div className="pd-chat-bar">
        <h1>长讨论</h1>
        <button type="button" onClick={jump}>回到最新</button>
        <button type="button" onClick={onClose}>收起</button>
      </div>
      <div className="pd-front space-y-4">
        {history.loading && !history.data && <p className="text-xs text-[var(--pd-ink-3)]">{t("Loading…")}</p>}
        {history.error !== undefined && (
          <p className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
            {errorText(history.error)}
          </p>
        )}

        <div className="flex flex-col gap-3">
          {start > 0 && <div ref={previous} className="flex flex-col gap-3">
            {messages.slice(0, start).map(message)}
          </div>}
          <div ref={latest} className="pd-current-turn flex flex-col gap-3">
            {!live && messages.slice(start).map(message)}
            {live && (
              <>
                <div className="self-end max-w-[86%] rounded-2xl rounded-tr-sm bg-[var(--pd-accent-soft)] px-3.5 py-2.5 text-[13.5px]">
                  {live.question}
                </div>
                <div className="min-w-0 px-1 py-2">
                  {live.text ? (
                    <div className="pd-markdown text-[13.5px]" dangerouslySetInnerHTML={{ __html: renderMarkdown(live.text) }} />
                  ) : (
                    <span className="text-xs text-[var(--pd-ink-3)]">思考中…</span>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function JobSheetBody({
  jobId,
  title,
  session,
  revision,
  onPullRef,
  onClose,
  onRefresh,
  onSpeak,
}: {
  jobId: string;
  title?: string;
  session: Session;
  revision: number;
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

  return (
    <div className="pd-pane-content">
      <div className="absolute top-3.5 right-4 z-10 flex items-center gap-1">
        {isLive && (
          <button
            type="button"
            disabled={stopping}
            onClick={() => void stopJob()}
            className="rounded-md px-2 py-1 text-[11.5px] font-medium bg-[var(--pd-crimson-soft)] text-[var(--pd-crimson)] disabled:opacity-45"
          >
            {stopping ? "停止中…" : "停止运行"}
          </button>
        )}
        <button
          type="button"
          onClick={() => setFlipped(v => !v)}
          className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
        >
          {flipped ? "正面" : "翻面看原始数据"}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
        >
          收走 ×
        </button>
      </div>

      {!flipped ? (
        <div className="pd-front space-y-5">
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--pd-ink-3)]">
            <span className="rounded px-1.5 py-0.5 font-semibold text-[11px] bg-[var(--pd-sage-soft)] text-[var(--pd-sage)]">
              执行产物纸 · {job?.status ?? "加载中"}
            </span>
            {engineLabel && <span className="pd-mono text-[11px]">{engineLabel}</span>}
            {job?.spec.created && <span>{ago(job.spec.created)}</span>}
          </div>

          <h1 className="pd-serif text-[21px] font-bold leading-snug text-[var(--pd-ink)]">
            {title || job?.spec.source?.task || job?.spec.id || jobId}
          </h1>

          {job?.spec.source?.task && (
            <button
              type="button"
              onClick={() => onPullRef({ kind: "task", id: job.spec.source!.task! }, "执行产物")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-1 text-xs text-[var(--pd-accent)] hover:border-[var(--pd-edge-strong)]"
            >
              查看所属任务 →
            </button>
          )}

          {detail.loading && !job && <p className="text-xs text-[var(--pd-ink-3)]">{t("Loading…")}</p>}
          {detail.error !== undefined && (
            <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
              {errorText(detail.error)}
            </p>
          )}
          {error && (
            <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
              {error}
            </p>
          )}

          {job?.result?.question && (
            <div className="rounded-xl border border-[var(--pd-crimson)]/30 bg-[var(--pd-approval)] p-4 space-y-1.5">
              <div className="text-[11px] font-semibold text-[var(--pd-crimson)]">Agent 正在等待你答复</div>
              <div className="pd-markdown text-[14px]" dangerouslySetInnerHTML={{ __html: renderMarkdown(job.result.question) }} />
            </div>
          )}

          {job?.result?.report ? (
            <div
              className="pd-markdown"
              onClick={event => {
                const targetNote = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
                if (!targetNote) return;
                event.preventDefault();
                onPullRef({ kind: "note", id: targetNote }, title ?? "执行产物");
              }}
              dangerouslySetInnerHTML={{ __html: renderMarkdown(job.result.report) }}
            />
          ) : (
            <p className="text-[13.5px] text-[var(--pd-ink-3)]">
              {isLive ? "Agent 正在执行中，产出汇报生成后会实时显示在这里…" : "本次运行未生成文字汇报。"}
            </p>
          )}

          {artifacts.data && artifacts.data.length > 0 && (
            <div className="pt-4 border-t border-dashed border-[var(--pd-edge)] space-y-2">
              <div className="text-[11px] font-semibold tracking-wider text-[var(--pd-ink-3)]">
                产出文件（{artifacts.data.length}）
              </div>
              <div className="space-y-1.5">
                {artifacts.data.map(file => {
                  const pres = artifactPresentation(file);
                  return (
                    <div
                      key={file.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-3 py-2 text-xs"
                    >
                      <span className="truncate font-medium text-[var(--pd-ink)]">{pres.label || pres.filename}</span>
                      <span className="shrink-0 pd-mono text-[11px] text-[var(--pd-ink-3)]">
                        {Math.max(1, Math.round(file.size / 1024))} KB
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="pd-back space-y-3">
          <div className="text-[11.5px] text-[var(--pd-ink-3)]">纸张背面 · 原始执行记录</div>
          <pre className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] p-3.5 pd-mono text-xs whitespace-pre-wrap overflow-x-auto leading-relaxed">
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
  conversationId,
  liveChat,
  chatVersion,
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
  conversationId?: string;
  liveChat?: { question: string; text: string };
  chatVersion: number;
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
        onPullRef={onPullRef}
        onClose={onClose}
        onRefresh={onRefresh}
        onSpeak={onSpeak}
      />
    );
  }
  if (payload.kind === "chat") {
    return (
      <ChatSheetBody
        session={session}
        conversationId={conversationId}
        live={liveChat}
        version={chatVersion}
        onPullRef={onPullRef}
        onClose={onClose}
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
        sourceTitle={payload.sourceTitle}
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
        if (id && payload.paper.id !== id) onResolveReference({ kind: "note", title, id });
      }}
      id={payload.paper.id}
      session={session}
      revision={revision}
      isReference
      sourceTitle={payload.sourceTitle}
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
