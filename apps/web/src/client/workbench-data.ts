import type { ExecutionOverviewItem, Notice, WorkTask } from "@lumio/schema";
import { settled, type AttentionSnapshot, type LiveSnapshot } from "./live-data.ts";
import { t } from "./i18n.ts";
import { isBlocked, matchesDecision } from "./turn.ts";

/** 规则判为重要的（需要你回答、验收、处理失败、待批准）已经在「需要你处理」里，这里不重复。 */
export function pendingNotices(notices: readonly Notice[]): Notice[] {
  return notices.filter(notice => !notice.read && notice.level !== "silent" && !(notice.level === "important" && notice.graded.by === "rule"));
}

export function visibleDecisions(snapshot: AttentionSnapshot, tasks: WorkTask[] | undefined) {
  const actionable = new Map(tasks?.filter(task => task.outcome === "open" && !isBlocked(task)).map(task => [task.id, task]));
  return {
    approvals: (settled(snapshot.proposals) ?? []).filter(proposal => {
      if (proposal.operation.op !== "work.command") return true;
      const { args } = proposal.operation.args.operation;
      if (!("task" in args)) return true;
      const task = actionable.get(args.task);
      return task !== undefined && (args.expected_revision === undefined || args.expected_revision === task.revision);
    }),
    rounds: (settled(snapshot.attention) ?? []).filter(item => {
      const task = actionable.get(item.task);
      return task !== undefined && matchesDecision(item, task);
    }),
    liveRequests: (settled(snapshot.jobAttention) ?? []).filter(item => {
      if (item.task === null) return true;
      const turn = actionable.get(item.task)?.turn;
      return turn?.reason === "working" && (turn.job === item.job || turn.parallel?.some(branch => branch.job === item.job));
    }),
  };
}

/** 「需要你处理」的卡片数；侧栏 Today 的数字用同一套前置筛选。 */
export function needsYouCount(snapshot: LiveSnapshot): number {
  const { approvals, rounds, liveRequests } = visibleDecisions(snapshot, settled(snapshot.tasks));
  return rounds.length + liveRequests.length
    + (settled(snapshot.execution)?.standalone_attention.total ?? 0) + approvals.length;
}

export function overviewTitle(run: ExecutionOverviewItem, tasks: readonly WorkTask[]): string {
  if (run.task) return tasks.find(task => task.id === run.task)?.title ?? t("Task round {0}", run.round ?? "");
  if (run.routine) return t("Routine");
  return run.engine ? t("{0} run", run.engine) : run.label || t("Command");
}

export function todayTaskGroups<T extends Pick<WorkTask, "due" | "updated">>(tasks: readonly T[], now = new Date()) {
  const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const byDue = (a: T, b: T) => {
    if (a.due && b.due) return a.due.localeCompare(b.due);
    if (a.due) return -1;
    if (b.due) return 1;
    return b.updated.localeCompare(a.updated);
  };
  const ordered = [...tasks].sort(byDue);
  const due = (task: T) => !!task.due && Date.parse(task.due) < endOfToday;
  return { focus: ordered.filter(due), next: ordered.filter(task => !due(task)) };
}
