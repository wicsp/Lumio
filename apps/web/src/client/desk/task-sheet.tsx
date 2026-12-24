import { useEffect, useState, type FormEvent } from "react";
import { Lock, Play } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { commentCommand, dispatchCommand, workPatchCommand } from "../commands.ts";
import { ago, dueLabel } from "../format.ts";
import { t } from "../i18n.ts";
import { turnActionCommand, turnActions, TURN_ACTION_LABELS, turnText } from "../turn.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import { useResource } from "./resources.ts";
import type { PaperRef } from "./state.ts";

export function TaskSheet({
  id,
  session,
  revision,
  isReference,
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
  id: string;
  session: Session;
  revision: number;
  isReference?: boolean;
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

  async function runDelegate() {
    if (!task || !task.next_target?.target || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.workCommand(dispatchCommand(task, task.next_target.target));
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

  return (
    <div className="pd-pane-content" data-revision={task?.revision} data-pd-loaded={flipped ? undefined : task?.id}>
      <div className="pd-paper-actions">
        {!flipped && task && (
          <button
            type="button"
            onClick={() => setEditing(v => !v)}
            className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
          >
            {editing ? t("Cancel") : t("Edit")}
          </button>
        )}
        <button
          type="button"
          onClick={() => setFlipped(v => !v)}
          className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
        >
          {flipped ? "正面" : "翻面"}
        </button>
        {isReference ? (
          <>
            {onPromote && (
              <button
                type="button"
                onClick={onPromote}
                className="rounded-md px-2 py-1 text-[11.5px] font-medium bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)]"
              >
                升格为主文档
              </button>
            )}
            {onCloseRef && (
              <button
                type="button"
                onClick={onCloseRef}
                className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
              >
                收走 ×
              </button>
            )}
          </>
        ) : (
          canPutAway && onPutAway && (
            <button
              type="button"
              onClick={onPutAway}
              className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
            >
              收离桌面
            </button>
          )
        )}
      </div>

      {!flipped ? (
        <div className="pd-front space-y-5">
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--pd-ink-3)]">
            {isReference && sourceTitle && (
              <span className="rounded px-1.5 py-0.5 font-semibold text-[11px] bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)]">
                临时参考 · 由《{sourceTitle}》拉出
              </span>
            )}
            <span>任务纸</span>
            {task && (
              <span className="rounded-full px-2 py-0.5 text-[11px] font-medium bg-[var(--pd-accent-soft)] text-[var(--pd-accent)]">
                {turnText(task)}
              </span>
            )}
            {due && (
              <span className={`rounded-full px-2 py-0.5 text-[11px] ${due.overdue ? "bg-[var(--pd-crimson-soft)] text-[var(--pd-crimson)] font-medium" : "bg-[var(--pd-back)] text-[var(--pd-ink-2)]"}`}>
                {due.text}
              </span>
            )}
          </div>

          {detail.loading && !task && <p className="text-sm text-[var(--pd-ink-3)]">{t("Loading…")}</p>}
          {detail.error !== undefined && (
            <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-sm text-[var(--pd-crimson)]">
              {errorText(detail.error)}
            </p>
          )}
          {error && (
            <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
              {error}
            </p>
          )}

          {task && (
            <>
              <input
                value={titleDraft}
                onChange={e => { setTitleDraft(e.target.value); onTitleResolved?.(e.target.value || task.title); }}
                onBlur={() => void savePatch()}
                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
                className="pd-title-input"
                aria-label={t("Title")}
              />

              {blockers.length > 0 && (
                <div className="rounded-xl border border-[var(--pd-ochre)]/35 bg-[var(--pd-ochre-soft)] px-3.5 py-2.5 space-y-1.5">
                  <div className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--pd-ochre)]">
                    <Lock className="h-3.5 w-3.5" />
                    等待 {blockers.length} 项前置任务完成后才能开工
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {blockers.map(blockerId => (
                      <button
                        key={blockerId}
                        type="button"
                        onClick={() => onPullRef({ kind: "task", id: blockerId }, task.title)}
                        className="rounded-md bg-[var(--pd-paper)] px-2 py-0.5 text-[11.5px] pd-mono text-[var(--pd-ink)] border border-[var(--pd-edge)] hover:border-[var(--pd-ochre)]"
                      >
                        {blockerId} →
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {(canDelegate || actions.length > 0) && (
                <div className="flex flex-wrap gap-2">
                  {canDelegate && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runDelegate()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--pd-ink)] px-3.5 py-1.5 text-xs font-medium text-[var(--pd-paper)] hover:opacity-90 disabled:opacity-45"
                    >
                      <Play className="h-3 w-3" />
                      委托给 {task.next_target!.target}
                    </button>
                  )}
                  {actions.map(action => (
                    <button
                      key={action}
                      type="button"
                      disabled={busy}
                      onClick={() => void runTurnAction(action)}
                      className="rounded-lg border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] px-3 py-1.5 text-xs font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-back)] disabled:opacity-45"
                    >
                      {t(TURN_ACTION_LABELS[action])}
                    </button>
                  ))}
                </div>
              )}

              {((task.tags?.length ?? 0) > 0 || (task.references?.length ?? 0) > 0) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {task.tags?.map(tag => (
                    <span
                      key={tag}
                      className="rounded-full border border-[var(--pd-edge)] bg-[var(--pd-back)] px-2 py-0.5 text-[11px] text-[var(--pd-ink-2)]"
                    >
                      #{tag}
                    </span>
                  ))}
                  {task.references?.map((ref, idx) =>
                    ref.module === "knowledge" && ref.id ? (
                      <button
                        key={`${ref.id}:${idx}`}
                        type="button"
                        onClick={() => onPullRef({ kind: "note", id: ref.id, title: ref.label || ref.id }, task.title)}
                        className="rounded-full bg-[var(--pd-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pd-accent)] hover:bg-[var(--pd-accent)] hover:text-[var(--pd-paper)] transition-colors"
                      >
                        [[{ref.label || ref.id}]]
                      </button>
                    ) : null,
                  )}
                </div>
              )}

              {editing ? (
                <div className="space-y-2.5">
                  <textarea
                    rows={8}
                    value={descDraft}
                    onChange={e => setDescDraft(e.target.value)}
                    className="w-full rounded-xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] p-3 text-[14.5px] leading-relaxed text-[var(--pd-ink)] focus:outline-none"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void savePatch()}
                      className="rounded-lg bg-[var(--pd-ink)] px-3.5 py-1.5 text-xs font-medium text-[var(--pd-paper)]"
                    >
                      {t("Save")}
                    </button>
                    <button
                      type="button"
                      onClick={() => { setDescDraft(task.description ?? ""); setEditing(false); }}
                      className="rounded-lg border border-[var(--pd-edge)] px-3 py-1.5 text-xs text-[var(--pd-ink-2)]"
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

              {/* Discussion */}
              <div className="border-t border-dashed border-[var(--pd-edge)] pt-5 space-y-3">
                <div className="text-[11.5px] font-semibold tracking-wider text-[var(--pd-ink-3)]">
                  讨论与记录（{comments.length}）
                </div>
                {comments.map(item => (
                  <div key={item.id} className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-3 space-y-1">
                    <div className="flex items-center justify-between text-[11.5px] text-[var(--pd-ink-3)]">
                      <span className="font-medium text-[var(--pd-ink-2)]">{item.author}</span>
                      <span>{ago(item.created)}</span>
                    </div>
                    <div
                      className="pd-markdown text-[13.5px]"
                      dangerouslySetInnerHTML={{ __html: renderMarkdown(item.body) }}
                      onClick={event => {
                        const targetNote = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
                        if (!targetNote) return;
                        event.preventDefault();
                        onPullRef({ kind: "note", id: targetNote }, task.title);
                      }}
                    />
                  </div>
                ))}
                <form onSubmit={e => void postComment(e)} className="flex gap-2">
                  <input
                    value={commentText}
                    onChange={e => setCommentText(e.target.value)}
                    placeholder="补一句说明或反馈…"
                    disabled={busy}
                    className="flex-1 min-w-0 rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-3 py-2 text-[13.5px] focus:border-[var(--pd-edge-strong)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy || !commentText.trim()}
                    className="rounded-xl bg-[var(--pd-ink)] px-3.5 py-2 text-xs font-medium text-[var(--pd-paper)] disabled:opacity-40"
                  >
                    {t("Send")}
                  </button>
                </form>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="pd-back space-y-4">
          <div className="text-[11.5px] text-[var(--pd-ink-3)]">纸张背面 · 任务元信息</div>
          <h2 className="pd-serif text-[20px] font-bold text-[var(--pd-ink)]">{task?.title ?? id}</h2>
          {task && (
            <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-y-2 gap-x-4 text-[13px]">
              <dt className="text-[var(--pd-ink-3)]">任务 ID</dt>
              <dd className="m-0 pd-mono text-xs">{task.id}</dd>
              <dt className="text-[var(--pd-ink-3)]">结局</dt>
              <dd className="m-0">{task.outcome}</dd>
              <dt className="text-[var(--pd-ink-3)]">版本</dt>
              <dd className="m-0">Rev {task.revision}</dd>
              {task.tags && task.tags.length > 0 && (
                <>
                  <dt className="text-[var(--pd-ink-3)]">标签</dt>
                  <dd className="m-0">{task.tags.join(", ")}</dd>
                </>
              )}
            </dl>
          )}
        </div>
      )}
    </div>
  );
}
