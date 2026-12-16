import { ReadingShelf } from "./reading-shelf.tsx";
import { useEffect, useState, type FormEvent } from "react";
import type { DeskBrief, WorkTask } from "@lumio/schema";
import { Home, Plus, RefreshCw, Sparkles } from "lucide-react";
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
    <div className="pd-front">
      <div className="flex items-center justify-between gap-2 text-[11.5px] tracking-wide text-[var(--pd-ink-3)] mb-2">
        <span>00 · 状态卡</span>
        {runningJobCount ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--pd-sage-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--pd-sage)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--pd-sage)] animate-pulse" />
            {runningJobCount} 运行中
          </span>
        ) : null}
      </div>
      <h1 className="pd-serif text-[21px] font-bold leading-snug text-[var(--pd-ink)] mb-1.5">
        {deskNum} · {desk.name}
      </h1>

      {desk.project ? (
        <textarea
          rows={2}
          value={goalDraft}
          onChange={e => setGoalDraft(e.target.value)}
          onBlur={() => void saveGoal()}
          placeholder="写下这张桌子的目标或当前重点…"
          className="pd-goal-input"
        />
      ) : (
        <p className="text-[13px] leading-relaxed text-[var(--pd-ink-3)] mb-4">
          随时拿起一篇笔记，或新建主题集中探索一个问题。
        </p>
      )}

      <ReadingShelf session={session} desk={desk.id} sources={desk.primaryDocs.map(p=>p.id)} open={id => onPullPaper({kind:"note",id},"后台精读")} />
      {/* Status Tokens + Home Entry */}
      <div className="flex flex-wrap items-center gap-1.5 mb-5">
        {desk.project && onOpenHome && (
          <button
            type="button"
            onClick={onOpenHome}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
              hasHomeOpen
                ? "border-[var(--pd-accent)]/30 bg-[var(--pd-accent-soft)] text-[var(--pd-accent)]"
                : "border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] text-[var(--pd-ink)] hover:border-[var(--pd-accent)]"
            }`}
          >
            <Home className="h-3.5 w-3.5" />
            {hasHomeOpen ? "聚焦项目主页" : "打开项目主页"}
          </button>
        )}
        {needsTasks.length > 0 && (
          <span className="rounded-lg bg-[var(--pd-crimson-soft)] px-2 py-1 text-[11px] font-medium text-[var(--pd-crimson)]">
            待拍板 {needsTasks.length}
          </span>
        )}
        {blockedTasks.length > 0 && (
          <span className="rounded-lg bg-[var(--pd-ochre-soft)] px-2 py-1 text-[11px] font-medium text-[var(--pd-ochre)]">
            受阻 {blockedTasks.length}
          </span>
        )}
      </div>

      {/* L2 Dynamic Working Memory Card ("上次停在这里") */}
      {brief && (
        <div className="mb-5 rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--pd-accent)]">
              <Sparkles className="h-3 w-3" />
              工作记忆 · {brief.evaluator === "model" ? "小模型摘要" : "实时汇总"}
            </span>
            <button
              type="button"
              disabled={refreshingBrief}
              onClick={() => void refreshBrief()}
              title="用轻量摘要模型刷新本桌工作记忆"
              className="inline-flex items-center gap-1 text-[11px] text-[var(--pd-ink-3)] hover:text-[var(--pd-ink)] disabled:opacity-45"
            >
              <RefreshCw className={`h-3 w-3 ${refreshingBrief ? "animate-spin" : ""}`} />
              刷新
            </button>
          </div>
          <p className="text-[12px] leading-relaxed text-[var(--pd-ink)]">{brief.summary}</p>
          {brief.recent_changes && (
            <p className="text-[11.5px] leading-relaxed text-[var(--pd-ink-2)]">{brief.recent_changes}</p>
          )}
          {brief.suggested_next && (
            <p className="text-[11.5px] font-medium text-[var(--pd-sage)]">→ {brief.suggested_next}</p>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="mb-4 rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
          {error}
        </p>
      )}

      {/* Open Primary Docs */}
      <div className="mb-5 pb-4 border-b border-dashed border-[var(--pd-edge)]">
        <div className="flex items-center justify-between mb-2.5">
          <span className="text-[11px] font-semibold tracking-wider text-[var(--pd-ink-3)]">
            本桌主文档（{desk.primaryDocs.length} / {MAX_PRIMARY_DOCS}）
          </span>
          <button
            type="button"
            onClick={onOpenCmd}
            className="text-[11.5px] text-[var(--pd-accent)] hover:underline"
          >
            + 拿上桌
          </button>
        </div>
        {desk.primaryDocs.length === 0 ? (
          <button
            type="button"
            onClick={onOpenCmd}
            className="w-full rounded-lg border border-dashed border-[var(--pd-edge-strong)] px-3 py-3 text-left text-xs text-[var(--pd-ink-3)] hover:bg-[var(--pd-paper)] hover:text-[var(--pd-ink)] transition-colors"
          >
            桌面还是空的，按 ⌘K 拿一篇笔记或任务上来…
          </button>
        ) : (
          <div className="space-y-1.5">
            {desk.primaryDocs.map((doc, idx) => (
              <button
                key={paperKey(doc)}
                type="button"
                onClick={() => onFocusPaper(doc)}
                className="pd-sum-item"
              >
                <span className="truncate font-medium text-[var(--pd-ink)]">
                  0{idx + 1} · {doc.title ?? doc.id}
                </span>
                <span className="shrink-0 text-[11px] text-[var(--pd-ink-3)]">展开 →</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Real Desk Tasks */}
      <div>
        <div className="text-[11px] font-semibold tracking-wider text-[var(--pd-ink-3)] mb-2.5">
          本桌待办（{deskTasks.length}）
        </div>

        <form onSubmit={e => void createTask(e)} className="flex items-center gap-1.5 mb-3">
          <input
            value={newTaskTitle}
            onChange={e => setNewTaskTitle(e.target.value)}
            placeholder="快速加一条待办…"
            disabled={creatingTask}
            className="flex-1 min-w-0 rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-1.5 text-[12.5px] text-[var(--pd-ink)] placeholder:text-[var(--pd-ink-3)] focus:border-[var(--pd-edge-strong)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={creatingTask || !newTaskTitle.trim()}
            aria-label={t("New task")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] text-[var(--pd-ink-2)] hover:text-[var(--pd-ink)] disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </form>

        {deskTasks.length === 0 ? (
          <p className="text-xs text-[var(--pd-ink-3)] py-1">{t("Your to-do list is clear.")}</p>
        ) : (
          <div className="space-y-1.5">
            {[...needsTasks, ...openTasks].slice(0, 10).map(task => {
              const due = dueLabel(task.due);
              const needs = turnGroup(task) === "needs";
              return (
                <button
                  key={task.id}
                  type="button"
                  onClick={() => onPullPaper({ kind: "task", id: task.id, title: task.title }, `${desk.name} · 封面`)}
                  className="pd-sum-item items-start"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--pd-ink)]">{task.title}</div>
                    <div className="text-[11px] text-[var(--pd-ink-3)] mt-0.5">{turnText(task)}</div>
                  </div>
                  {needs ? (
                    <span className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-semibold bg-[var(--pd-crimson-soft)] text-[var(--pd-crimson)]">
                      待拍板
                    </span>
                  ) : task.blocked_by?.length ? (
                    <span className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)]">
                      受阻 {task.blocked_by.length}
                    </span>
                  ) : due ? (
                    <span className={`shrink-0 text-[11px] ${due.overdue ? "text-[var(--pd-crimson)] font-medium" : "text-[var(--pd-ink-3)]"}`}>
                      {due.text}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
