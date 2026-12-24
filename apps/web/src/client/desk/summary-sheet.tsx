import { ReadingShelf } from "./reading-shelf.tsx";
import { useEffect, useState, type FormEvent } from "react";
import type { DeskBrief, WorkTask } from "@lumio/schema";
import { ArrowRight, Home, Plus, RefreshCw, Sparkles } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { taskCreateCommand, workPatchCommand } from "../commands.ts";
import { dueLabel } from "../format.ts";
import { t } from "../i18n.ts";
import { turnGroup, turnText } from "../turn.ts";
import { MAX_PRIMARY_DOCS, paperKey, type DeskModel, type PaperRef } from "./state.ts";

export function SummarySheet({
  desk,
  deskIndex,
  tasks,
  runningJobCount,
  briefVersion,
  session,
  onFocusPaper,
  onOpenHome,
  onPullPaper,
  onOpenCmd,
  onRefresh,
  onSpeak,
}: {
  desk: DeskModel;
  deskIndex: number;
  tasks: readonly WorkTask[];
  runningJobCount?: number;
  briefVersion: string;
  session: Session;
  onFocusPaper(paper: PaperRef): void;
  onOpenHome?(): void;
  onPullPaper(paper: PaperRef, sourceTitle: string): void;
  onOpenCmd(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const [goalDraft, setGoalDraft] = useState(desk.project?.goal ?? "");
  const [savingGoal, setSavingGoal] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [creatingTask, setCreatingTask] = useState(false);
  const [brief, setBrief] = useState<DeskBrief>();
  const [refreshingBrief, setRefreshingBrief] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setGoalDraft(desk.project?.goal ?? "");
  }, [desk.project?.id, desk.project?.goal]);

  useEffect(() => {
    let active = true;
    void session.client.deskBrief(desk.id).then(res => {
      if (active) setBrief(res);
    }).catch(() => {});
    return () => { active = false; };
  }, [desk.id, session, briefVersion]);

  async function refreshBrief() {
    if (refreshingBrief) return;
    setRefreshingBrief(true);
    try {
      const updated = await session.client.refreshDeskBrief(desk.id);
      setBrief(updated);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setRefreshingBrief(false);
    }
  }

  const deskTasks = desk.project
    ? tasks.filter(task => task.project === desk.project!.id && task.outcome === "open")
    : tasks.filter(task => !task.project && task.outcome === "open");

  const needsTasks = deskTasks.filter(task => turnGroup(task) === "needs" && !(task.blocked_by?.length));
  const blockedTasks = deskTasks.filter(task => Boolean(task.blocked_by?.length));
  const openTasks = deskTasks.filter(task => turnGroup(task) !== "needs" || Boolean(task.blocked_by?.length));
  const hasHomeOpen = Boolean(desk.project && desk.primaryDocs.some(d => d.kind === "home" && d.id === desk.project!.id));

  async function saveGoal() {
    if (!desk.project || savingGoal) return;
    const trimmed = goalDraft.trim();
    if (trimmed === (desk.project.goal ?? "")) return;
    setSavingGoal(true);
    setError("");
    try {
      const cmd = workPatchCommand(desk.project, { goal: trimmed });
      if (cmd) {
        await session.client.workCommand(cmd);
        onRefresh();
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSavingGoal(false);
    }
  }

  async function createTask(event: FormEvent) {
    event.preventDefault();
    const title = newTaskTitle.trim();
    if (!title || creatingTask) return;
    setCreatingTask(true);
    setError("");
    try {
      const result = await session.client.workCommand(
        taskCreateCommand({ title, description: "", project: desk.project?.id }),
      );
      setNewTaskTitle("");
      onRefresh();
      if (result.kind === "task") {
        onSpeak(`已在「${desk.name}」新建任务《${result.task.title}》。`);
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreatingTask(false);
    }
  }

  const deskNum = String(deskIndex + 1).padStart(2, "0");

  return (
    <div className="pd-front space-y-6">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--pd-ink-3)]">
          <span className="pd-mono font-medium">00 · 状态卡</span>
          {runningJobCount ? (
            <span className="pd-tag is-sage">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--pd-sage)] animate-pulse" />
              {runningJobCount} 运行中
            </span>
          ) : null}
        </div>
        <h1 className="pd-sheet-title">
          <span className="pd-mono text-[15px] font-medium text-[var(--pd-ink-3)] mr-1.5">{deskNum}</span>
          {desk.name}
        </h1>

        {desk.project ? (
          <textarea
            rows={2}
            value={goalDraft}
            onChange={e => setGoalDraft(e.target.value)}
            onBlur={() => void saveGoal()}
            placeholder="写下这张桌子的目标或当前重点…"
            className="pd-goal-input !mb-0"
          />
        ) : (
          <p className="text-[13px] leading-relaxed text-[var(--pd-ink-3)]">
            随时拿起一篇笔记，或新建主题集中探索一个问题。
          </p>
        )}
      </div>

      <ReadingShelf session={session} desk={desk.id} sources={desk.primaryDocs.map(p => p.id)} open={id => onPullPaper({ kind: "note", id }, "后台精读")} />

      {/* Home Entry + Concise Status Counts */}
      {(desk.project && onOpenHome) || needsTasks.length > 0 || blockedTasks.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {desk.project && onOpenHome && (
            <button
              type="button"
              onClick={onOpenHome}
              className={`pd-btn pd-btn-sm ${hasHomeOpen ? "border-[var(--pd-accent-line)] bg-[var(--pd-accent-soft)] text-[var(--pd-accent)]" : ""}`}
            >
              <Home size={13} strokeWidth={1.6} />
              <span>{hasHomeOpen ? "聚焦项目主页" : "打开项目主页"}</span>
            </button>
          )}
          {needsTasks.length > 0 && (
            <span className="pd-tag is-crimson">待处理 {needsTasks.length}</span>
          )}
          {blockedTasks.length > 0 && (
            <span className="pd-tag is-ochre">受阻 {blockedTasks.length}</span>
          )}
        </div>
      ) : null}

      {/* Editorial Working Memory Strip */}
      {brief && (
        <section className="pd-callout is-accent space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--pd-accent)]">
              <Sparkles size={12} strokeWidth={1.7} />
              工作记忆 · {brief.evaluator === "model" ? "模型摘要" : "实时汇总"}
            </span>
            <button
              type="button"
              disabled={refreshingBrief}
              onClick={() => void refreshBrief()}
              title="刷新本桌工作记忆"
              className="pd-link-btn !text-[11.5px] !text-[var(--pd-ink-3)] hover:!text-[var(--pd-ink)]"
            >
              <RefreshCw size={11.5} strokeWidth={1.6} className={refreshingBrief ? "animate-spin" : ""} />
              <span>刷新</span>
            </button>
          </div>
          <p className="text-[12.5px] leading-relaxed text-[var(--pd-ink)]">{brief.summary}</p>
          {brief.recent_changes && (
            <p className="text-[12px] leading-relaxed text-[var(--pd-ink-2)]">{brief.recent_changes}</p>
          )}
          {brief.suggested_next && (
            <p className="text-[12px] font-medium text-[var(--pd-sage)]">→ {brief.suggested_next}</p>
          )}
        </section>
      )}

      {error && (
        <p role="alert" className="pd-alert">
          {error}
        </p>
      )}

      {/* Open Primary Docs */}
      <section className="pt-5 border-t border-[var(--pd-edge)]">
        <div className="pd-section-head">
          <span className="pd-section-label">
            桌面文档 <span className="pd-mono font-normal text-[var(--pd-ink-4)] ml-1">{desk.primaryDocs.length}/{MAX_PRIMARY_DOCS}</span>
          </span>
          <button
            type="button"
            onClick={onOpenCmd}
            className="pd-link-btn"
          >
            <Plus size={12} strokeWidth={1.7} />
            <span>拿上桌</span>
          </button>
        </div>
        {desk.primaryDocs.length === 0 ? (
          <button
            type="button"
            onClick={onOpenCmd}
            className="pd-sum-item text-[var(--pd-ink-3)]"
          >
            <span className="text-[12.5px]">按 ⌘K 拿一篇笔记或任务上桌…</span>
            <ArrowRight size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-4)]" />
          </button>
        ) : (
          <div className="space-y-0.5">
            {desk.primaryDocs.map((doc, idx) => (
              <button
                key={paperKey(doc)}
                type="button"
                onClick={() => onFocusPaper(doc)}
                className="pd-sum-item group"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span className="pd-mono text-[11px] text-[var(--pd-ink-4)] shrink-0">0{idx + 1}</span>
                  <span className="truncate font-medium text-[var(--pd-ink)]">{doc.title ?? doc.id}</span>
                </span>
                <ArrowRight size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-4)] opacity-60 group-hover:opacity-100 transition-opacity" />
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Real Desk Tasks */}
      <section className="pt-5 border-t border-[var(--pd-edge)] space-y-3">
        <div className="pd-section-head !mb-0">
          <span className="pd-section-label">
            本桌待办 <span className="pd-mono font-normal text-[var(--pd-ink-4)] ml-1">{deskTasks.length}</span>
          </span>
        </div>

        <form onSubmit={e => void createTask(e)} className="flex items-center gap-1.5">
          <input
            value={newTaskTitle}
            onChange={e => setNewTaskTitle(e.target.value)}
            placeholder="快速添加待办…"
            disabled={creatingTask}
            className="pd-input h-8 text-[13px] rounded-[9px]"
          />
          <button
            type="submit"
            disabled={creatingTask || !newTaskTitle.trim()}
            aria-label={t("New task")}
            className="pd-btn h-8 w-8 !p-0 shrink-0"
          >
            <Plus size={14} strokeWidth={1.6} />
          </button>
        </form>

        {deskTasks.length === 0 ? (
          <p className="text-[12.5px] text-[var(--pd-ink-3)] py-1">{t("Your to-do list is clear.")}</p>
        ) : (
          <div className="space-y-0.5">
            {[...needsTasks, ...openTasks].slice(0, 10).map(task => {
              const due = dueLabel(task.due);
              const needs = turnGroup(task) === "needs";
              return (
                <button
                  key={task.id}
                  type="button"
                  onClick={() => onPullPaper({ kind: "task", id: task.id, title: task.title }, `${desk.name} · 状态卡`)}
                  className="pd-sum-item items-start"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--pd-ink)]">{task.title}</div>
                    <div className="text-[11.5px] text-[var(--pd-ink-3)] mt-0.5">{turnText(task)}</div>
                  </div>
                  {needs ? (
                    <span className="pd-tag is-crimson shrink-0">待决定</span>
                  ) : task.blocked_by?.length ? (
                    <span className="pd-tag is-ochre shrink-0">受阻 {task.blocked_by.length}</span>
                  ) : due ? (
                    <span className={`shrink-0 text-[11.5px] pd-mono ${due.overdue ? "text-[var(--pd-crimson)] font-medium" : "text-[var(--pd-ink-3)]"}`}>
                      {due.text}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
