import {deviceFiles} from "./device-files.ts";
import {attachmentHits} from "./file-tools.ts";
import {containsSensitiveText} from "@lumio/foundation";
import type { SemanticSearch } from "./semantic-search.ts";
import type { AiNotes } from "./ai-notes.ts";
import type { ConversationSource, Resources } from "./resources.ts";
import type { VoiceIdeas } from "./voice-ideas.ts";
import type { WorkCommands } from "./work-commands.ts";
import { WorkError, type WorkService } from "@lumio/work";
import type { ExecutionRoutines } from "@lumio/execution";
import { assertNoteVisible } from "./trash.ts";
import { AI_NOTE_CAPABILITY_NAMES, KnowledgeBodyCommand, KnowledgeAiNoteCommand, ORIGINAL_CAPABILITY_NAME, capability, RESPONSE_REASONS, CAPABILITIES, toolName, WorkCommandRequest, WorkAttention, type CapabilityChange, type CapabilityNameOf, type WorkTaskDetail } from "@lumio/schema";
import { describeInput, ToolInputError, type AssistantTool } from "@lumio/assistant";
import { KnowledgeService } from "@lumio/knowledge";
import { FileKnowledgeRepository, showOriginal, type SqliteAssistantStore, type SqliteWorkStore } from "@lumio/storage";
import type { HubStore, Identity } from "./store.ts";
import type { HubConfig } from "./config.ts";
import { authorize } from "./authorize.ts";
import { executionTargets } from "./targets.ts";
import { Jobs } from "./jobs.ts";
import { HubError } from "./errors.ts";
import { text as msg } from "./messages.ts";

interface CapabilityModules {
  workCommands: WorkCommands;
  work: WorkService;
  workStore: Pick<SqliteWorkStore, "tasksReferencingKnowledge" | "receipt">;
  workTaskDetail(id: string): WorkTaskDetail;
  routines: ExecutionRoutines;
  aiNotes?: AiNotes;
  resources: Resources;
  assistantStore: SqliteAssistantStore;
  semantic?: SemanticSearch;
  voiceIdeas: VoiceIdeas;
}
interface CapabilityOptions { includePrivate?: boolean; chronologicalJobs?: boolean; conversation?: ConversationSource }

export function isAiNoteCapability(name: string): boolean {
  return AI_NOTE_CAPABILITY_NAMES.some(value => value === name);
}

export interface CapabilityResult { result: unknown; change?: CapabilityChange; private_read?: boolean }

export function isTaskProposalCapability(name: string): boolean {
  return name === "work.task.dispatch" || name === "work.task.plan.set";
}

export function assistantToolDescription(def: (typeof CAPABILITIES)[number]): string {
  if (def.name === "knowledge.note.search")
    return def.summary.en + " Search by title fragment or identifier. Reuse hits[].note.id for show, original and desk actions. A match alone does not verify the original.";
  if (def.name === "knowledge.note.show" || def.name === ORIGINAL_CAPABILITY_NAME)
    return def.summary.en + " Use a verified note ID from search or links, not a guessed title. If unavailable, do not retry variants of the title.";
  if (isTaskProposalCapability(def.name)) {
    const action = def.name === "work.task.dispatch"
      ? "Delegate or continue work. For explicit owning topics use topic__list and pass topic_ids. For follow-ups (including implementation after diagnosis) resume the existing task with comment containing the new scope, even if the title describes the old round. A job means dispatched, not completed."
      : "Set, replace or clear a handoff plan. Saving does not start it.";
    return `${action} Owner-authorized operations may execute directly. Only a proposal receipt means approval is pending. First read the task with ${toolName("work.task.show")} and pass its revision as expected_revision. Use ${toolName("execution.target.list")} to check delegation targets.`;
  }
  if (def.name === "work.task.create") {
    return `${def.summary.en} First check related tasks. For explicit owning topics use topic__list and pass topic_ids. Omit to inherit the sending topic. For a continuation use work__task__dispatch with comment on the existing task. Create only for a distinct deliverable.
When the user explicitly asks to delegate article research to Codex, make a saved AI Note the deliverable unless the user specifies another destination. Include the research question, the article's public knowledge ID (in references) or its public URL, and these acceptance criteria in the task description:
1. Write a complete Markdown report with findings and sources. Use the round's Lumio connection to publish one AI Note via lumio ai-note create <title> --file <report.md> --sources <JSON array of the task ID and article ID or URL> --request-id <stable ID for this save> --json. The Hub records the Job automatically.
2. Use lumio show <returned note ID> --json to confirm the report is readable. Return a summary in one to three sentences and a Markdown link [Research report](lumio:<returned note ID>). If publishing or read-back fails, report the error and distinguish it from a saved result.
Use the requested online Codex target and dispatch with the returned task ID and revision.`;
  }
  if (def.name !== "work.task.update") return def.summary.en;
  return `${def.summary.en} To add, remove, or reorder prerequisites, first read the task with ${toolName("work.task.show")} and use its revision as expected_revision. Set patch.dependencies to the complete list of prerequisite task IDs, preserving any dependencies the user did not ask to change. Use [] to clear all prerequisites. To make A wait for B, put B's ID in A's dependencies. The Hub checks for cycles and stale revisions.`;
}

/** Hub composition: schemas and authorization precede every module invocation. No HTTP input grants private delegation. */
export class Capabilities {
  private readonly knowledge?: KnowledgeService;
  constructor(private readonly modules: CapabilityModules, private readonly store: HubStore, private readonly config: HubConfig,
    private readonly decide: typeof authorize = authorize) {
    this.knowledge = config.vault ? new KnowledgeService(new FileKnowledgeRepository(config.vault, { stateDir: config.stateDir })) : undefined;
  }
  async execute(name: string, raw: unknown, identity: Identity, requestId?: string, options: CapabilityOptions = {}): Promise<CapabilityResult> {
    return this.invoke(name, raw, identity, requestId, options.includePrivate, identity.actor.role==="agent" && identity.actor.id===this.store.assistantActor().id, options.chronologicalJobs, options.conversation);
  }
  tools(researchTurn?: string): AssistantTool[] {
    return CAPABILITIES.map(def => ({
      spec: { name: toolName(def.name), description: assistantToolDescription(def), input_schema: def.args.toJSONSchema() },
      capability: def.name, effect: def.kind,
      execute: async (args, context: Parameters<AssistantTool["execute"]>[1]) => {
        const actor = this.store.assistantActor();
        if (actor.id !== context.actor) throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
        const humanOwner = this.store.actors().some(value => value.id === context.owner && value.role === "human");
        // This closure is assembled in process. Owner/delegation never comes from capability arguments or an HTTP token.
        let conversation: ConversationSource | undefined;
        if (isAiNoteCapability(def.name) || def.name === "knowledge.note.update") {
          const turn = this.modules.assistantStore.call(context.request)?.turn;
          conversation = humanOwner && turn ? this.modules.resources.conversationSource(context.owner, turn) : undefined;
          if (!conversation) throw new HubError("FORBIDDEN", { key: "knowledge.ai_note_source_unavailable", args: [] });
        }
        const outcome = await this.invoke(def.name, args, { actor, label: "assistant-tools" }, context.request, false, humanOwner, false, conversation, humanOwner ? context.owner : undefined,
          humanOwner && def.name === "work.task.create" ? { owner: context.owner, signal: context.signal } : undefined, true, researchTurn).catch(error => {
            // Work commits its receipt and mutation in the same transaction. Never
            // dispatch twice or expose a raw job lease while recovering a receipt.
            if (def.kind === "write" && def.name.startsWith("work.")) {
              const receipt = this.modules.workStore.receipt(actor.id, context.request);
              if (receipt && JSON.parse(receipt.operation).op === def.name) {
                const saved = receipt.result;
                return {result: saved.kind === "job"
                  ? {kind:"job", job:saved.job.spec.id, status:saved.job.status, recovered:true}
                  : {kind:saved.kind, recovered:true, committed:true}} as CapabilityResult;
              }
            }
            if (error instanceof WorkError) throw new HubError(error.code, error.params, {reason:error.reason});
            throw error;
          });
        context.record?.({ capability: def.name, change: outcome.change, private_read: outcome.private_read });
        if (humanOwner && def.name==="knowledge.note.search" && !args.type && typeof args.query==="string" &&
            args.query.trim() && args.query.length<=512 && !containsSensitiveText(args.query)) {
          const devices=deviceFiles(this.store);
          const origin=this.modules.assistantStore.call(context.request);
          const conversation=origin && this.modules.resources.conversationSource(context.owner,origin.turn)?.conversation;
          const attachments=conversation ? attachmentHits(this.store,context.owner,conversation,args.query) : [];
          const extra=await devices.run(context.owner,{op:"search",query:args.query.trim()},undefined,context.signal,origin?.turn ?? researchTurn);
          if(extra.coverage.length||attachments.length)return {...outcome.result as object,...extra,attachments};
        }
        return outcome.result;
      },
    }));
  }
  private async invoke(name: string, raw: unknown, identity: Identity, requestId?: string, includePrivate = false, humanConversation = false, chronologicalJobs = false, conversation?: ConversationSource, semanticOwner?: string,
    assistantWrite?: { owner: string; signal?: AbortSignal }, modelCall = false, researchTurn?: string): Promise<CapabilityResult> {
    const def = capability(name);
    if (!def) throw new HubError("INVALID", { key: "capability.invalid", args: [] });
    const parsed = def.args.safeParse(raw);
    if (!parsed.success) {
      if (modelCall) {
        throw new ToolInputError(describeInput(parsed.error.issues, def.args.toJSONSchema(), raw));
      }
      throw new HubError("INVALID", { key: "capability.invalid_args", args: [] });
    }
    const args = parsed.data as Record<string, unknown>;
    const aiNote = isAiNoteCapability(name);
    const operation = name === "knowledge.note.update" ? name : aiNote ? "knowledge.ai-note" : def.kind === "write" ? "work.command" : name.startsWith("knowledge.") ? name.split(".")[2]!
      : name.startsWith("work.") ? "work.read" : name === "approval.proposal.list" ? "proposals" : "execution.read";
    const decision = this.decide(identity.actor, { operation, ...(def.kind === "write" ? { command: name, args } : {}), includePrivate });
    const taskProposal = isTaskProposalCapability(name);
    if (decision.result === "deny" || (decision.result === "needs_approval" && !taskProposal)) {
      this.store.audit(identity, name, decision.result, undefined, "FORBIDDEN");
      throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] }, { reason: decision.result === "deny" ? decision.reason : msg("v2.approval_required") });
    }
    if (name === ORIGINAL_CAPABILITY_NAME) {
      if (!this.knowledge) throw new HubError("INVALID", { key: "knowledge.no_vault", args: [] });
      assertNoteVisible(this.store.db, String(args.ref));
      const original = await showOriginal(this.config.vault, String(args.ref), { stateDir: this.config.stateDir });
      if (original.note.id) assertNoteVisible(this.store.db, original.note.id);
      this.store.audit(identity, name, "allow", undefined, `read:${original.note.id}`);
      return { result: def.result.parse(original) };
    }
    if (aiNote || name === "knowledge.note.update") {
      const input = (name === "knowledge.note.update" ? KnowledgeBodyCommand : KnowledgeAiNoteCommand).safeParse({ request_id: requestId, operation: { op: name, args } });
      if (!input.success) throw new HubError("INVALID", { key: "capability.envelope", args: [] });
      if (!this.modules.aiNotes) throw new HubError("INVALID", { key: "knowledge.no_vault", args: [] });
      const result = await this.modules.aiNotes.execute(input.data, identity, conversation);
      return { result, change: { capability: name, target: result.note.id! } };
    }
    if (name === "approval.proposal.withdraw") return { result: def.result.parse(this.store.withdrawProposal(String(args.proposal), identity)) };
    if (def.kind === "write") {
      const input = WorkCommandRequest.safeParse({ request_id: requestId, operation: { op: name, args } });
      if (!input.success) throw new HubError("INVALID", { key: "capability.envelope", args: [] });
      const turn = researchTurn ?? (modelCall && requestId ? this.modules.assistantStore.call(requestId)?.turn : undefined);
      const source = semanticOwner && turn ? { owner: semanticOwner, turn } : undefined;
      if (taskProposal) {
        try {
          const checkTopics = await this.modules.workCommands.topics.prepare(input.data.operation, identity, source);
          // Only tools() supplies a verified human owner. HTTP capabilities cannot opt in.
          const owner = modelCall && semanticOwner === this.config.assistantWorkOwner ? semanticOwner : undefined;
          const receipt = this.modules.workCommands.execute(input.data, identity, owner, source, checkTopics);
          if (modelCall && receipt.kind === "job") {
            // A model needs the job ID and status, never the live Runtime lease.
            const job = receipt.job;
            const lease = "redacted-job-lease";
            return { result: def.result.parse({ ...receipt, job: { ...job, spec: { ...job.spec, lease },
              ...(job.result && { result: { ...job.result, lease } }) } }) };
          }
          return { result: def.result.parse(receipt) };
        } catch (cause) {
          if (cause instanceof WorkError) {
            const reason = cause.params.key === "index.task_changed_reload_before_dispatching" ? "revision_conflict" : cause.reason;
            throw new HubError(cause.code, cause.params, { reason });
          }
          throw cause;
        }
      }
      const command = input.data;
      if (assistantWrite && command.operation.op === "work.task.create") {
        const reference = await this.modules.voiceIdeas.discussionReference(assistantWrite.owner, command.request_id, assistantWrite.signal);
        assistantWrite.signal?.throwIfAborted();
        if (reference) {
          const fields = command.operation.args;
          if (!fields.references?.some(ref => ref.id === reference.id)) fields.references = [...(fields.references ?? []), reference];
          const link = `lumio:${reference.id}`;
          if (!fields.description?.includes(link)) {
            const pointer = `[${msg("voice_idea.discussion")}](${link})`;
            fields.description = [fields.description, pointer].filter(Boolean).join("\n\n");
          }
        }
      }
      const checkTopics = await this.modules.workCommands.topics.prepare(command.operation, identity, source);
      return this.store.db.transaction(() => {
        let before: Record<string, unknown> | undefined;
        if (name.endsWith(".update")) {
          const current = name === "work.task.update" ? this.modules.work.task(String(args.task)) : this.modules.work.project(String(args.project));
          before = Object.fromEntries(Object.keys(args.patch as object).map(key => [key, (current as unknown as Record<string, unknown>)[key] ?? null]));
        }
        const result = this.modules.workCommands.execute(command, identity, undefined, source, checkTopics);
        const entity = result.kind === "task" ? result.task : result.kind === "project" ? result.project : undefined;
        const change: CapabilityChange = { capability: name, target: entity?.id ?? (result.kind === "comment" ? result.comment.task : ""),
          ...(before ? { before } : {}), ...(entity ? { after_revision: entity.revision } : {}) };
        this.store.audit(identity, name, "allow", undefined, "applied");
        return { result: def.result.parse(result), change };
      })();
    }
    let result: unknown, privateRead = false;
    if (name.startsWith("knowledge.")) {
      if (!this.knowledge) throw new HubError("INVALID", { key: "server.no_knowledge_directory_configured_work_and_execution_are_available_i", args: [] });
      // Visibility is decided before semantic ranking. Different rankings are not evidence of private data.
      if (name === "knowledge.note.search") {
        const owner = semanticOwner ?? (identity.actor.role === "human" ? identity.actor.id : undefined);
        const type = args.type as NonNullable<Parameters<KnowledgeService["search"]>[1]>["type"];
        const limit = (args.limit as number | undefined) ?? 20;
        const semantic = owner && this.modules.semantic;
        const search = (privateNotes: boolean) => this.knowledge!.search(String(args.query), {
          includePrivate: privateNotes, type, limit: semantic ? Math.max(30, limit) : limit,
        });
        const lexical = await search(includePrivate || humanConversation);
        if (humanConversation) {
          // Count differences matter even if the visible page contains only public hits.
          const shared = await search(false);
          privateRead = lexical.total !== shared.total || JSON.stringify(lexical.hits) !== JSON.stringify(shared.hits);
          if (privateRead) this.store.audit(identity, name, "allow", undefined, "private-read");
        }
        const ranked = semantic ? await semantic.search(owner!, lexical, type, limit, humanConversation || includePrivate)
          : { ...lexical, hits: lexical.hits.slice(0, limit) };
        return { result: def.result.parse(ranked), ...(privateRead ? { private_read: true } : {}) };
      }
      const read = async (privateAllowed: boolean) => {
        const options = { includePrivate: privateAllowed };
        assertNoteVisible(this.store.db, String(args.ref));
        if (name === "knowledge.note.show") {
          const detail = await this.knowledge!.show(String(args.ref), options);
          if (detail.note.id) assertNoteVisible(this.store.db, detail.note.id);
          return detail;
        }
        const links = await this.knowledge!.links(String(args.ref), options);
        const id = links.note.id;
        if (!id) return links;
        assertNoteVisible(this.store.db, id);
        if (this.decide(identity.actor, { operation: "work.read" }).result !== "allow") return links;
        const workIncoming = this.modules.workStore.tasksReferencingKnowledge(id).map(task => ({
          task: { module: "work", ...task }, relation: "references",
        }));
        return workIncoming.length ? { ...links, work_incoming: workIncoming } : links;
      };
      result = await read(includePrivate || humanConversation);
      // Compare the public projection so private link targets, titles, snippets and counts are audited too.
      if (humanConversation) {
        try { privateRead = JSON.stringify(result) !== JSON.stringify(await read(false)); } catch { privateRead = true; }
        if (privateRead) this.store.audit(identity, name, "allow", undefined, "private-read");
      }
    } else {
      const work = this.modules.work, jobs = new Jobs(this.store);
      switch (name as CapabilityNameOf) {
        case "work.task.list": result = work.tasks(args); break;
        case "work.task.show": result = this.modules.workTaskDetail(String(args.task)); break;
        case "work.project.list": result = work.projects().filter(value => !args.status || value.status === args.status); break;
        case "work.project.show": result = work.project(String(args.project)); break;
        case "work.attention.list": result = this.attention(); break;
        case "execution.target.list": result = executionTargets(this.store).filter(target => args.online !== true || target.online); break;
        case "execution.job.list": {
          const list = jobs.list(args.status as string | undefined, args.task as string | undefined, args.routine as string | undefined);
          // HTTP history without a limit is chronological; capabilities and bounded views list the newest first.
          result = chronologicalJobs ? list : list.slice().reverse().slice(0, (args.limit as number | undefined) ?? 20); break;
        }
        case "execution.job.show": result = jobs.get(String(args.job)); break;
        case "execution.routine.list": result = this.modules.routines.list(); break;
        case "approval.proposal.list": {
          const activeTasks = new Set(work.tasks().map(task => task.id));
          result = this.store.proposals("pending", identity.actor.role === "agent" ? identity.actor.id : undefined)
            .filter(proposal => proposal.operation.op !== "work.command" || !("task" in proposal.operation.args.operation.args) || activeTasks.has(proposal.operation.args.operation.args.task));
          break;
        }
      }
    }
    return { result: def.result.parse(result), ...(privateRead ? { private_read: true } : {}) };
  }
  attention(): WorkAttention[] {
    const jobs = new Jobs(this.store);
    return this.modules.work.tasks().flatMap(task => {
      if (task.outcome !== "open" || task.turn.holder !== "human" || !(RESPONSE_REASONS as readonly string[]).includes(task.turn.reason)) return [];
      const kind = task.turn.reason === "answer" ? "question" : task.turn.reason === "review" ? "review" : "failed";
      if (!task.turn.job || !task.turn.round) return [];
      const job = jobs.get(task.turn.job!);
      const stage = task.plan?.plan.stages.find(stage => stage.id === task.turn.stage);
      const runtime = this.store.runtimes(new Date()).find(value => value.actor === job.spec.runtime)?.registration.name;
      const question = job.result?.permission ? msg("work.permission_attention") : job.result?.question?.trim();
      const summary = task.turn.note || (kind === "failed" ? job.result?.error : undefined) || job.result?.report || job.result?.error || "";
      return [WorkAttention.parse({ task: task.id, title: task.title, kind, job: task.turn.job, round: task.turn.round,
        ...(job.spec.run.kind === "agent" ? { agent: `${job.spec.run.engine}${runtime ? `@${runtime}` : ""}` } : {}),
        since: task.turn.since, stage: task.turn.stage, ...(stage?.kind === "checkpoint" ? { prompt: stage.prompt } : {}),
        ...(kind === "question" && question ? { question } : {}), summary: summary.slice(0, 500) })];
    });
  }
}
