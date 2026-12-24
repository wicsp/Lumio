import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkProject, WorkTask } from "@lumio/schema";
import { ArrowRight, BookOpen, Lock, Play, Plus } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { dispatchCommand, projectDescriptionCommand, workPatchCommand } from "../commands.ts";
import { dueLabel } from "../format.ts";
import { t } from "../i18n.ts";
import { turnGroup, turnText } from "../turn.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import { maybeStartBarDrag, SheetReorderHandle, usePaneScroll, type SheetReorderProps } from "./pane-chrome.tsx";
import type { PaperRef } from "./state.ts";

export function HomeSheet({
  project,
  tasks,
  session,
  isVisible = true,
  scrollKey,
  scrollMemory,
  reorder,
  canPutAway,
  onPullRef,
  onOpenCmd,
  onPutAway,
  onRefresh,
  onSpeak,
}: {
  project: WorkProject;
  tasks: readonly WorkTask[];
  session: Session;
  isVisible?: boolean;
  scrollKey?: string;
  scrollMemory?: Map<string, number>;
  reorder?: SheetReorderProps;
  canPutAway?: boolean;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onOpenCmd(): void;
  onPutAway?(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const [flipped, setFlipped] = useState(false);
  const [editing, setEditing] = useState(false);
  const [goalDraft, setGoalDraft] = useState(project.goal ?? "");
  const [descDraft, setDescDraft] = useState(project.description ?? "");
  const [busy, setBusy] = useState(false);
  const [delegatingId, setDelegatingId] = useState<string>();
  const [error, setError] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLElement | null>(null);
  const { titleScrolledOut, handleScroll } = usePaneScroll(
    scrollRef,
    titleRef,
    scrollKey ?? `home:${project.id}`,
    true,
    scrollMemory,
  );

  useEffect(() => {
    setGoalDraft(project.goal ?? "");
    setDescDraft(project.description ?? "");
  }, [project.id, project.revision, project.goal, project.description]);

  const projectTasks = useMemo(
    () => tasks.filter(task => task.project === project.id),
    [tasks, project.id],
  );
  const openTasks = useMemo(() => projectTasks.filter(item => item.outcome === "open"), [projectTasks]);
  const doneCount = useMemo(() => projectTasks.filter(item => item.outcome === "done").length, [projectTasks]);

  const needsTasks = useMemo(
    () => openTasks.filter(item => turnGroup(item) === "needs" && !(item.blocked_by?.length)),
    [openTasks],
  );
  const blockedTasks = useMemo(
    () => openTasks.filter(item => Boolean(item.blocked_by?.length)),
    [openTasks],
  );
  const readyTasks = useMemo(
    () => openTasks.filter(item => turnGroup(item) !== "needs" && !(item.blocked_by?.length)),
    [openTasks],
  );

  const referencedNotes = useMemo(() => {
    const map = new Map<string, { id: string; title: string }>();
    for (const task of projectTasks) {
      for (const ref of task.references ?? []) {
        if (ref.module === "knowledge" && ref.id && !map.has(ref.id)) {
          map.set(ref.id, { id: ref.id, title: ref.label || ref.id });
        }
      }
    }
    return [...map.values()].slice(0, 12);
  }, [projectTasks]);

  async function saveGoal() {
    if (busy) return;
    const trimmed = goalDraft.trim();
    if (trimmed === (project.goal ?? "")) return;
    setBusy(true);
    setError("");
    try {
      const cmd = workPatchCommand(project, { goal: trimmed });
      if (cmd) {
        await session.client.workCommand(cmd);
        onRefresh();
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function saveDescription() {
    if (busy) return;
    const cmd = projectDescriptionCommand(project, descDraft);
    if (!cmd) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await session.client.workCommand(cmd);
      setEditing(false);
      onRefresh();
      onSpeak(`已保存《${project.title}》项目主页。`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function quickDelegate(task: WorkTask) {
    const target = task.next_target?.target;
    if (!target || delegatingId) return;
    setDelegatingId(task.id);
    setError("");
    try {
      await session.client.workCommand(dispatchCommand(task, target));
      onRefresh();
      onSpeak(`已将《${task.title}》一键委托给 ${target}。`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setDelegatingId(undefined);
    }
  }

  function renderTaskRow(task: WorkTask, badge?: "needs" | "blocked") {
    const due = dueLabel(task.due);
    const canDelegate =
      task.outcome === "open" &&
      !task.blocked_by?.length &&
      task.turn.reason !== "working" &&
      Boolean(task.next_target?.target);
    return (
      <div
        key={task.id}
        className="group flex items-center justify-between gap-3 rounded-[10px] px-2.5 py-2 -mx-2.5 hover:bg-[var(--pd-hover)] transition-colors"
      >
        <button
          type="button"
          onClick={() => onPullRef({ kind: "task", id: task.id, title: task.title }, `${project.title} · 主页`)}
          className="min-w-0 flex-1 text-left"
        >
          <div className="truncate text-[14px] font-medium text-[var(--pd-ink)]">{task.title}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--pd-ink-3)]">
            <span>{turnText(task)}</span>
            {due && (
              <span className={`pd-mono ${due.overdue ? "text-[var(--pd-crimson)] font-medium" : ""}`}>
                {due.text}
              </span>
            )}
            {badge === "blocked" && task.blocked_by?.length ? (
              <span className="inline-flex items-center gap-1 text-[var(--pd-ochre)]">
                <Lock size={11.5} strokeWidth={1.6} />
                等待 {task.blocked_by.length} 项前置
              </span>
            ) : null}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {badge === "needs" && <span className="pd-tag is-crimson">待处理</span>}
          {canDelegate && (
            <button
              type="button"
              disabled={delegatingId === task.id}
              onClick={() => void quickDelegate(task)}
              title={`委托给 ${task.next_target!.target}`}
              className="pd-btn pd-btn-sm border-[var(--pd-accent-line)] bg-[var(--pd-accent-soft)] text-[var(--pd-accent)] hover:bg-[var(--pd-accent)] hover:text-[var(--pd-paper)]"
            >
              <Play size={11.5} strokeWidth={1.7} />
              <span>{delegatingId === task.id ? "派出中…" : "委托"}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="pd-pane-content"
      data-pd-loaded={flipped ? undefined : project.id}
    >
      <div
        onPointerDown={e => maybeStartBarDrag(e, reorder)}
        className={`pd-sheet-bar pd-paper-actions ${titleScrolledOut && !flipped ? "is-scrolled" : ""} ${reorder && reorder.total >= 2 ? "is-draggable" : ""}`}
      >
        <div className="pd-sheet-meta">
          <SheetReorderHandle reorder={reorder} />
          {titleScrolledOut && !flipped ? (
            <span className="pd-sheet-sticky-title" title={project.title}>{project.title}</span>
          ) : (
            <span className="pd-tag is-accent">项目主页</span>
          )}
        </div>

        <div className="pd-sheet-actions">
          {!flipped && (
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
          {canPutAway && onPutAway && (
            <button
              type="button"
              onClick={onPutAway}
              title="收离桌面（随时可从主题菜单或动态浮层重新打开）"
              className="pd-sheet-action"
            >
              收离桌面
            </button>
          )}
        </div>
      </div>

      {!flipped ? (
        <div className="pd-front space-y-7">
          {/* Header */}
          <div className="space-y-1">
            <h1 ref={el => { titleRef.current = el; }} className="pd-doc-title">{project.title}</h1>
            <textarea
              rows={1}
              value={goalDraft}
              onChange={e => setGoalDraft(e.target.value)}
              onBlur={() => void saveGoal()}
              placeholder="写清这个项目的核心目标…"
              className="pd-goal-input !mb-0"
            />
          </div>

          {error && <p role="alert" className="pd-alert">{error}</p>}

          {/* Sleek Hairline Metric Strip (replaces 4 nested KPI boxes) */}
          <div className="pd-metric-strip">
            <div className="pd-metric-cell">
              <div className="pd-metric-label">待你处理</div>
              <div className="pd-metric-val" style={{ color: needsTasks.length ? "var(--pd-crimson)" : undefined }}>
                {needsTasks.length}
              </div>
            </div>
            <div className="pd-metric-cell">
              <div className="pd-metric-label">可开工</div>
              <div className="pd-metric-val">{readyTasks.length}</div>
            </div>
            <div className="pd-metric-cell">
              <div className="pd-metric-label">等待前置</div>
              <div className="pd-metric-val" style={{ color: blockedTasks.length ? "var(--pd-ochre)" : undefined }}>
                {blockedTasks.length}
              </div>
            </div>
            <div className="pd-metric-cell">
              <div className="pd-metric-label">已完成</div>
              <div className="pd-metric-val" style={{ color: "var(--pd-sage)" }}>{doneCount}</div>
            </div>
          </div>

          {/* Co-editable Overview directly on archival paper */}
          <section className="space-y-3">
            <div className="pd-section-head !mb-0">
              <span className="pd-section-label">项目总览</span>
              {!editing && (
                <button type="button" onClick={() => setEditing(true)} className="pd-link-btn">
                  {t("Edit")}
                </button>
              )}
            </div>

            {editing ? (
              <div className="space-y-3">
                <textarea
                  rows={8}
                  value={descDraft}
                  onChange={e => setDescDraft(e.target.value)}
                  placeholder="支持 Markdown 与 [[双链]]：记录项目背景、关键结论、阶段里程碑…"
                  className="pd-textarea text-[14.5px] leading-relaxed"
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void saveDescription()}
                    className="pd-btn pd-btn-primary pd-btn-sm"
                  >
                    {busy ? "保存中…" : "保存主页"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDescDraft(project.description ?? "");
                      setEditing(false);
                    }}
                    className="pd-btn pd-btn-ghost pd-btn-sm"
                  >
                    {t("Cancel")}
                  </button>
                </div>
              </div>
            ) : project.description?.trim() ? (
              <div
                className="pd-markdown"
                onClick={e => {
                  const link = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-note]");
                  if (!link) return;
                  e.preventDefault();
                  const target = link.dataset.note;
                  if (target) {
                    onPullRef({ kind: "note", id: target, title: link.textContent ?? target }, `${project.title} · 主页`);
                  }
                }}
                dangerouslySetInnerHTML={{ __html: renderMarkdown(project.description) }}
              />
            ) : (
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="w-full py-4 text-left text-[14px] text-[var(--pd-ink-4)] hover:text-[var(--pd-ink-2)] transition-colors"
              >
                点击这里写下项目背景、阶段目标或关键双链…
              </button>
            )}
          </section>

          {/* Live Task Groups */}
          <section className="pt-6 border-t border-[var(--pd-edge)] space-y-5">
            <div className="pd-section-head !mb-0">
              <h2 className="pd-section-label">项目进展与任务</h2>
              <button type="button" onClick={onOpenCmd} className="pd-link-btn">
                <Plus size={12} strokeWidth={1.7} />
                <span>拿资料或建任务</span>
              </button>
            </div>

            {openTasks.length === 0 ? (
              <p className="text-[13px] text-[var(--pd-ink-3)]">当前项目下没有未完成任务。</p>
            ) : (
              <div className="space-y-5">
                {needsTasks.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11.5px] font-semibold text-[var(--pd-crimson)] mb-1">
                      待你处理 · {needsTasks.length}
                    </div>
                    {needsTasks.map(task => renderTaskRow(task, "needs"))}
                  </div>
                )}

                {readyTasks.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11.5px] font-semibold text-[var(--pd-ink-3)] mb-1">
                      可开工 · {readyTasks.length}
                    </div>
                    {readyTasks.slice(0, 8).map(task => renderTaskRow(task))}
                  </div>
                )}

                {blockedTasks.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11.5px] font-semibold text-[var(--pd-ochre)] mb-1">
                      等待前置 · {blockedTasks.length}
                    </div>
                    {blockedTasks.slice(0, 6).map(task => renderTaskRow(task, "blocked"))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Referenced Knowledge */}
          {referencedNotes.length > 0 && (
            <section className="pt-6 border-t border-[var(--pd-edge)] space-y-2.5">
              <div className="pd-section-label">
                关联知识 <span className="pd-mono font-normal text-[var(--pd-ink-4)] ml-1">{referencedNotes.length}</span>
              </div>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-1">
                {referencedNotes.map(note => (
                  <button
                    key={note.id}
                    type="button"
                    onClick={() => onPullRef({ kind: "note", id: note.id, title: note.title }, `${project.title} · 主页`)}
                    className="flex items-center justify-between gap-2 rounded-[9px] px-2.5 py-2 text-left text-[13px] text-[var(--pd-ink)] hover:bg-[var(--pd-hover)] transition-colors"
                  >
                    <span className="inline-flex items-center gap-2 min-w-0 truncate">
                      <BookOpen size={14} strokeWidth={1.6} className="shrink-0 text-[var(--pd-accent)]" />
                      <span className="truncate">{note.title}</span>
                    </span>
                    <ArrowRight size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-4)]" />
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="pd-back space-y-6">
          <div className="space-y-1">
            <div className="text-[11.5px] font-medium text-[var(--pd-ink-3)]">纸张背面 · 项目元信息</div>
            <h2 className="pd-sheet-title">{project.title}</h2>
          </div>
          <dl className="divide-y divide-[var(--pd-edge)] border-y border-[var(--pd-edge)] text-[13px]">
            <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
              <dt className="text-[var(--pd-ink-3)]">ID</dt>
              <dd className="m-0 pd-mono text-[12px]">{project.id}</dd>
            </div>
            <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
              <dt className="text-[var(--pd-ink-3)]">状态</dt>
              <dd className="m-0">{project.status}</dd>
            </div>
            {project.default_target && (
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">默认执行者</dt>
                <dd className="m-0 pd-mono text-[12px]">{project.default_target}</dd>
              </div>
            )}
            {project.workdir && (
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">工作目录</dt>
                <dd className="m-0 pd-mono text-[12px] break-all">{project.workdir}</dd>
              </div>
            )}
            {project.tags?.length ? (
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">标签</dt>
                <dd className="m-0 flex flex-wrap gap-1.5">
                  {project.tags.map(tag => (
                    <span key={tag} className="pd-tag">
                      #{tag}
                    </span>
                  ))}
                </dd>
              </div>
            ) : null}
          </dl>
        </div>
      )}
    </div>
  );
}
