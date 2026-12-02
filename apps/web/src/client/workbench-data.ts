import type { Notice, WorkTask } from "@lumio/schema";
import { settled, type AttentionSnapshot, type LiveSnapshot } from "./live-data.ts";
import { isBlocked } from "./turn.ts";

/** 规则判为重要的（需要你回答、验收、处理失败、待批准）已经在「需要你处理」里，这里不重复。 */
export function pendingNotices(notices: readonly Notice[]): Notice[] {
  return notices.filter(notice => !notice.read && notice.level !== "silent" && !(notice.level === "important" && notice.graded.by === "rule"));
}

export function visibleDecisions(snapshot: AttentionSnapshot, tasks: WorkTask[] | undefined) {
  const blocked = new Set(tasks?.filter(isBlocked).map(task => task.id));
  const taskVisible = (id: string) => tasks !== undefined && !blocked.has(id);
  return {
    approvals: (settled(snapshot.proposals) ?? []).filter(proposal => {
      if (proposal.operation.op !== "work.command") return true;
      const { args } = proposal.operation.args.operation;
      return !("task" in args) || taskVisible(args.task);
    }),
    rounds: (settled(snapshot.attention) ?? []).filter(item => taskVisible(item.task)),
    liveRequests: (settled(snapshot.jobAttention) ?? []).filter(item => item.task === null || taskVisible(item.task)),
  };
}

/** 「需要你处理」的卡片数；侧栏 Today 的数字用同一套前置筛选。 */
export function needsYouCount(snapshot: LiveSnapshot): number {
  const { approvals, rounds, liveRequests } = visibleDecisions(snapshot, settled(snapshot.tasks));
  return rounds.length + liveRequests.length
    + (settled(snapshot.execution)?.standalone_attention.total ?? 0) + approvals.length;
}
