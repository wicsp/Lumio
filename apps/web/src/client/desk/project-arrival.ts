import { WorkCommandResult, type AssistantToolCall } from "@lumio/schema";

export function createdProject(call: AssistantToolCall) {
  if (call.name !== "work__project__create" || call.capability !== "work.project.create" ||
    call.private_read || call.status !== "succeeded" || !call.change || call.change.undone) return;
  const result = WorkCommandResult.safeParse(call.result).data;
  if (result?.kind === "project" && result.project.id === call.change.target && result.project.status !== "done")
    return result.project;
}

export function projectArrival(message: string, moved: boolean, blocked: boolean) {
  if (moved) return "stale";
  if (blocked || /(?:不要|不必|不用|无需|别|不|暂缓|稍后|先别).{0,6}(?:打开|切换|跳转|切到|展示|跳到)|留在|只(?:需|要)?(?:创建|新建)|\b(?:do not|don't|don’t|without|no need to|never)\s+(?:automatically\s+)?(?:open|switch|navigate|show)|\bstay (?:here|on)\b/iu.test(message))
    return "deferred";
  return "open";
}
