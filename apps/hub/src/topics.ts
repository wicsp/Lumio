import { TopicAction, TopicCommand, type AssistantChatRequest } from "@lumio/schema";
import { describeInput, ToolInputError, type AssistantTool } from "@lumio/assistant";
import { revisionHash } from "@lumio/storage";
import type { HubStore, Identity } from "./store.ts";
import type { authorize } from "./authorize.ts";
import { containsSensitiveText } from "./security-review.ts";
import { conflict, denied, publicInput } from "./revisions.ts";

interface TopicModules {
  assistantMain: import("./assistant-main.ts").AssistantMainConversations;
  assistantStore: import("@lumio/storage").SqliteAssistantStore;
  resources: import("./resources.ts").Resources;
  workCommands: import("./work-commands.ts").WorkCommands;
  deskStore: import("./desk-store.ts").DeskStore;
  collectionAuthoring: import("./knowledge-authoring.ts").KnowledgeAuthoring;
}

// One owner-scoped operation shared by the desk and the internal assistant.
// Creating the entry note uses its own durable idempotency receipt. A failed
// desk commit never deletes a successfully written ordinary note.
export async function changeTopic(
  m: TopicModules,
  human: Identity,
  decide: typeof authorize,
  command: TopicCommand,
  now: Date,
  agent?: { identity: Identity; source: string; guard(): Promise<void> },
) {
  const owner = human.actor.id;
  if (human.actor.role !== "human" || decide(human.actor, { operation: "desk.write" }).result !== "allow") denied();
  if (agent && command.action.op === "archive") denied();
  await agent?.guard();
  const prior = m.deskStore.replay(owner, command);
  if (prior) return prior;
  const { action } = command;
  if (m.deskStore.get(owner).revision !== command.expected_revision) conflict();
  if (containsSensitiveText(JSON.stringify(action))) denied();
  const target = "home" in action ? action.home : action.op === "attention" ? action.task : undefined;
  if (target) {
    for (const identity of [human, ...(agent ? [agent.identity] : [])])
      if ((await m.resources.resolve(target, identity)).status !== "visible") denied();
  }
  let home: string | undefined;
  if (action.op === "open" && !action.home) {
    const guard = async () => {
      await agent?.guard();
      if (
        decide(human.actor, { operation: "knowledge.create" }).result !== "allow" ||
        (agent && (process.env.LUMIO_SHARED_WRITING === "0" || process.env.LUMIO_VERSION_WRITES === "0"))
      )
        denied();
    };
    await guard();
    const created = await m.collectionAuthoring.create(
      human,
      {
        request_id: "topic:" + revisionHash(JSON.stringify([owner, command.request_id])),
        note: { kind: "idea", title: action.title, tags: [], ...(agent && { derived_from: [agent.source] }) },
        body: "",
      },
      now,
      agent && {
        guard,
        origin: { owner, actor: agent.identity.actor.id, writer: "ai", source: agent.source, reason: "topic-home" },
      },
    );
    home = created.id;
  }
  await agent?.guard();
  return m.deskStore.topic(owner, command, home, now);
}

export function topicTools(
  m: TopicModules,
  store: HubStore,
  decide: typeof authorize,
  now: () => Date,
  input: AssistantChatRequest,
  scope: { owner: string; turn: string; conversation: string },
): AssistantTool[] {
  const { owner, turn, conversation } = scope;
  const source = m.resources.conversationSource(owner, turn)?.message;
  if (!source || !publicInput(m, owner, source)) return [];
  const human = store.recoveryIdentity(owner);
  const identity = { actor: store.assistantActor(), label: "assistant-tools" };
  if (decide(human.actor, { operation: "desk.write" }).result !== "allow") return [];
  let active = input.focus?.scene?.desk ?? m.deskStore.get(owner).active_desk;
  let revision = input.focus?.scene?.revision ?? m.deskStore.get(owner).revision;
  const spec = TopicAction.toJSONSchema({ io: "input" });
  const opened = new Map<string, unknown>();
  return [
    {
      effect: "read",
      spec: {
        name: "topic__list",
        input_schema: { type: "object", properties: {}, additionalProperties: false },
        description: "List accessible open topic IDs and titles to resolve explicit task ownership, including from the free desk.",
      },
      async execute(_, ctx) {
        if (ctx.owner !== owner || ctx.actor !== identity.actor.id || publicInput(m, owner, source)?.turn.id !== turn) denied();
        return m.workCommands.topics.list(owner, identity);
      },
    },
    {
      effect: "write",
      spec: {
        name: "topic__manage",
        input_schema: spec,
        description:
          "Open a temporary research topic with a plain entry note, change its scope or home, watch/exclude a task, or close only the layout. Use an existing note ID as home when continuing. Do not create a work project.",
      },
      async execute(raw, ctx) {
        const parsed = TopicAction.safeParse(raw);
        if (!parsed.success) throw new ToolInputError(describeInput(parsed.error.issues, spec, raw));
        const action = parsed.data;
        const guard = async () => {
          ctx.signal?.throwIfAborted();
          if (
            ctx.owner !== owner ||
            ctx.actor !== identity.actor.id ||
            !m.assistantMain.isMain(owner, conversation) ||
            publicInput(m, owner, source, true)?.turn.id !== turn ||
            decide(identity.actor, { operation: "show" }).result !== "allow"
          )
            denied();
          if ((action.op === "close" || action.op === "home" || action.op === "open") && input.focus?.scene?.draft)
            conflict();
        };
        await guard();
        if (action.op === "open" && opened.has(action.title)) return opened.get(action.title);
        if (action.op !== "open" && action.id !== active) denied();
        const { state, id } = await changeTopic(
          m,
          human,
          decide,
          TopicCommand.parse({
            action,
            expected_revision: revision,
            request_id: ctx.request,
          }),
          now(),
          { identity, source, guard },
        );
        revision = state.revision;
        active = state.active_desk;
        const topic = state.topics?.find((t) => t.id === id);
        const receipt = { id, op: action.op, home: topic?.home, closed: !topic, revision };
        if (action.op === "open") opened.set(action.title, receipt);
        return receipt;
      },
    },
  ];
}
