import { PiHandoff, WorkCommandResult, type AssistantToolCall, type DeskTopic } from "@lumio/schema";
import type { SqliteWorkStore } from "@lumio/storage";

// Only successful actions bind work to an exchange. Neither read receipts nor
// task.references (materials and provenance) designate a destination.
export function attribution(
  calls: AssistantToolCall[],
  topics: DeskTopic[],
  work: SqliteWorkStore,
  desk?: string,
  findingTask?: string,
) {
  const tasks = new Set<string>();
  const explicit = new Set<string>();
  const opened = new Set<string>();
  for (const call of calls) {
    if (call.status !== "succeeded" || call.private_read) continue;
    if (call.name === "topic__manage" && call.args.op === "open") {
      const id = (call.result as { id?: string } | undefined)?.id;
      if (id) opened.add(id);
    }
    let task: string | undefined;
    if (call.name === "work__delegate") {
      task = PiHandoff.safeParse(call.result).data?.task;
    } else if (call.name.startsWith("work__task__")) {
      const receipt = WorkCommandResult.safeParse(call.result).data;
      if (receipt?.kind === "task") task = receipt.task.id;
      if (receipt?.kind === "job") task = receipt.job.spec.source?.task;
      if (receipt?.kind === "comment") task = receipt.comment.task;
    }
    if (!task) continue;
    tasks.add(task);
    const ids = call.args.topic_ids ?? (call.args.patch as { topic_ids?: unknown } | undefined)?.topic_ids;
    if (Array.isArray(ids) && ids.length) explicit.add(task);
  }

  // One exchange can launch unrelated tasks. A late result is about its
  // own task only. An ambiguous combined exchange must not pick a winner.
  const sources = findingTask ? [findingTask] : [...tasks];
  const owners = new Set<string>();
  let unresolved = false;
  for (const id of sources) {
    const ids = work.task(id)?.topic_ids;
    if (ids?.length !== 1 || work.trash(id)) unresolved = true;
    else owners.add(ids[0]!);
  }
  if (!sources.length) for (const id of opened) owners.add(id);
  const topic = topics.find(t => !t.archived && owners.has(t.id));
  const blocked = unresolved || owners.size > 1 || (owners.size === 1 && !topic);
  // Creation inherits the sending desk by default. That alone is still
  // display context, even after it has been copied into the task record.
  const confirmed = !!topic && !blocked &&
    (topic.id !== desk || !sources.length || sources.every(id => explicit.has(id)));
  return { tasks: sources, blocked, topic: topic?.id, home: topic?.home, confirmed };
}

export type Destination = "owned" | "subject" | "reference" | "ordinary";

// The subject is a model-selected quote, not a keyword classifier. Bind it
// to both sides of the claimed association before accepting a home edit.
// Strip this internal evidence before parsing the strict MaintenancePlan.
export function attributedPlan(
  result: { edits?: unknown; create?: unknown },
  candidates: { destination: Destination; title: string; topic?: string; scope?: string }[],
  statements: string[],
) {
  if (!Array.isArray(result.edits)) return result;
  const edits = result.edits.flatMap(edit => {
    if (!Number.isInteger(edit?.index) || !candidates[edit.index]) return [edit]; // normal schema/selection error
    const { subject, ...change } = edit;
    const candidate = candidates[edit.index]!;
    if (candidate.destination === "reference") return [];
    if (candidate.destination === "subject") {
      if (typeof subject !== "string" || subject.trim().length < 2 ||
          !(candidate.title.includes(subject) || candidate.topic?.includes(subject) || candidate.scope?.includes(subject)) ||
          !statements.every(text => text.includes(subject))) return [];
    }
    return [change];
  });
  // A rejected link is not a request to create an orphan note.
  if (result.edits.length && !edits.length) return null;
  return { ...result, edits };
}
