import type { AssistantToolSpec, AssistantToolCall } from "@lumio/schema";

export interface AssistantTool {
  spec: AssistantToolSpec;
  capability?: string;
  effect: "read" | "write";
  /** Private source excerpts can be used by the current model turn without persisting them. */
  transient?: true;
  /** Owner-scoped tools may feed this turn but never feed background work or future model turns. */
  ownerPrivate?: true;
  execute(args: Record<string, unknown>, context: { actor: string; owner: string; request: string; record?: (metadata: Pick<AssistantToolCall, "capability" | "change" | "private_read">) => void; signal?: AbortSignal }): Promise<unknown>;
}
