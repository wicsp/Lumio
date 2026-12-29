import type { Job, WorkTask } from "@lumio/schema";
import type { Session } from "../api.ts";
import { t } from "../i18n.ts";
import { useResource } from "./resources.ts";

export type TaskIndex = ReadonlyMap<string, WorkTask> | undefined;

export function jobExecutor(job: Job) {
  const run = job.spec.run;
  if (run.kind === "agent") return run.engine;
  if (run.kind === "reading") return t("Background reading");
  if (run.kind === "project-operation") return t("Project operation");
  return t("Command");
}

// Wait for the desk's shared task list before looking up an absent task individually.
// Keep only the title, and don't reload the whole task history on every job poll.
export function useJobHeading(session: Session, tasks: TaskIndex, job?: Job, hint?: string) {
  const id = job?.spec.source?.task;
  const listed = id && tasks?.get(id)?.title.trim();
  const lookup = useResource(id && tasks && !listed ? id : undefined, 0, async () =>
    (await session.client.workTask(id!)).task.title.trim(),
  );
  if (!job) return hint;
  if (!id) return hint || (job.spec.source?.routine ? t("Routine") : t("{0} run", jobExecutor(job)));
  return listed || lookup.data || hint || (!tasks || lookup.loading ? undefined : t("Task title unavailable"));
}
