import {
  describeInput,
  ToolInputError,
  type AssistantTool,
  type AssistantWorkbenchScope,
} from "@lumio/assistant";
import { containsSensitiveText } from "@lumio/foundation";
import { Jobs } from "./jobs.ts";
import { ExecutionJobShowArgs, FinalJobStatus, PiDelegate, PiHandoff, type AssistantChatRequest, WorkCommandRequest } from "@lumio/schema";
import { WorkError } from "@lumio/work";
import type { HubStore } from "./store.ts";
import type { SqliteAssistantStore } from "@lumio/storage";
import type { AssistantMainConversations } from "./assistant-main.ts";
import type { Resources } from "./resources.ts";
import type { WorkCommands } from "./work-commands.ts";
import type { authorize } from "./authorize.ts";
import { denied, publicInput } from "./revisions.ts";
import { HubError } from "./errors.ts";
import { typstBuildInstructions } from "./typst-delivery.ts";

// Available on the owner's main Pi foreground only. WorkCommands owns authorization,
// proposal handling, revision checks and the route for the eventual result.
export function delegateTools(
  hub: HubStore,
  modules: {
    assistantWork: Pick<import("./assistant-work.ts").AssistantWork,"follow">;
    assistantStore: SqliteAssistantStore;
    assistantMain: Pick<AssistantMainConversations, "isMain">;
    resources: Pick<Resources, "conversationSource">;
    workCommands: Pick<WorkCommands, "execute" | "topics">;
  },
  decide: typeof authorize,
  authorizedOwner: string | undefined,
  input: AssistantChatRequest,
  { owner, turn, conversation }: AssistantWorkbenchScope,
): AssistantTool[] {
  const source = modules.resources.conversationSource(owner, turn)?.message;
  if (!source || !publicInput(modules, owner, source) || !modules.assistantMain.isMain(owner, conversation))
    return [];
  const spec = {
    name: "work__delegate",
    description:
      "Create and dispatch one distinct deliverable. Use a listed engine@runtime. Pass topic_ids for explicit owning topics, including from the free desk. Omit to inherit the sending topic. The exact current request is included. Add only prior context, material identifiers and constraints in brief. Use method=typst for native slides.",
    input_schema: PiDelegate.toJSONSchema({ io: "input" }),
  };
  const pause: AssistantTool = {
    effect: "write",
    spec: {
      name: "work__pause",
      description: "Request cancellation of one delegated job at the owner's request. Keep its task. Only cancelled confirms a stop. Never use hand or comment as a substitute.",
      input_schema: ExecutionJobShowArgs.toJSONSchema(),
    },
    async execute(raw, ctx) {
      const parsed = ExecutionJobShowArgs.safeParse(raw);
      if (!parsed.success) throw new ToolInputError(describeInput(parsed.error.issues, pause.spec.input_schema, raw));
      ctx.signal?.throwIfAborted();
      const { job } = parsed.data;
      const actor = hub.assistantActor();
      const origin = publicInput(modules, owner, source);
      const route = modules.assistantWork.follow(job, owner);
      const record = hub.executionStore.get(job);
      if (ctx.actor !== actor.id || ctx.owner !== owner || owner !== authorizedOwner ||
          !origin || origin.turn.id !== turn || origin.turn.status !== "running" ||
          origin.message.content !== input.message || !modules.assistantMain.isMain(owner, conversation) ||
          !route || !record || route.task !== record.spec.source?.task ||
          modules.assistantStore.turn(route.turn)?.conversation !== conversation ||
          decide(actor, { operation: "execution.read" }).result !== "allow") return denied();
      const human = hub.recoveryIdentity(owner).actor;
      if (human.role !== "human" || decide(human, { operation: "job.cancel" }).result !== "allow") return denied();
      // An old job ID must never cancel a subsequent round of the same task.
      return hub.db.transaction(() => {
        const jobs = new Jobs(hub);
        const current = jobs.get(job);
        const final = FinalJobStatus.safeParse(current.status).success;
        const after = final || current.result || hub.executionStore.cancelRequested(job) ? current : jobs.cancel(job);
        const terminal = FinalJobStatus.safeParse(after.status).success;
        const pending = !terminal && hub.executionStore.cancelRequested(job);
        hub.audit({actor,label:"assistant-tools"}, "job.cancel", "allow", undefined, job);
        return {job, task: route.task, status: after.status, terminal, cancellation_requested: pending,
          stopped: after.status === "cancelled", ...(pending && {hint:"Stop requested. Await Runtime confirmation. Do not poll or claim stopped."})};
      })();
    },
  };
  return [
    ...(authorizedOwner === owner ? [pause] : []),
    {
      spec,
      effect: "write",
      async execute(raw, ctx) {
        const parsed = PiDelegate.safeParse(raw);
        if (!parsed.success)
          throw new ToolInputError(describeInput(parsed.error.issues, spec.input_schema, raw));
        const { title, to, brief, method } = parsed.data;
        const actor = hub.assistantActor();
        const identity = { actor, label: "assistant-tools" };
        const origin = publicInput(modules, owner, source);
        if (
          ctx.actor !== actor.id ||
          ctx.owner !== owner ||
          hub.recoveryIdentity(owner).actor.role !== "human" ||
          !origin ||
          origin.turn.id !== turn ||
          origin.turn.status !== "running" ||
          origin.message.content !== input.message ||
          !modules.assistantMain.isMain(owner, conversation) ||
          decide(actor, { operation: "execution.read" }).result !== "allow" ||
          containsSensitiveText(input.message) ||
          containsSensitiveText(brief ?? "") ||
          containsSensitiveText(title)
        )
          return denied();
        ctx.signal?.throwIfAborted();
        const description = [
          input.message,
          brief,
          method === "typst" ? typstBuildInstructions.join("\n") : undefined,
        ]
          .filter(Boolean)
          .join("\n\n");
        // A second invocation (also after an interrupted response) replays the same
        // task and dispatch or gets a conflict. Each phase has a distinct receipt.
        const create = WorkCommandRequest.parse({
          request_id: turn + ":create",
          operation: {
            op: "work.task.create",
            args: { title, description, topic_ids: parsed.data.topic_ids, references: [{ module: "assistant", id: source }] },
          },
        });
        try {
          const checkTopics = await modules.workCommands.topics.prepare(create.operation, identity, { owner, turn });
          ctx.signal?.throwIfAborted();
          return hub.db.transaction(() => {
            const created = modules.workCommands.execute(create, identity, undefined, { owner, turn }, checkTopics);
            if (created.kind !== "task") return denied();
            const { id: task, revision: expected_revision } = created.task;
            const receipt = modules.workCommands.execute(
              {
                request_id: turn + ":dispatch",
                operation: { op: "work.task.dispatch", args: { task, expected_revision, to, ...(created.task.topic_ids?.length && { topic_ids: created.task.topic_ids }) } },
              },
              identity,
              owner === authorizedOwner ? owner : undefined,
              { owner, turn }, checkTopics,
            );
            if (receipt.kind === "proposal")
              return PiHandoff.parse({ kind: "proposal", task, to, proposal: receipt.proposal });
            if (receipt.kind !== "job") return denied();
            return PiHandoff.parse({ kind: "job", task, to, job: receipt.job.spec.id });
          })();
        } catch (error) {
          if (error instanceof WorkError) throw new HubError(error.code, error.params);
          throw error;
        }
      },
    },
  ];
}
