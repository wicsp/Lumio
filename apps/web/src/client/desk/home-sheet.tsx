import { useEffect, useMemo, useState } from "react";
import type { WorkProject, WorkTask } from "@lumio/schema";
import { ArrowRight, BookOpen, Lock, Play, Sparkles } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { dispatchCommand, projectDescriptionCommand, workPatchCommand } from "../commands.ts";
import { dueLabel } from "../format.ts";
import { t } from "../i18n.ts";
import { turnGroup, turnText } from "../turn.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import type { PaperRef } from "./state.ts";

export function HomeSheet({
  project,
  tasks,
  session,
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

  useEffect(() => {
    setGoalDraft(project.goal ?? "");
    setDescDraft(project.description ?? "");
  }, [project.id, project.revision, project.goal, project.description]);

  const projectTasks = useMemo(
    () => tasks.filter(task => task.project === project.id),
    [tasks, project.id],
  );
  const openTasks = useMemo(() => projectTasks.filter(t => t.outcome === "open"), [projectTasks]);
  const doneCount = useMemo(() => projectTasks.filter(t => t.outcome === "done").length, [projectTasks]);

  const needsTasks = useMemo(
    () => openTasks.filter(t => turnGroup(t) === "needs" && !(t.blocked_by?.length)),
    [openTasks],
  );
  const blockedTasks = useMemo(
    () => openTasks.filter(t => Boolean(t.blocked_by?.length)),
    [openTasks],
  );
  const readyTasks = useMemo(
    () => openTasks.filter(t => turnGroup(t) !== "needs" && !(t.blocked_by?.length)),
    [openTasks],
  );

  // Collect unique referenced knowledge notes across project tasks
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
        className="flex items-center justify-between gap-2 rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-3 py-2.5 hover:border-[var(--pd-edge-strong)] transition-colors"
      >
        <button
          type="button"
          onClick={() => onPullRef({ kind: "task", id: task.id, title: task.title }, `${project.title} · 主页`)}
          className="min-w-0 flex-1 text-left"
        >
          <div className="truncate text-[13.5px] font-medium text-[var(--pd-ink)]">{task.title}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--pd-ink-3)]">
            <span>{turnText(task)}</span>
            {due && (
              <span className={due.overdue ? "text-[var(--pd-crimson)] font-medium" : ""}>
                {due.text}
              </span>
            )}
            {badge === "blocked" && task.blocked_by?.length ? (
              <span className="inline-flex items-center gap-1 text-[var(--pd-ochre)]">
                <Lock className="h-3 w-3" />
                等待 {task.blocked_by.length} 项前置
              </span>
            ) : null}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {badge === "needs" && (
            <span className="rounded px-1.5 py-0.5 text-[10.5px] font-semibold bg-[var(--pd-crimson-soft)] text-[var(--pd-crimson)]">
              待处理
            </span>
          )}
          {canDelegate && (
            <button
              type="button"
              disabled={delegatingId === task.id}
              onClick={() => void quickDelegate(task)}
              title={`委托给 ${task.next_target!.target}`}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--pd-accent-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--pd-accent)] hover:bg-[var(--pd-accent)] hover:text-[var(--pd-paper)] transition-colors disabled:opacity-45"
            >
              <Play className="h-3 w-3" />
              {delegatingId === task.id ? "派出中…" : "委托"}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="pd-pane-content" data-pd-loaded={flipped ? undefined : project.id}>
      <div className="pd-paper-actions">
        {!flipped && (
          <button
            type="button"
            onClick={() => setEditing(v => !v)}
            className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)] transition-colors"
          >
            {editing ? t("Cancel") : "编辑主页"}
          </button>
        )}
        <button
          type="button"
          onClick={() => setFlipped(v => !v)}
          className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)] transition-colors"
        >
          {flipped ? "正面" : "翻面"}
        </button>
        {canPutAway && onPutAway && (
          <button
            type="button"
            onClick={onPutAway}
            title="收离桌面（随时可从 00 状态卡重新打开）"
            className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)] transition-colors"
          >
            收离桌面
          </button>
        )}
      </div>

      {!flipped ? (
        <div className="pd-front space-y-6">
          {/* Header */}
          <div>
            <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--pd-ink-3)] mb-2">
              <span className="rounded px-1.5 py-0.5 font-semibold text-[11px] bg-[var(--pd-accent-soft)] text-[var(--pd-accent)]">
                Home · 项目主页
              </span>
              <span>你和助手共同维护的项目总览</span>
            </div>

            <h1 className="pd-serif text-[25px] font-bold leading-snug text-[var(--pd-ink)] mb-1.5">
              {project.title}
            </h1>

            <textarea
              rows={1}
              value={goalDraft}
              onChange={e => setGoalDraft(e.target.value)}
              onBlur={() => void saveGoal()}
              placeholder="用一句话写清这个项目的核心目标…"
              className="pd-goal-input !mb-0"
            />
          </div>

          {error && (
            <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
              {error}
            </p>
          )}

          {/* Compact Progress Strip */}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(112px,1fr))] gap-2.5">
            <div className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--pd-ink-3)]">待你处理</div>
              <div className={`mt-0.5 text-lg font-semibold ${needsTasks.length ? "text-[var(--pd-crimson)]" : "text-[var(--pd-ink)]"}`}>
                {needsTasks.length}
              </div>
            </div>
            <div className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--pd-ink-3)]">可开工</div>
              <div className="mt-0.5 text-lg font-semibold text-[var(--pd-ink)]">{readyTasks.length}</div>
            </div>
            <div className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--pd-ink-3)]">等待前置</div>
              <div className={`mt-0.5 text-lg font-semibold ${blockedTasks.length ? "text-[var(--pd-ochre)]" : "text-[var(--pd-ink)]"}`}>
                {blockedTasks.length}
              </div>
            </div>
            <div className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--pd-ink-3)]">已完成</div>
              <div className="mt-0.5 text-lg font-semibold text-[var(--pd-sage)]">{doneCount}</div>
            </div>
          </div>

          {/* Co-editable Living Overview (Project.description) */}
          <section className="rounded-2xl border border-[var(--pd-edge)] bg-[var(--pd-summary)] p-5">
            <div className="flex items-center justify-between gap-2 mb-3">
              <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-[var(--pd-ink-3)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--pd-accent)]" />
                项目总览与当前脉络
              </span>
              {!editing && (
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="text-[11.5px] text-[var(--pd-accent)] hover:underline"
                >
                  点击编辑
                </button>
              )}
            </div>

            {editing ? (
              <div className="space-y-3">
                <textarea
                  rows={8}
                  value={descDraft}
                  onChange={e => setDescDraft(e.target.value)}
                  placeholder="支持 Markdown 与 [[双链]]：记录项目背景、关键结论、阶段里程碑或待探索方向…"
                  className="w-full rounded-xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] p-3.5 text-[14px] leading-relaxed text-[var(--pd-ink)] focus:outline-none"
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void saveDescription()}
                    className="rounded-lg bg-[var(--pd-ink)] px-4 py-1.5 text-xs font-medium text-[var(--pd-paper)] disabled:opacity-45"
                  >
                    {busy ? "保存中…" : "保存主页"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDescDraft(project.description ?? "");
                      setEditing(false);
                    }}
                    className="rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-3 py-1.5 text-xs text-[var(--pd-ink-2)]"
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
                className="w-full rounded-xl border border-dashed border-[var(--pd-edge-strong)] bg-[var(--pd-paper)]/60 px-4 py-5 text-left text-[13px] leading-relaxed text-[var(--pd-ink-3)] hover:bg-[var(--pd-paper)] hover:text-[var(--pd-ink-2)] transition-colors"
              >
                还没有写项目主页。点击这里记下项目背景、阶段目标或关键双链，也可以在底部对讲条里让助手帮你起草。
              </button>
            )}
          </section>

          {/* Live Task Groups */}
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold tracking-wider text-[var(--pd-ink-3)]">
                项目进展与任务（点击拉到右侧查看）
              </h2>
              <button
                type="button"
                onClick={onOpenCmd}
                className="text-xs text-[var(--pd-accent)] hover:underline"
              >
                + 拿资料或建任务
              </button>
            </div>

            {openTasks.length === 0 ? (
              <p className="text-xs text-[var(--pd-ink-3)] py-1">当前项目下没有未完成任务。</p>
            ) : (
              <div className="space-y-4">
                {needsTasks.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-[var(--pd-crimson)]">
                      待你处理（{needsTasks.length}）
                    </div>
                    {needsTasks.map(task => renderTaskRow(task, "needs"))}
                  </div>
                )}

                {readyTasks.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-[var(--pd-ink-3)]">
                      可开工（{readyTasks.length}）
                    </div>
                    {readyTasks.slice(0, 8).map(task => renderTaskRow(task))}
                  </div>
                )}

                {blockedTasks.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-[var(--pd-ochre)]">
                      等待前置（{blockedTasks.length}）
                    </div>
                    {blockedTasks.slice(0, 6).map(task => renderTaskRow(task, "blocked"))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Referenced Knowledge Map */}
          {referencedNotes.length > 0 && (
            <section className="pt-4 border-t border-dashed border-[var(--pd-edge)] space-y-2.5">
              <div className="text-xs font-semibold tracking-wider text-[var(--pd-ink-3)]">
                项目关联知识（{referencedNotes.length}）
              </div>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-2">
                {referencedNotes.map(note => (
                  <button
                    key={note.id}
                    type="button"
                    onClick={() => onPullRef({ kind: "note", id: note.id, title: note.title }, `${project.title} · 主页`)}
                    className="flex items-center justify-between gap-2 rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] px-3 py-2 text-left text-[12.5px] text-[var(--pd-ink)] hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                      <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--pd-accent)]" />
                      <span className="truncate">{note.title}</span>
                    </span>
                    <ArrowRight className="h-3 w-3 shrink-0 text-[var(--pd-ink-3)]" />
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="pd-back space-y-5">
          <div className="text-[11.5px] text-[var(--pd-ink-3)]">纸张背面 · 项目元信息</div>
          <h2 className="pd-serif text-[20px] font-bold text-[var(--pd-ink)]">{project.title}</h2>
          <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-y-2.5 text-[13px]">
            <dt className="text-[var(--pd-ink-3)]">ID</dt>
            <dd className="m-0 pd-mono text-xs">{project.id}</dd>
            <dt className="text-[var(--pd-ink-3)]">状态</dt>
            <dd className="m-0">{project.status}</dd>
            {project.default_target && (
              <>
                <dt className="text-[var(--pd-ink-3)]">默认执行者</dt>
                <dd className="m-0 pd-mono text-xs">{project.default_target}</dd>
              </>
            )}
            {project.workdir && (
              <>
                <dt className="text-[var(--pd-ink-3)]">工作目录</dt>
                <dd className="m-0 pd-mono text-xs break-all">{project.workdir}</dd>
              </>
            )}
            {project.tags?.length ? (
              <>
                <dt className="text-[var(--pd-ink-3)]">标签</dt>
                <dd className="m-0 flex flex-wrap gap-1.5">
                  {project.tags.map(tag => (
                    <span key={tag} className="rounded-full bg-[var(--pd-paper)] border border-[var(--pd-edge)] px-2 py-0.5 text-[11px]">
                      #{tag}
                    </span>
                  ))}
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      )}
    </div>
  );
}
