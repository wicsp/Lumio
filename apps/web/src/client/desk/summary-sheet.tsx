import { useState, type FormEvent } from "react";
import type { WorkTask } from "@lumio/schema";
import { Plus } from "lucide-react";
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
  session,
  onFocusPaper,
  onPullPaper,
  onOpenCmd,
  onRefresh,
  onSpeak,
}: {
  desk: DeskModel;
  deskIndex: number;
  tasks: readonly WorkTask[];
  session: Session;
  onFocusPaper(paper: PaperRef): void;
  onPullPaper(paper: PaperRef, sourceTitle: string): void;
  onOpenCmd(): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const [goalDraft, setGoalDraft] = useState(desk.project?.goal ?? "");
  const [savingGoal, setSavingGoal] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [creatingTask, setCreatingTask] = useState(false);
  const [error, setError] = useState("");

  const deskTasks = desk.project
    ? tasks.filter(task => task.project === desk.project!.id && task.outcome === "open")
    : tasks.filter(task => !task.project && task.outcome === "open");

  const needsTasks = deskTasks.filter(task => turnGroup(task) === "needs");
  const openTasks = deskTasks.filter(task => turnGroup(task) !== "needs");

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
      <div className="text-[11.5px] tracking-wide text-[var(--pd-ink-3)] mb-2">
        00 · 封面 Note
      </div>
      <h1 className="font-[var(--pd-serif)] text-[20px] font-bold leading-snug text-[var(--pd-ink)] mb-2">
        {deskNum} · {desk.name}
      </h1>

      {desk.project ? (
        <textarea
          rows={2}
          value={goalDraft}
          onChange={e => setGoalDraft(e.target.value)}
          onBlur={() => void saveGoal()}
          placeholder="写下这张桌子的目标或当前重点…"
          className="w-full resize-none rounded-md px-1.5 py-1 -mx-1.5 text-[13px] leading-relaxed text-[var(--pd-ink-2)] hover:bg-[var(--pd-paper)] focus:bg-[var(--pd-paper)] focus:outline-none mb-5"
        />
      ) : (
        <p className="text-[13px] leading-relaxed text-[var(--pd-ink-3)] mb-5">
          自由工作桌：放未归属项目的灵感、论文笔记与临时任务。
        </p>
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
                className="w-full flex items-center justify-between gap-2 rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-2 text-left text-[13px] hover:border-[var(--pd-edge-strong)] transition-colors"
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
                  className="w-full flex items-start justify-between gap-2 rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-2 text-left hover:border-[var(--pd-edge-strong)] transition-colors"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--pd-ink)]">{task.title}</div>
                    <div className="text-[11px] text-[var(--pd-ink-3)] mt-0.5">{turnText(task)}</div>
                  </div>
                  {needs ? (
                    <span className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-semibold bg-[var(--pd-crimson-soft)] text-[var(--pd-crimson)]">
                      待拍板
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
