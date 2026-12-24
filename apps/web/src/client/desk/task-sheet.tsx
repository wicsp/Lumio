import type { DeskTopic } from "@lumio/schema";
import { taskTopicChoices } from "../execution-groups.ts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRight, Lock, Play, X } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { commentCommand, dispatchCommand, workPatchCommand } from "../commands.ts";
import { ago, dueLabel } from "../format.ts";
import { t } from "../i18n.ts";
import { turnActionCommand, turnActions, TURN_ACTION_LABELS, turnText } from "../turn.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import { maybeStartBarDrag, SheetReorderHandle, usePaneScroll, type SheetReorderProps } from "./pane-chrome.tsx";
import { useResource } from "./resources.ts";
import type { PaperRef } from "./state.ts";

export function TaskSheet({
  topics, sendingTopic,
  id,
  session,
  revision,
  isReference,
  isVisible = true,
  scrollKey,
  scrollMemory,
  reorder,
  sourceTitle,
  canPutAway,
  onTitleResolved,
  onPullRef,
  onPutAway,
  onPromote,
  onCloseRef,
  onRefresh,
  onSpeak,
}: {
  topics: DeskTopic[];
  sendingTopic?: DeskTopic;
  id: string;
  session: Session;
  revision: number;
  isReference?: boolean;
  isVisible?: boolean;
  scrollKey?: string;
  scrollMemory?: Map<string, number>;
  reorder?: SheetReorderProps;
  sourceTitle?: string;
  canPutAway?: boolean;
  onTitleResolved?(title: string): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onPutAway?(): void;
  onPromote?(): void;
  onCloseRef?(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const { client } = session;
  const detail = useResource(`pd:task:${id}`, revision, () => client.workTask(id), true);

  const [flipped, setFlipped] = useState(false);
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [descDraft, setDescDraft] = useState("");
  const [commentText, setCommentText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLElement | null>(null);
  const { titleScrolledOut, handleScroll } = usePaneScroll(
    scrollRef,
    titleRef,
    scrollKey ?? `task:${id}`,
    Boolean(detail.data),
    scrollMemory,
  );

  const task = detail.data?.task;
  useEffect(() => {
    if (!task) return;
    setTitleDraft(task.title);
    setDescDraft(task.description ?? "");
    onTitleResolved?.(task.title);
  }, [task?.id, task?.revision]);

  async function savePatch() {
    if (!task || busy) return;
    if (titleDraft.trim() === task.title && descDraft === (task.description ?? "")) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const cmd = workPatchCommand(task, { title: titleDraft.trim() || task.title, description: descDraft });
      if (cmd) await client.workCommand(cmd);
      setEditing(false);
      onRefresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function postComment(event: FormEvent) {
    event.preventDefault();
    if (!task || !commentText.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.workCommand(commentCommand(task.id, commentText.trim()));
      setCommentText("");
      onRefresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runTurnAction(action: ReturnType<typeof turnActions>[number]) {
    if (!task || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.workCommand(turnActionCommand(task, action));
      onRefresh();
      onSpeak(`已更新任务《${task.title}》状态。`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  const choices = task && taskTopicChoices(task, topics);
  const owned = choices?.owned ?? [];

  async function saveTopics(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!task || busy) return;
    const topic_ids = new FormData(event.currentTarget).getAll("topic").map(String);
    const cmd = workPatchCommand(task, { topic_ids });
    if (!cmd) return;
    setBusy(true);
    setError("");
    try {
      const result = await client.workCommand(cmd);
      if (result.kind === "task" && detail.data) detail.replace({ ...detail.data, task: result.task });
      onRefresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runDelegate() {
    if (!task || !task.next_target?.target || busy) return;
    setBusy(true);
    setError("");
    try {
      const inherit = !owned.length && sendingTopic ? [sendingTopic.id] : undefined;
      await client.workCommand(dispatchCommand(task, task.next_target.target, undefined, false, undefined, inherit));
      onRefresh();
      onSpeak(`已将《${task.title}》委托给 ${task.next_target.target}。`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  const due = task ? dueLabel(task.due) : undefined;
  const actions = task ? turnActions(task) : [];
  const comments = detail.data?.comments ?? [];
  const blockers = task?.blocked_by ?? [];
  const canDelegate = Boolean(
    task &&
    task.outcome === "open" &&
    blockers.length === 0 &&
    task.turn.reason !== "working" &&
    task.next_target?.target,
  );

  const currentTitle = titleDraft || task?.title || id;

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="pd-pane-content"
      data-revision={task?.revision}
      data-pd-loaded={flipped ? undefined : task?.id}
    >
      <div
        onPointerDown={e => maybeStartBarDrag(e, reorder)}
        className={`pd-sheet-bar pd-paper-actions ${titleScrolledOut && !flipped ? "is-scrolled" : ""} ${reorder && reorder.total >= 2 ? "is-draggable" : ""}`}
      >
        <div className="pd-sheet-meta">
          <SheetReorderHandle reorder={reorder} />
          {titleScrolledOut && !flipped ? (
            <span className="pd-sheet-sticky-title" title={currentTitle}>{currentTitle}</span>
          ) : (
            <>
              {isReference && sourceTitle && (
                <span className="pd-tag is-ochre">参考 · {sourceTitle}</span>
              )}
              <span>{t("Task")}</span>
              {task && <span className="pd-tag is-accent">{turnText(task)}</span>}
              {due && (
                <span className={`pd-tag pd-mono ${due.overdue ? "is-crimson" : ""}`}>
                  {due.text}
                </span>
              )}
            </>
          )}
        </div>

        <div className="pd-sheet-actions">
          {!flipped && task && (
            <button
              type="button"
              onClick={() => setEditing(v => !v)}
              className={`pd-sheet-action ${editing ? "is-active" : ""}`}
            >
              {editing ? t("Cancel") : t("Edit")}
            </button>
          )}
          <button
            type="button"
            onClick={() => setFlipped(v => !v)}
            className={`pd-sheet-action ${flipped ? "is-active" : ""}`}
          >
            {flipped ? "正面" : "翻面"}
          </button>
          {isReference ? (
            <>
              {onPromote && (
                <button type="button" onClick={onPromote} className="pd-sheet-action is-ochre">
                  升为主文档
                </button>
              )}
              {onCloseRef && (
                <button type="button" onClick={onCloseRef} className="pd-sheet-action" aria-label={t("Close")}>
                  <X size={14} strokeWidth={1.6} />
                </button>
              )}
            </>
          ) : (
            canPutAway && onPutAway && (
              <button type="button" onClick={onPutAway} className="pd-sheet-action">
                收离桌面
              </button>
            )
          )}
        </div>
      </div>

      {!flipped ? (
        <div className="pd-front space-y-6">
          {detail.loading && !task && <p className="text-[13.5px] text-[var(--pd-ink-3)]">{t("Loading…")}</p>}
          {detail.error !== undefined && <p role="alert" className="pd-alert">{errorText(detail.error)}</p>}
          {error && <p role="alert" className="pd-alert">{error}</p>}

          {task && (
            <>
              <input
                ref={el => { titleRef.current = el; }}
                value={titleDraft}
                onChange={e => { setTitleDraft(e.target.value); onTitleResolved?.(e.target.value || task.title); }}
                onBlur={() => void savePatch()}
                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
                className="pd-title-input"
                aria-label={t("Title")}
              />

              {choices && <details className="pd-disclosure">
                <summary>{t("Owning topics")} · {owned.map(choices.label).join(" / ") || t("No topic")}</summary>
                <form key={task.revision} className="pd-disclosure-body space-y-2" onSubmit={saveTopics}>
                  {[...choices.ids].map(id => (
                    <label key={id} className="flex items-center gap-2 text-[13px]" title={id}>
                      <input type="checkbox" name="topic" value={id} disabled={busy} defaultChecked={owned.includes(id)} />
                      {choices.label(id)}
                    </label>
                  ))}
                  <button type="submit" className="pd-btn pd-btn-sm" disabled={busy}>{t("Save")}</button>
                </form>
              </details>}

              {blockers.length > 0 && (
                <div className="pd-callout is-ochre space-y-2">
                  <div className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--pd-ochre)]">
                    <Lock size={13} strokeWidth={1.7} />
                    <span>等待 {blockers.length} 项前置任务完成后才能开工</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {blockers.map(blockerId => (
                      <button
                        key={blockerId}
                        type="button"
                        onClick={() => onPullRef({ kind: "task", id: blockerId }, task.title)}
                        className="pd-btn pd-btn-sm !h-6 !px-2 pd-mono !text-[11.5px]"
                      >
                        <span>{blockerId}</span>
                        <ArrowRight size={11} strokeWidth={1.6} />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {(canDelegate || actions.length > 0) && (
                <div className="flex flex-wrap items-center gap-2">
                  {canDelegate && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runDelegate()}
                      className="pd-btn pd-btn-primary pd-btn-sm"
                    >
                      <Play size={12} strokeWidth={1.7} />
                      <span>委托给 {task.next_target!.target}</span>
                    </button>
                  )}
                  {actions.map(action => (
                    <button
                      key={action}
                      type="button"
                      disabled={busy}
                      onClick={() => void runTurnAction(action)}
                      className="pd-btn pd-btn-sm"
                    >
                      {t(TURN_ACTION_LABELS[action])}
                    </button>
                  ))}
                </div>
              )}

              {((task.tags?.length ?? 0) > 0 || (task.references?.length ?? 0) > 0) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {task.tags?.map(tag => (
                    <span key={tag} className="pd-tag">
                      #{tag}
                    </span>
                  ))}
                  {task.references?.filter(ref => ref.module === "assistant").map(ref => (
                    <span key={ref.id} className="pd-tag" title={ref.id}>{t("Source conversation")} · {ref.id.slice(-6)}</span>
                  ))}
                  {task.references?.some(ref => ref.module === "knowledge") && <span>{t("Reference material")}</span>}
                  {task.references?.map((ref, idx) =>
                    ref.module === "knowledge" && ref.id ? (
                      <button
                        key={`${ref.id}:${idx}`}
                        type="button"
                        onClick={() => onPullRef({ kind: "note", id: ref.id, title: ref.label || ref.id }, task.title)}
                        className="pd-tag is-accent hover:opacity-85 transition-opacity"
                      >
                        [[{ref.label || ref.id}]]
                      </button>
                    ) : null,
                  )}
                </div>
              )}

              {editing ? (
                <div className="space-y-3">
                  <textarea
                    rows={8}
                    value={descDraft}
                    onChange={e => setDescDraft(e.target.value)}
                    className="pd-textarea text-[14.5px] leading-relaxed"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void savePatch()}
                      className="pd-btn pd-btn-primary pd-btn-sm"
                    >
                      {t("Save")}
                    </button>
                    <button
                      type="button"
                      onClick={() => { setDescDraft(task.description ?? ""); setEditing(false); }}
                      className="pd-btn pd-btn-ghost pd-btn-sm"
                    >
                      {t("Cancel")}
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className="pd-markdown"
                  onDoubleClick={() => setEditing(true)}
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(task.description || t("No description yet.")) }}
                  onClick={event => {
                    const targetNote = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
                    if (!targetNote) return;
                    event.preventDefault();
                    onPullRef({ kind: "note", id: targetNote }, task.title);
                  }}
                />
              )}

              {/* Discussion Thread (hairline-separated, zero boxed clutter) */}
              <section className="border-t border-[var(--pd-edge)] pt-6 space-y-4">
                <div className="pd-section-head !mb-0">
                  <span className="pd-section-label">
                    讨论与记录 <span className="pd-mono font-normal text-[var(--pd-ink-4)] ml-1">{comments.length}</span>
                  </span>
                </div>
                {comments.length > 0 && (
                  <div className="divide-y divide-[var(--pd-edge)]">
                    {comments.map(item => (
                      <article key={item.id} className="py-3.5 first:pt-1 space-y-1.5">
                        <div className="flex items-center justify-between text-[12px] text-[var(--pd-ink-3)]">
                          <span className="font-medium text-[var(--pd-ink-2)]">{item.author}</span>
                          <span className="pd-mono text-[11px]">{ago(item.created)}</span>
                        </div>
                        <div
                          className="pd-markdown text-[14px]"
                          dangerouslySetInnerHTML={{ __html: renderMarkdown(item.body) }}
                          onClick={event => {
                            const targetNote = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
                            if (!targetNote) return;
                            event.preventDefault();
                            onPullRef({ kind: "note", id: targetNote }, task.title);
                          }}
                        />
                      </article>
                    ))}
                  </div>
                )}
                <form onSubmit={e => void postComment(e)} className="flex items-center gap-2 pt-1">
                  <input
                    value={commentText}
                    onChange={e => setCommentText(e.target.value)}
                    placeholder="补充说明或反馈…"
                    disabled={busy}
                    className="pd-input flex-1 min-w-0"
                  />
                  <button
                    type="submit"
                    disabled={busy || !commentText.trim()}
                    className="pd-btn pd-btn-primary shrink-0"
                  >
                    {t("Send")}
                  </button>
                </form>
              </section>
            </>
          )}
        </div>
      ) : (
        <div className="pd-back space-y-6">
          <div className="space-y-1">
            <div className="text-[11.5px] font-medium text-[var(--pd-ink-3)]">纸张背面 · 任务元信息</div>
            <h2 className="pd-sheet-title">{task?.title ?? id}</h2>
          </div>
          {task && (
            <dl className="divide-y divide-[var(--pd-edge)] border-y border-[var(--pd-edge)] text-[13px]">
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">任务 ID</dt>
                <dd className="m-0 pd-mono text-[12px]">{task.id}</dd>
              </div>
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">结局</dt>
                <dd className="m-0">{task.outcome}</dd>
              </div>
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">版本</dt>
                <dd className="m-0 pd-mono text-[12px]">Rev {task.revision}</dd>
              </div>
              {task.tags && task.tags.length > 0 && (
                <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                  <dt className="text-[var(--pd-ink-3)]">标签</dt>
                  <dd className="m-0">{task.tags.join(", ")}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      )}
    </div>
  );
}
