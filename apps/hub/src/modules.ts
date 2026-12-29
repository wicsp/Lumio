import { withIndexReads } from "@lumio/storage";
import { AssistantWork } from "./assistant-work.ts";
import {ResearchActions} from "./research-actions.ts";
import {webSearchTool} from "./assistant-web-search.ts";
import {AssistantChatRequest as ResearchInput} from "@lumio/schema";
import { ParallelResearch } from "./parallel-research.ts";
import { Readings } from "./readings.ts";
import { topicTools } from "./topics.ts";
import {SharedInput} from "./shared-input.ts";
import { AssistantMarkdownStore } from "./assistant-markdown.ts";
import type { SelectModel } from "./revisions.ts";
import { Workspace } from "./workspace.ts";
import { TaskTopics } from "./task-topics.ts";
import { delegateTools } from "./foreground-delegate.ts";
import { workspaceTools } from "./workspace-tools.ts";
import {writingTools} from "./shared-writing.ts";
import { GitHubOwner } from "./github-owner.ts";
import { GitHubAccount } from "./github-account.ts";
import { readFileSync } from "node:fs";
import { InstanceGitHub } from "./instance-github.ts";
import { HubGitDelivery } from "./hub-git-delivery.ts";
import { ProjectOperations } from "./project-operations.ts";
import { ProjectDeliverySetup } from "./project-delivery-setup.ts";
import { projectGitHubAppSource, type GitHubProjectApp } from "./github-project-app.ts";
import { authorizeJobAccount, sameJobAccount, type JobAccountSelection } from "./job-accounts.ts";
import { ApprovalSummaries } from "./approval-summary.ts";
import { reviewSecurity } from "./security-review.ts";
import { Resources } from "./resources.ts";
import { AssistantWorkbenchAnchors } from "./assistant-workbench-anchors.ts";
import type { AiNotes } from "./ai-notes.ts";
import {AIConfigurationService} from "./ai-config.ts";
import { DecisionGate } from "./decision-gate.ts";
import type { JevFetch } from "./jev.ts";
import {NativeAssistant} from "./native-assistant.ts";
import { SqliteSpeechStore } from "@lumio/storage";
import { FunAsr, type FunAsrOptions } from "./fun-asr.ts";
import { SpeechConfiguration } from "./speech-config.ts";
import { KnowledgeService } from "@lumio/knowledge";
import type { Inbox } from "./inbox.ts";
import type { Collections } from "./collections.ts";
import type { KnowledgeAuthoring } from "./knowledge-authoring.ts";
import type { Trash } from "./trash.ts";
import { stageDispatchOptions, validateTarget } from "./targets.ts";
import { Notifications } from "./notifications.ts";
import { Notices } from "./notices.ts";
import { Explorations, Watchdog } from "./workbench-background.ts";
import { TypstPublications } from "./typst-publications.ts";
import { WorkCommands } from "./work-commands.ts";
import { text as msg } from "./messages.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { CoreError, newId } from "@lumio/foundation";
import { AgentTarget, MANAGED_GIT_FEATURE, RESPONSE_REASONS, type Job, type WorkCommandResult, type AgentRun, type WorkTask } from "@lumio/schema";
import { mergeStageGrant, PlanDispatchUnavailable, WorkService } from "@lumio/work";
import type { AssistantContext, AssistantModel, AssistantTool } from "@lumio/assistant";
import { AssistantMainConversations } from "./assistant-main.ts";
import { glanceChat } from "./glance-chat.ts";
import { VoiceIdeas } from "./voice-ideas.ts";
import { SemanticSearch } from "./semantic-search.ts";
import type { ImageHosting } from "./image-hosting.ts";
import type { Glances } from "./glances.ts";
import { WorkbenchAssistant } from "./workbench-assistant.ts";
import { DeskStore } from "./desk-store.ts";
import { WorkbenchTools } from "./workbench-tools.ts";
import { FileKnowledgeRepository, SqliteWorkStore, SqliteAssistantStore, SqliteRoutineStore, SqliteArtifacts } from "@lumio/storage";
import { ExecutionRoutines } from "@lumio/execution";
import type { HubConfig } from "./config.ts";
import type { HubStore, Identity } from "./store.ts";
import { Jobs } from "./jobs.ts";
import { JobActivity, checkJobInteraction } from "./job-activity.ts";
import { HubError } from "./errors.ts";
import { configuredModel } from "./assistant-model.ts";
import { Personal } from "./personal.ts";
import type { AssistantConfiguration } from "./assistant-config.ts";
import { MainRecovery } from "./main-recovery.ts";
import { AssistantDelivery } from "./assistant-delivery.ts";
import { Capabilities } from "./capabilities.ts";
import { authorize } from "./authorize.ts";
import { requireLocalInteractiveWorkdir, workdirInVault } from "./execution-policy.ts";

function roundPermissions(sandbox: "os" | "none", permissions: AgentRun["permissions"], planned: boolean): string {
  const access = permissions?.access ?? "write";
  const git = msg(permissions?.git ? "modules.round_git_approved" : "modules.round_git_restricted");
  let scope: string;
  if (sandbox === "none") {
    scope = msg("modules.round_no_sandbox");
    if (planned) scope += ` ${msg("modules.round_advisory", access)} ${git}`;
  } else if (access === "full") {
    scope = `${msg("modules.round_full")} ${git}`;
  } else if (permissions?.git) {
    scope = msg(access === "read" ? "modules.round_read_git" : "modules.round_write_git");
  } else {
    scope = msg(access === "read" ? "modules.round_read" : "modules.round_workspace_write");
  }
  return `${scope} ${msg(permissions?.secrets?.length ? "modules.round_stage_secrets" : "modules.round_no_stage_secrets")}`;
}

/** Composition only: domain rules belong to their modules; adapters share one transaction-capable database. */
export class BusinessModules {
  readonly ai:AIConfigurationService;
  readonly personal?: Personal;
  readonly decisionGate: DecisionGate;
  readonly approvalSummaries: ApprovalSummaries;
  readonly native:NativeAssistant;
  readonly speech: SpeechConfiguration;
  readonly funAsr: FunAsr;
  readonly knowledge?: KnowledgeService;
  readonly notifications: Notifications;
  readonly jobActivity: JobActivity;
  readonly notices: Notices;
  readonly readings: Readings;
  readonly research: ParallelResearch;
  readonly explorations: Explorations;
  private readonly watchdog: Watchdog;
  readonly workStore: SqliteWorkStore;
  readonly work: WorkService;
  readonly workCommands: WorkCommands;
  readonly recovery:MainRecovery;
  readonly delivery:AssistantDelivery;
  readonly publications: TypstPublications;
  readonly assistantWork: AssistantWork;
  readonly projectOperations: ProjectOperations;
  readonly hubGitDelivery: HubGitDelivery;
  readonly githubAccount: GitHubAccount;
  readonly instanceGitHub: InstanceGitHub;
  readonly projectDeliverySetup: ProjectDeliverySetup;
  readonly assistant: WorkbenchAssistant;
  readonly shared:SharedInput;
  readonly markdown:AssistantMarkdownStore;
  markdownModel:SelectModel = () => undefined;
  readonly assistantMain: AssistantMainConversations;
  readonly deskStore: DeskStore;
  readonly workbench: WorkbenchTools;
  readonly capabilities: Capabilities;
  readonly resources: Resources;
  topicCards!: import("./topic-card.ts").TopicCards;
  revisions?: import("./revisions.ts").Revisions;
  noteMemory?: import("./note-memory.ts").NoteMemory;
  aiNotes?: AiNotes;
  trash!: Trash;
  inbox!: Inbox;
  collections!: Collections;
  collectionAuthoring!: KnowledgeAuthoring;
  glances!: Glances;
  voiceIdeas!: VoiceIdeas;
  readonly semantic: SemanticSearch;
  imageHosting!: ImageHosting;
  assistantConfig!: AssistantConfiguration;
  readonly assistantStore: SqliteAssistantStore;
  readonly routineStore: SqliteRoutineStore;
  readonly routines: ExecutionRoutines;
  readonly artifacts: SqliteArtifacts;
  private readonly stopped = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;
  readonly signal = this.stopped.signal;
  draining = false;
  private readonly chats = new Set<Promise<unknown>>();

  // For NDJSON, track through final notices and stream closure, not just model completion.
  trackChat<T>(work: Promise<T>): Promise<T> {
    this.chats.add(work);
    return work.finally(() => this.chats.delete(work));
  }

  async drainChats(graceMs: number) {
    this.draining = true;
    if (!graceMs) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.chats, this.recovery.stop()]),
        new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs); }),
      ]);
      // Let Bun flush the last enqueued frame before closing open sockets.
      await Bun.sleep(100);
    } finally {
      clearTimeout(timer);
    }
  }

  workTaskDetail(id: string) {
    return this.notices.withoutPreReadCopies(this.work.detail(id));
  }

  securityReview(request: Request) {
    return reviewSecurity(request, this.config, this.work, this.store);
  }

  constructor(private readonly config: HubConfig, private readonly store: HubStore, options: {
    log?: (line: string) => void;
    authorize?: typeof authorize; now?: () => Date; assistantModel?: AssistantModel; assistantTools?: AssistantTool[]; pushFetch?: typeof fetch; quotaFetch?: typeof fetch; jevFetch?: JevFetch; funAsr?: FunAsrOptions;
    githubProjectApp?: GitHubProjectApp;
  githubDeliveryProvider?: typeof import("@lumio/platform").githubDelivery;
  } = {}) {
    const now = options.now ?? (() => new Date());
    if (config.vault) this.knowledge = new KnowledgeService(new FileKnowledgeRepository(config.vault, { stateDir: config.stateDir }));
    const id = (prefix: Parameters<typeof newId>[0]) => newId(prefix, now(), randomBytes);
    const jobs = new Jobs(store);
    this.artifacts = new SqliteArtifacts(store.db, join(config.stateDir, "files"));
    this.routineStore = new SqliteRoutineStore(store.db);
    this.routines = new ExecutionRoutines(this.routineStore, jobs, {
      text: msg, now, id: () => id("rtn"), lease: () => randomBytes(32).toString("base64url"),
      fingerprint: (value) => createHash("sha256").update(value).digest("hex"),
      runtimes: (time) => store.runtimes(time), localRuntime: config.localRuntime,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      validateWorkdir: (runtime, workdir) => {
        if (config.vault && runtime.registration.name === config.localRuntime && workdirInVault(config.vault, workdir)) {
          throw new HubError("INVALID", { key: "modules.working_directory_must_be_outside_the_knowledge_directory", args: [] });
        }
      },
    });
    const notifications = this.notifications = new Notifications(store, config.stateDir, { fetch: options.pushFetch, now, subject: config.publicUrl, signal: this.signal });
    this.jobActivity = new JobActivity(store, notifications);
    this.workStore = new class extends SqliteWorkStore {
      override putTurn(change: import("@lumio/schema").TaskTurnChange): void {
        super.putTurn(change);
        notifications.turn(this.task(change.task)!, change, this.turns(change.task).length);
      }
    }(store.db);
    store.projectForJob = job => job.project === undefined
      ? (job.spec.source?.task ? this.workStore.task(job.spec.source.task)?.project : undefined)
      : job.project ?? undefined;
    store.projectConcurrency = project => this.workStore.project(project)?.max_concurrent ?? 1;
    store.proposalCreated = proposal => {
      const operation = proposal.operation;
      const taskId = operation.op === "work.command" ? ("task" in operation.args.operation.args ? operation.args.operation.args.task : undefined) : undefined;
      notifications.proposal(proposal, taskId ? this.workStore.task(taskId)?.title : undefined);
      this.notices.proposal(proposal, taskId);
    };
    this.work = new WorkService(this.workStore, { text: msg, now, id, localRuntime: config.localRuntime, systemActor: store.workActor().id, job: id => jobs.get(id),
      auditPlan: (change, plan, checkpoint) => {
        const actor = store.actors().find(actor => actor.id === change.by)!;
        store.audit({ actor, label: actor.name }, JSON.stringify({ op: "work.task.plan.advance", task: change.task, plan,
          from: change.from.stage, stage: change.to.stage, turn: change.to, checkpoint }), "allow", plan.approved.proposal, "applied");
      },
      validateTarget: (target, source) => { validateTarget(this.store, config.localRuntime, target, now(), source); },
      dispatch: (task, input, round, to, previous, grant, interaction, account, coordinator) => this.dispatch(task, input, round, to, now(), previous, grant, interaction, account, coordinator),
      agentsForJobs: ids => {
        const jobs = store.executionStore.agentJobs(ids);
        if (!jobs.length) return new Map();
        const runtimes = new Map(store.runtimes(now()).map(runtime => [runtime.actor, runtime.registration.name]));
        const targets = new Map<string, string>();
        for (const job of jobs) {
          const name = runtimes.get(job.runtime);
          if (name) targets.set(job.id, `${job.engine}@${name}`);
        }
        return targets;
      },
      cancel: (task) => {
        const active = jobs.list(undefined, task).filter(job => !job.result && ["queued", "assigned", "running"].includes(job.status));
        for (const job of active) jobs.cancel(job.spec.id);
        return active[0]?.spec.id;
      },
    });
    this.projectOperations = new ProjectOperations(store, this.work);
    const installer = URL.parse(process.env.LUMIO_DELIVERY_MAC_INSTALLER_URL ?? "");
    const externalApp = projectGitHubAppSource(process.env, config.publicUrl);
    const managedPath = join(config.stateDir, "instance-github-app.json");
    const managedApp = projectGitHubAppSource({ LUMIO_GITHUB_APP_CONFIG_FILE: managedPath }, config.publicUrl);
    const githubApp = () => options.githubProjectApp ?? externalApp() ?? managedApp();
    const externalPath = process.env.LUMIO_GITHUB_APP_CONFIG_FILE;
    const managers = new GitHubOwner(store.db, () => {
      if (process.env.LUMIO_GITHUB_APP_ADMIN_PAIRING) return process.env.LUMIO_GITHUB_APP_ADMIN_PAIRING;
      try { return externalPath && readFileSync(externalPath + ".administrator", "utf8").trim(); } catch { return undefined; }
    });
    this.githubAccount = new GitHubAccount(store, this.work, githubApp, managers, config.publicUrl);
    this.instanceGitHub = new InstanceGitHub(config.publicUrl, managedPath, () => !!githubApp(), identity => managers.reference(identity),
      () => undefined, fetch, identity => managers.manages(identity),
      (login,grant,client) => this.githubAccount.adopt(login,grant,client));
    this.projectDeliverySetup = new ProjectDeliverySetup(store, this.work, this.projectOperations, githubApp,
      installer?.protocol === "https:" && !installer.username && !installer.password ? installer.href : undefined,
      this.instanceGitHub);
    this.hubGitDelivery = new HubGitDelivery(store, this.projectOperations, this.projectDeliverySetup, now, options.githubDeliveryProvider);
    this.assistantWork = new AssistantWork(store, config);
    this.workCommands = new WorkCommands(this.assistantWork, store, this.work, this.workStore, new TaskTopics(this, store, options.authorize ?? authorize), options.authorize ?? authorize, config.localRuntime, now,
      project => this.projectOperations.managedGit(project));
    store.reconcileHelpers = runtime => this.workCommands.reconcileHelpers(runtime);
    store.requiresHelperAccess = job => !!store.db.query("SELECT 1 FROM work_helper_runs WHERE job=?").get(job);
    this.resources = new Resources(this, store, config, options.authorize ?? authorize);
    this.capabilities = new Capabilities(this, store, config, options.authorize);
    this.assistantStore = new SqliteAssistantStore(store.db);
    this.assistantMain = new AssistantMainConversations(store, this.assistantStore);
    this.deskStore = new DeskStore(store.db);
    this.workbench = new WorkbenchTools(this.assistantMain, this.assistantStore, this.resources, this.deskStore);
    this.ai=new AIConfigurationService(store.aiStore,config.assistantModel);
    this.approvalSummaries = new ApprovalSummaries(this.ai, config.approvalSummaryProfile);
    this.semantic = new SemanticSearch(config, owner => {
      const id = this.inbox?.embeddingProfile(owner);
      if (!id) return;
      const resolved = this.ai.get(owner, id);
      return { ...resolved, key: this.ai.store.secret(resolved.connection.id) };
    }, this.signal);
    this.ai.migrateLegacy(store.actors().filter(actor => actor.role === "human").map(actor => actor.id));
    this.ai.store.installConversationPurge();
    if (config.personal) {
      const personal = config.personal;
      this.personal = new Personal(store.db, personal,
        () => !!(options.assistantModel || this.ai.defaultAssistantProfile(personal.owner) || config.assistantModel),
        id => !!this.workStore.task(id), now, this.signal, {
          main: () => this.assistantMain.mainConversation(personal.owner),
          archived: () => this.deskStore.archivedTurns(personal.owner),
          model: () => {
            if (options.assistantModel) return options.assistantModel;
            const profile = this.ai.defaultAssistantProfile(personal.owner);
            return profile ? this.ai.model(personal.owner, profile).model : configuredModel(config.assistantModel);
          },
        });
    }
    this.decisionGate = new DecisionGate(this.ai.decisionGate, {
      signal: this.signal,
      timeoutMs: config.decisionGateTimeoutMs,
      minConfidence: config.decisionGateMinConfidence,
      fetch: options.jevFetch,
      meter: usage => {
        const actor = store.decisionGateActor();
        store.audit({ actor, label: "decision-gate" }, "decision.gate", "allow", undefined, JSON.stringify(usage));
      },
    });
    this.notices = new Notices(store, this, now, this.signal);
    // A1-8 / A1-9：后台巡检与提前探索。探索优先用人的 API Profile，没有时用 Hub 的旧 API 设置。
    this.explorations = new Explorations(store, this,
      () => options.assistantModel ?? (config.assistantModel ? configuredModel(config.assistantModel) : undefined),
      { max_tokens: config.explorationMaxTokens, max_ms: config.explorationMaxMs }, now, this.signal);
    const actions=new ResearchActions(store,(row,previous)=>{
      const record=this.assistantStore.receipt(row.owner,row.request);
      if(!record || record.turn!==row.turn)return [];
      const input=ResearchInput.parse(JSON.parse(record.input));
      const profile=this.native.foreground(row.owner).effective;
      return [...this.capabilities.tools(row.turn),
        ...writingTools(config,store,this,options.authorize??authorize,now,input,row,previous),
        webSearchTool(()=> {
          if(!profile)return;
          const {model}=this.ai.model(row.owner,profile);
          return model.searchWeb.bind(model);
        })];
    });
    this.research = new ParallelResearch(store,this,now,actions);
    this.readings = new Readings(store, this, config.localRuntime, now, config.readingEndpoints);
    this.watchdog = new Watchdog(store, this.notices, () => this.workStore.tasks(), config.watchdogIntervalMinutes * 60_000, now);
    this.funAsr = new FunAsr(options.funAsr, this.signal);
    // Work's live database projects are public; the knowledge vault is never consulted.
    this.speech = new SpeechConfiguration(new SqliteSpeechStore(store.db), this.ai.store, this.funAsr,
      () => this.work.projects().map(project => project.title), now);
    this.native=new NativeAssistant(this.ai.store,this,store,config,{ fetch: options.quotaFetch, now });
    this.recovery=new MainRecovery(store,this,now,options.authorize??authorize);
    this.publications = new TypstPublications(store, this, config, options.authorize ?? authorize, now);
    this.delivery=new AssistantDelivery(store,this,()=> {
      const model=options.assistantModel ?? (config.assistantModel ? configuredModel(config.assistantModel) : undefined);
      return model && { model, settings:{ model:config.assistantModel?.model ?? "default" } };
    },now);
    this.shared=new SharedInput(config,store,this,options.authorize??authorize,now);
    const workspace = new Workspace(store.db,now);
    this.markdown = new AssistantMarkdownStore(store.db,now);
    const assistantContext: AssistantContext = {
      behaviorForTurn:(input,scope,pi)=>{
        const {read,versions}=this.markdown.snapshot(scope.owner);
        if (!pi && ![...versions.keys()].some(path=>path.startsWith("skills/"))) return {read};
        const decide=options.authorize??authorize;
        const tools=workspaceTools(workspace,store,this,decide,input,scope,versions);
        if (pi) return {read,piTools:[...tools,...delegateTools(store,this,decide,config.assistantWorkOwner,input,scope)]};
        const list=tools.find(tool=>tool.spec.name==="workspace__list");
        const load=tools.find(tool=>tool.spec.name==="workspace__read");
        if (!list || !load) return {read};
        return {read,workspace:async({path,offset},ctx)=>{
          if (path===undefined) return list.execute({prefix:"skills/",offset},ctx);
          if (typeof path!=="string" || !path.startsWith("skills/")) return {error:"not_found"};
          return load.execute({path},ctx);
        }};
      },
      text: msg, now, id, toolActor: store.assistantActor(),
      glance: {
        claim: (owner, glance, message) => { this.glances.claim(glance, owner, "message", message); },
        finish: (owner, glance, message, decision) => this.voiceIdeas.finish(owner, glance, message, decision),
        context: (owner, glance, message) => glanceChat(this.glances.get(glance, owner), message, this.inbox, this.glances),
      },
      allowVoiceActions: true,
      recordIdea: (owner, turn, user, glance) => this.voiceIdeas.record(owner, turn, user, glance),
      resolveModel: (profile, owner) => this.ai.model(owner, profile),
      // 注入的模型只用于测试，与个人对话一致，优先于账号默认。
      ...(options.assistantModel ? {} : { defaultProfile: (owner: string) => this.ai.defaultAssistantProfile(owner) }),
      // First request only. End the scope before invoking tools or the model.
      prepare: run => withIndexReads(async finish => {
        const start = performance.now();
        let last = start, turn: string | undefined, closed = false;
        const stages: Record<string, number> = {};
        return run((phase, id) => {
          if (closed) return;
          const now = performance.now();
          turn ??= id;
          stages[phase] = Math.round((now - last) * 10) / 10;
          last = now;
          if (phase !== "snapshot") return;
          closed = true;
          const index = finish();
          // No message text, paths, identities or resource identifiers.
          try {
            (options.log ?? console.log)(JSON.stringify({event:"context_prepared", turn,
              elapsed_ms:Math.round(now - start), stages_ms:stages, index}));
          } catch { /* Diagnostics cannot change delivery. */ }
        });
      }),
      contextWindow: config.contextWindow,
      skillMode: process.env.LUMIO_ASSISTANT_SKILLS === "legacy" ? "legacy"
        : process.env.LUMIO_ASSISTANT_SKILLS === "examples" ? "examples"
        : process.env.LUMIO_ASSISTANT_SKILLS === "focused" ? "focused" : "stable",
      workbench: new AssistantWorkbenchAnchors(this, store, this.assistantMain, this.notices),
      personalInstructions: (input, scope) => this.assistantMain.isMain(scope.owner, scope.conversation)
        ? this.personal?.instructions(scope.owner, input) : undefined,
      toolsForTurn: (input, scope, previousReply) =>
        this.assistantMain.isMain(scope.owner, scope.conversation) ? [this.delivery.tool(scope.owner,scope.conversation), ...this.readings.tools(input, scope), ...topicTools(this,store,options.authorize??authorize,now,input,scope), ...writingTools(config,store,this,options.authorize??authorize,now,input,scope,previousReply),...(this.personal?.tools(input, scope) ?? [])] : [],
      archivedTurns: owner => this.deskStore.archivedTurns(owner),
      utterances:(owner,conversation,turns)=>this.delivery.recent(owner,conversation,turns),
      workReplies:(owner,conversation,turns)=>this.assistantWork.replies(owner,conversation,turns),
      dependency:(owner,conversation,request)=>this.research.dependency(owner,conversation,request),
      coordinate:(turn,call,tool,args,run)=>actions.execute(turn,"fast",call,tool,args,run),
      steer:turn=>this.assistantStore.inputs.deliveries.claim(turn,"fast"),
      delivered:(turn,seq)=>this.assistantStore.inputs.deliveries.move(turn,"fast",seq,"sent","delivered"),
      allowParallelVoice: owner => !this.native.foreground(owner).session,
      foreground: (owner,turn) => this.native.target(owner,turn),
      native: {
        validate: (conversation, request) => this.native.validate(conversation, request),
        run: this.native.run,
        cancel: conversation => this.native.cancelConversation(conversation),
      },
    };
    this.assistant = new WorkbenchAssistant(this.assistantStore, options.assistantModel ?? configuredModel(config.assistantModel),
      [...this.capabilities.tools(), VoiceIdeas.tool(() => this.voiceIdeas),
        ...(config.vault ? [VoiceIdeas.saveTool(() => this.voiceIdeas)] : []), ...(options.assistantTools ?? [])], assistantContext, this.assistantMain, this.workbench);
    this.assistant.recover();
    this.reconcile();
    let nextEmbedding = 0;
    this.personal?.tick();
    this.timer = setInterval(() => {
      if (!this.draining) void this.recovery.drain()?.catch(()=>{ /* Receipt check precedes every retry. */ });
      void this.delivery.drain()?.catch(()=>{ /* The durable event remains pending. */ });
      this.personal?.tick();
      if (now().getTime() >= nextEmbedding) {
        nextEmbedding = now().getTime() + 10_000;
        void this.noteMemory?.drain()?.catch(()=>{ /* durable leases expire and retry */ });
        void this.semantic.refresh(store.actors().filter(actor => actor.role === "human").map(actor => actor.id));
      }
      try { this.reconcile(); } catch { /* Persisted pending results remain for the next pass. */ }
      try { this.jobActivity.sweep(now()); } catch { /* Retry the next interval. */ }
      try { this.native.usage.tick(); } catch { /* The next tick can retry quota collection. */ }
      void this.notifications.drain().catch(() => {});
      void this.notices.drain().catch(() => { /* Pending sources are retained for the next pass. */ });
      try { this.readings.expireQueued(); } catch { /* Check unclaimed work again on the next tick. */ }
      try { this.watchdog.tick(); } catch { /* The next interval reads the current state again. */ }
      void this.explorations.drain().catch(() => { /* Failures are recorded on the exploration. */ });
      void this.assistant.drainWorkbenchSummaries(this.signal).catch(() => { /* The durable queue retains the source range. */ });
    }, 1000);
  }
  async undo(callId: string, identity: Identity, requestId: string): Promise<WorkCommandResult> {
    // Resolve only within the owner's conversations; the caller cannot undo another owner's tools.
    const call = this.assistant.conversations(identity.actor.id).flatMap(conversation =>
      this.assistant.detail(conversation.id, identity.actor.id).turns.flatMap(turn => this.assistantStore.calls(turn.id))).find(value => value.id === callId);
    const change = call?.change;
    if (!call || call.status !== "succeeded" || !change?.before || !change.after_revision || !["work.task.update", "work.project.update"].includes(change.capability)) {
      throw new HubError("INVALID", { key: "assistant.undo.unavailable", args: [] });
    }
    const task = change.capability === "work.task.update";
    const outcome = await this.capabilities.execute(change.capability, { [task ? "task" : "project"]: change.target,
      expected_revision: change.after_revision, patch: change.before }, identity, requestId);
    this.assistantStore.putCall({ ...call, change: { ...change, undone: change.undone ?? { at: new Date().toISOString(), by: identity.actor.id } } });
    return outcome.result as WorkCommandResult;
  }
  private dispatch(task: WorkTask, input: string, round: number, to: string | undefined, now: Date, previousJob?: string | null, grant?: AgentRun["permissions"], interaction?: AgentRun["interaction"], account?: JobAccountSelection, coordinator?: Job) {
    const target = AgentTarget.safeParse(to);
    if (!target.success) throw new HubError("INVALID", { key: "modules.specify_an_agent_e_g_pi_server", args: [] });
    const stage = task.plan?.plan.stages.find(stage => stage.id === task.plan?.stage);
    const agentStage = stage?.kind === "agent" ? stage : undefined;
    const restrictedRound = Boolean(agentStage || grant || task.grants);
    const [agent, device = this.config.localRuntime] = target.data.split("@");
    const runtime = this.store.runtimes(now).find(value => value.registration.name === device);
    if (!runtime) {
      if (restrictedRound) throw new PlanDispatchUnavailable({ key: "target.stage_runtime_missing", args: [to] });
      throw new HubError("INVALID", { key: "modules.the_specified_runtime_is_not_registered_pair_it_first", args: [] });
    }
    const engine = runtime.registration.engines.find(value => value.name === agent);
    if (!engine) {
      if (restrictedRound) throw new PlanDispatchUnavailable({ key: "target.stage_engine_missing", args: [agent, device] });
      throw new HubError("INVALID", { key: "modules.selected_agent_is_not_registered_on_runtime", args: [] });
    }
    const project = task.project ? this.work.project(task.project) : undefined;
    const managed = project && this.projectOperations.managedGit(project.id);
    const trusted = !restrictedRound && !task.plan && !coordinator && !managed && !interaction &&
      this.assistantWork.trusted(task.id, runtime.actor, engine.name);
    const base = agentStage ?? task.grants ?? (trusted ? { access: "full" as const, git: true } : undefined);
    const permissions = grant ? mergeStageGrant(base, grant) : base;
    const options: Pick<AgentRun, "permissions" | "hooks"> = permissions
      ? stageDispatchOptions({ ...permissions, hooks: agentStage?.hooks }, runtime, engine) : {};
    const mode = interaction ?? agentStage?.interaction;
    if (engine.name === "antigravity" && (mode || account?.connection || options.permissions?.git || (options.permissions?.access ?? "write") !== "write")) {
      throw new PlanDispatchUnavailable({ key: "target.antigravity_unsupported", args: [] });
    }
    const intent: AgentRun = { kind: "agent", engine: engine.name, prompt: input, ...(mode ? { interaction: mode } : {}), ...options };
    const binding = authorizeJobAccount(this.store, runtime, intent, account);
    if (mode && !checkJobInteraction(this.store, runtime.actor, intent, now, Boolean(binding))) {
      throw new PlanDispatchUnavailable({ key: "jobs.interaction_unavailable", args: [] });
    }
    const scope = mode ? this.store.jobActivity.engines(runtime.actor).find(capability => capability.engine === engine.name)?.sandbox ?? engine.sandbox : engine.sandbox;
    const roundScope = roundPermissions(scope, options.permissions, restrictedRound || !!trusted);
    const requestHint = msg(runtime.registration.features?.includes("permission_request") && runtime.registration.features.includes("stage_permissions")
      ? "modules.round_permission_request" : "modules.round_permission_question");
    const workdir = task.workdir ?? project?.workdir ?? "~";
    const jobs = new Jobs(this.store);
    const priorJobs = jobs.list(undefined, task.id);
    const originalWorkspace = priorJobs.find(job => job.spec.worktree);
    let worktree: import("@lumio/schema").JobSpec["worktree"];
    if (managed && !project.auto_worktree) throw new PlanDispatchUnavailable({ key: "jobs.worktree_configuration", args: [] });
    if (project?.auto_worktree) {
      if (!project.workdir || task.workdir && task.workdir !== project.workdir) {
        throw new PlanDispatchUnavailable({ key: "jobs.worktree_configuration", args: [] });
      }
      if (!runtime.registration.features?.includes("project_worktree")) {
        throw new PlanDispatchUnavailable({ key: "jobs.worktree_unsupported", args: [] });
      }
      if (managed && (engine.name !== "codex" || scope !== "os" || !runtime.registration.features?.includes(MANAGED_GIT_FEATURE))) {
        throw new PlanDispatchUnavailable({ key: "project-operation.managed-runtime", args: [] });
      }
      if (managed && (options.permissions?.git || options.permissions?.access === "full")) {
        throw new PlanDispatchUnavailable({ key: "project-operation.managed-permissions", args: [] });
      }
      worktree = { project: project.id, task: task.id, base: project.worktree_base ?? "origin/main",
        ...(managed ? { managed_git: true } : {}),
        ...(priorJobs.some(job => job.spec.worktree && job.result?.workspace) ? { reuse: true } : {}) };
    }
    if (originalWorkspace && (!worktree || originalWorkspace.spec.runtime !== runtime.actor
      || originalWorkspace.spec.workdir !== workdir || originalWorkspace.spec.worktree?.project !== worktree.project
      || originalWorkspace.spec.worktree.base !== worktree.base)) {
      throw new PlanDispatchUnavailable({ key: "jobs.worktree_binding_changed", args: [] });
    }
    if (mode) requireLocalInteractiveWorkdir(this.config, runtime.registration.name, workdir);
    else if (this.config.vault && runtime.registration.name === this.config.localRuntime && workdirInVault(this.config.vault, workdir)) {
      throw new HubError("INVALID", { key: "modules.working_directory_must_be_outside_the_knowledge_directory", args: [] });
    }
    const previous = previousJob === undefined ? priorJobs.at(-1) : previousJob ? jobs.get(previousJob) : undefined;
    if (grant && (!previous || previous.spec.runtime !== runtime.actor || previous.spec.run.kind !== "agent"
      || previous.spec.run.engine !== engine.name || previous.spec.workdir !== workdir)) {
      throw new PlanDispatchUnavailable({ key: "work.permission_context_changed", args: [] });
    }
    if (coordinator) {
      const prior = coordinator.spec;
      const unchanged = prior.run.kind === "agent" && prior.runtime === runtime.actor && prior.run.engine === engine.name
        && coordinator.project === (project?.id ?? null) && prior.workdir === workdir && prior.run.model === task.model
        && prior.run.interaction === mode && prior.timeout_seconds === (task.timeout_minutes ?? 120) * 60
        && JSON.stringify(prior.gpus) === JSON.stringify(task.gpus)
        && JSON.stringify(prior.run.permissions) === JSON.stringify(options.permissions)
        && JSON.stringify(prior.run.hooks) === JSON.stringify(options.hooks)
        && prior.worktree?.base === worktree?.base && prior.worktree?.managed_git === worktree?.managed_git
        && sameJobAccount(this.store, coordinator, binding);
      if (!unchanged) throw new PlanDispatchUnavailable({ key: "work.helper_resume_changed", args: [] });
    }
    let session: AgentRun["session"];
    if (previous?.spec.run.kind === "agent" && (engine.name !== "antigravity" || previous.spec.workdir === workdir) && Boolean(previous.spec.worktree) === Boolean(worktree) && sameJobAccount(this.store, previous, binding) && previous.spec.run.engine === engine.name && previous.spec.run.interaction === mode && previous.spec.runtime === runtime.actor && previous.result?.session_id) {
      session = { id: previous.result.session_id, resume: true };
    } else if (engine.name === "pi" || engine.name === "claude-code") session = { id: randomUUID(), resume: false };
    const prefix = stage?.kind === "agent" ? `Lumio stage ID: ${stage.id}\n` : "";
    const roundInstructions = [
      ...(worktree?.managed_git ? [msg("project-operation.managed-hint")] : []),
      requestHint,
      ...(project?.helpers ? [msg("work.helper_dispatch_instruction")] : []),
    ].join("\n");
    const job = jobs.create({ runtime: runtime.actor, project: project?.id ?? null, worktree, workdir, timeout_seconds: (task.timeout_minutes ?? 120) * 60,
      ...(task.gpus ? { gpus: task.gpus } : {}), source: { task: task.id, round, ...(previous ? { previous: previous.spec.id } : {}) },
      run: { kind: "agent", engine: engine.name, ...(mode ? { interaction: mode } : {}), ...(task.model ? { model: task.model } : {}), ...(session ? { session } : {}), ...options,
        prompt: prefix + msg("modules.you_are_completing_round_of_a_user_task_work_only_in_the_working_dir", round, roundScope, input, roundInstructions) },
    }, now);
    this.assistantWork.bind(job, task.id, task.title, round);
    if (binding) this.store.jobActivity.bindAccount({ ...binding, job: job.spec.id });
    return job;
  }
  reconcile(): void {
    const jobs = new Jobs(this.store);
    for (const execution of this.workStore.executions().filter((value) => !value.applied)) {
      try {
        const job = jobs.get(execution.job);
        this.store.db.transaction(() => {
          const before = this.workStore.turns(execution.task).length;
          if (this.workCommands.applyWorkResult(job) || !job.result) return;
          const required = this.workStore.turns(execution.task).slice(before).some(change =>
            change.to.holder === "human" && (RESPONSE_REASONS as readonly string[]).includes(change.to.reason));
          this.notices.round(job, execution.task, required);
        })();
      }
      catch (cause) { if (!(cause instanceof HubError && cause.code === "NOT_FOUND") && !(cause instanceof CoreError)) throw cause; }
    }
    this.workCommands.resumeCoordinators();
  }
  runtimeRound(job: Job): void {
    // Reading delivery is private to the originating assistant owner.
    if (job.spec.run.kind === "reading") return this.readings.changed(job.spec.id);
    const task = job.spec.source?.task;
    if (task && this.workStore.executions(task).some(execution => execution.job === job.spec.id)) return;
    this.notices.round(job);
  }
  stop(): void { clearInterval(this.timer); this.stopped.abort(); this.store.proposalCreated = undefined; }
}
