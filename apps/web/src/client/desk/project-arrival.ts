import { WorkCommandResult, type AssistantToolCall } from "@lumio/schema";

export function createdProject(call: AssistantToolCall) {
  if (call.name !== "work__project__create" || call.capability !== "work.project.create" ||
    call.private_read || call.status !== "succeeded" || !call.change || call.change.undone) return;
  const result = WorkCommandResult.safeParse(call.result).data;
  if (result?.kind === "project" && result.project.id === call.change.target && result.project.status !== "done")
    return result.project;
}

export function projectArrival(moved: boolean, blocked: boolean) {
  if (moved) return "stale";
  if (blocked) return "deferred";
  return "open";
}
