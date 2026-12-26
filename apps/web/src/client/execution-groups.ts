/** Execution results are history; task attention follows the current human turn (ADR 0032). */
import type { DeskTopic, Job, TopicSignal, WorkAttention, WorkTask } from "@lumio/schema";
import { isBlocked, matchesDecision, needsYou, turnGroup } from "./turn.ts";

const LIVE = ["queued", "assigned", "running"];
const PROBLEMS = ["waiting_for_human", "failed", "unknown"];
export type ExecutionGroup = "needs" | "live" | "history";

/** Classify before applying a status filter, so a hidden newer round still supersedes old questions. */
export function executionGroups(jobs: Job[], tasks?: WorkTask[], attention?: WorkAttention[], status?: Job["status"]): Record<ExecutionGroup, Job[]> {
  const groups: Record<ExecutionGroup, Job[]> = { needs: [], live: [], history: [] };
  const taskById = new Map(tasks?.map(task => [task.id, task]));
  const decisions = new Map(attention?.map(item => [item.task, item]));
  const latest = new Map<string, Job>();
  for (const job of jobs) {
    const source = job.spec.source;
    if (!source?.task) continue;
    const previous = latest.get(source.task);
    if (!previous || source.round > previous.spec.source!.round ||
      (source.round === previous.spec.source!.round && job.spec.created > previous.spec.created)) latest.set(source.task, job);
  }
  for (const job of jobs) {
    if (status && job.status !== status) continue;
    let group: ExecutionGroup = "history";
    const taskId = job.spec.source?.task;
    if (LIVE.includes(job.status)) group = "live";
    else if (taskId) {
      const task = taskById.get(taskId);
      const decision = decisions.get(taskId);
      // Successful reads can straddle a turn change or deletion. Both must permit the decision.
      const needs = tasks !== undefined && (!task || isBlocked(task)) ? false
        : attention !== undefined ? decision?.job === job.spec.id && (!task || matchesDecision(decision, task))
        : task ? needsYou(task) && task.turn.job === job.spec.id
        : PROBLEMS.includes(job.status) && latest.get(taskId) === job;
      if (needs) group = "needs";
    } else if (PROBLEMS.includes(job.status) && (job.spec.run.kind !== "command" || job.spec.source?.routine)) {
      group = "needs";
    }
    groups[group].push(job);
  }
  return groups;
}

/** The brief establishes relevance only. Its recent runs can be stale or truncated. */
export function runningTopicTasks(signals: readonly TopicSignal[], tasks: ReadonlyMap<string, WorkTask>, jobs: readonly Job[]) {
  const running = new Map(jobs.filter(j => j.status === "running" && !j.result).map(j => [j.spec.id, j]));
  return [...new Map(signals.map(s => [s.task, s])).values()].flatMap(signal => {
    const task = tasks.get(signal.task);
    if (task?.outcome !== "open" || task.turn.reason !== "working") return [];
    const branches = task.turn.parallel ?? [{ job: task.turn.job, agent: task.turn.holder, round: task.turn.round }];
    const runs = branches.flatMap(branch => {
      const job = branch.job && running.get(branch.job);
      if (!job || job.spec.source?.task !== task.id || job.spec.source.round !== branch.round) return [];
      return [{ job, agent: branch.agent, round: job.spec.source.round }];
    });
    return runs.length ? [{ task, signal, runs }] : [];
  });
}

// Only old tasks lack the field. An explicit [] must survive later edits to references.
export function ownsTopic(task: WorkTask, topic: DeskTopic) {
  return task.topic_ids?.includes(topic.id) ??
    task.references.some(ref => ref.module === "knowledge" && ref.id === topic.home);
}

export function taskTopicChoices(task: WorkTask, topics: readonly DeskTopic[]) {
  const owned = task.topic_ids ?? topics.filter(topic => ownsTopic(task, topic)).map(topic => topic.id);
  const ids = new Set([...owned, ...topics.filter(topic => !topic.archived).map(topic => topic.id)]);
  const label = (id: string) => topics.find(topic => topic.id === id)?.title ?? id;
  return { owned, ids, label };
}

// The brief may be stale, model-ranked or limited to 200 items. Use it only for explanations.
export function topicTaskGroups(topic: DeskTopic, tasks: ReadonlyMap<string, WorkTask>, jobs: readonly Job[], evidence: readonly TopicSignal[] = []) {
  const watched = new Set(topic.watching), excluded = new Set(topic.excluded);
  const byId = new Map(evidence.map(s => [s.task, s]));
  const signals: TopicSignal[] = [];
  for (const task of tasks.values()) {
    if (topic.archived || excluded.has(task.id) || !(watched.has(task.id) || ownsTopic(task, topic))) continue;
    const reason = watched.has(task.id) ? "watch" : task.topic_ids ? "owner" : "reference";
    const signal = byId.get(task.id);
    signals.push(signal?.reason === reason ? signal : { task: task.id, reason, runs: [] });
  }
  const running = runningTopicTasks(signals, tasks, jobs);
  const active = new Set(running.map(row => row.task.id));
  const pending = new Map(jobs.filter(j => !j.result && ["assigned", "queued"].includes(j.status)).map(j => [j.spec.id, j.spec.source]));
  const groups = { running, queued: [] as WorkTask[], needs: [] as WorkTask[], review: [] as WorkTask[], other: [] as WorkTask[], history: [] as WorkTask[] };
  for (const {task: id} of signals) {
    if (active.has(id)) continue;
    const task = tasks.get(id)!;
    const turn = task.turn;
    // The current turn distinguishes ordinary deliveries from explicit plan reviews (ADR 0140).
    const group = turnGroup(task);
    if (group === "done" || group === "cancelled" || group === "idle") groups.history.push(task);
    else if (group === "needs") groups[turn.reason === "review" ? "review" : "needs"].push(task);
    else if (turn.reason === "working" && (turn.parallel ?? [turn]).some(b => {
      const source = b.job && pending.get(b.job);
      return source && source.task === id && source.round === b.round;
    })) groups.queued.push(task);
    else groups.other.push(task);
  }
  return groups;
}
