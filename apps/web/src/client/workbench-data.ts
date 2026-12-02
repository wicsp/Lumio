import type { Notice, WorkTask } from "@lumio/schema";
import { settled, type AttentionSnapshot, type LiveSnapshot } from "./live-data.ts";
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
