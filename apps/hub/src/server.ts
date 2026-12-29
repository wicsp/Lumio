import { LensRelay } from "./lens.ts";
import { TopicCards } from "./topic-card.ts";
import { Revisions } from "./revisions.ts";
import { NoteMemory } from "./note-memory.ts";
import { VersionStore } from "@lumio/storage";
import { AiNotes } from "./ai-notes.ts";
import { VoiceIdeas } from "./voice-ideas.ts";
import { KNOWLEDGE_ROUTES, KnowledgeAuthoring, type PaperFetch } from "./knowledge-authoring.ts";
import { withLanguage, errorMessage, text as msg } from "./messages.ts";
import { language, type Language } from "@lumio/platform";
import { browserAllowed, browserDenied, webResponse, webFileResponse, type HubWeb, type HubWebFile } from "./web.ts";
import { Pairing, handlePairing } from "./pairing.ts";
import { Privileged, handlePrivileged } from "./privileged.ts";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { CoreError } from "@lumio/foundation";
import { checkLinks, noteLinks, searchNotes, showNote, type SearchOptions } from "@lumio/storage";
import { ApiError, NOTE_TYPES, type ApiErrorCode } from "@lumio/schema";
import { version } from "./version.ts";
import { startVaultWatch, type WatchOptions } from "./watch.ts";
import { handleOperation, type OperationOptions } from "./operations.ts";
import { handleJobs } from "./jobs.ts";
import { handleRuntime } from "./runtime.ts";
import { UpdateArtifacts } from "./update-artifacts.ts";
import { notifyRuntimeUpdate } from "./runtime-updates.ts";
import { authorize, PAIRING_OPERATIONS, type PairingOperation } from "./authorize.ts";
import { localHubUrl, networkWarning, rememberLocalRuntime, type HubConfig } from "./config.ts";
import { HubError } from "./errors.ts";
import { HubStore, type Identity } from "./store.ts";
import { Jobs } from "./jobs.ts";
import type { RoutineHooks } from "./jobs.ts";
import { BusinessModules } from "./modules.ts";
import { SPEECH_PATH, BINDINGS_PATH, VOCABULARY_PATH } from "./speech-config.ts";
import { SpeechSessions, type SpeechSocketData } from "./speech.ts";
import type { FunAsrOptions } from "./fun-asr.ts";
import type { GitHubProjectApp } from "./github-project-app.ts";
import type { JevFetch } from "./jev.ts";
import { AssistantConfiguration } from "./assistant-config.ts";
import { ImageHosting, type ImageHostingSend } from "./image-hosting.ts";
import { InboxProxySettings } from "./inbox-proxy-settings.ts";
import { configuredModel } from "./assistant-model.ts";
import { V2_ROUTES, handleV2 } from "./v2.ts";
import { Inbox, type InboxOptions } from "./inbox.ts";
import { Collections } from "./collections.ts";
import { Glances } from "./glances.ts";
import { Trash } from "./trash.ts";
import { WriteCoordinator } from "./coordinator.ts";
import type { AssistantModel, AssistantTool } from "@lumio/assistant";
import { KnowledgeService } from "@lumio/knowledge";
import { FileKnowledgeRepository, acquireStateLease } from "@lumio/storage";

// Routes share authentication, authorization and logging before dispatch.
export const ROUTES = [
  ...KNOWLEDGE_ROUTES,
  { operation: "runtime.invite", method: "POST", pattern: /^\/v2\/setup\/runtime-invites$/, path: "/v2/setup/runtime-invites" },
  { operation: "client.invite", method: "POST", pattern: /^\/v2\/setup\/client-invites$/, path: "/v2/setup/client-invites" },
  { operation: "runtime.join", method: "POST", pattern: /^\/v2\/setup\/runtime\/join$/, path: "/v2/setup/runtime/join" },
  { operation: "client.join", method: "POST", pattern: /^\/v2\/setup\/client\/join$/, path: "/v2/setup/client/join" },
  { operation: "runtime.signing-key", method: "GET", pattern: /^\/v2\/setup\/runtime\/signing-key$/, path: "/v2/setup/runtime/signing-key" },
  { operation: "runtime.remove", method: "DELETE", pattern: /^\/v2\/execution\/runtimes\/([^/]+)$/, path: "/v2/execution/runtimes/<name>" },
  { operation: "runtime.privileged.status", method: "GET", pattern: /^\/v1\/runtime\/privileged\/([^/]+)$/, path: "/v1/runtime/privileged/<id>" },
  { operation: "runtime.privileged.report", method: "POST", pattern: /^\/v1\/runtime\/privileged$/, path: "/v1/runtime/privileged" },
  { operation: "runtime.job-activity", method: "POST", pattern: /^\/v1\/runtime\/job-activity\/sync$/, path: "/v1/runtime/job-activity/sync" },
  { operation: "job.activity.read", method: "GET", pattern: /^\/v2\/execution\/activity\/capabilities$/, path: "/v2/execution/activity/capabilities" },
  { operation: "job.activity.attention", method: "GET", pattern: /^\/v2\/execution\/attention$/, path: "/v2/execution/attention" },
  { operation: "job.activity.read", method: "GET", pattern: /^\/v2\/execution\/jobs\/(job_[0-9A-HJKMNP-TV-Z]{26})\/(live|events)$/, path: "/v2/execution/jobs/<job>/activity" },
  { operation: "job.activity.actions", method: "POST", pattern: /^\/v2\/execution\/jobs\/(job_[0-9A-HJKMNP-TV-Z]{26})\/actions$/, path: "/v2/execution/jobs/<job>/actions" },
  { operation: "job.submit", method: "POST", pattern: /^\/v2\/execution\/jobs$/, path: "/v2/execution/jobs" },
  { operation: "job.cancel", method: "POST", pattern: /^\/v2\/execution\/jobs\/([^/]+)\/cancel$/, path: "/v2/execution/jobs/<job>/cancel" },
  { operation: "runtime.ack", method: "POST", pattern: /^\/v1\/runtime\/ack$/, path: "/v1/runtime/ack" },
  { operation: "runtime.results", method: "POST", pattern: /^\/v1\/runtime\/results$/, path: "/v1/runtime/results" },
  { operation: "runtime.register", method: "POST", pattern: /^\/v1\/runtime\/register$/, path: "/v1/runtime/register" },
  { operation: "runtime.sync", method: "POST", pattern: /^\/v1\/runtime\/sync$/, path: "/v1/runtime/sync" },
  { operation: "runtimes", method: "GET", pattern: /^\/v2\/execution\/runtimes$/, path: "/v2/execution/runtimes" },
  { operation: "operations", method: "POST", pattern: /^\/v2\/approval\/privileged$/, path: "/v2/approval/privileged" },
  // The preceding release of Runtime can still request an elevated command.
  { operation: "operations", method: "POST", pattern: /^\/v1\/operations$/, path: "/v1/operations" },
  { operation: "actors", method: "GET", pattern: /^\/v2\/system\/actors$/, path: "/v2/system/actors" },
  { operation: "proposals", method: "GET", pattern: /^\/v2\/approval\/proposals$/, path: "/v2/approval/proposals" },
  { operation: "proposal.accept", method: "POST", pattern: /^\/v2\/approval\/proposals\/([^/]+)\/accept$/, path: "/v2/approval/proposals/<id>/accept" },
  { operation: "proposal.reject", method: "POST", pattern: /^\/v2\/approval\/proposals\/([^/]+)\/reject$/, path: "/v2/approval/proposals/<id>/reject" },
  { operation: "status", pattern: /^\/v2\/system\/status$/, path: "/v2/system/status" },
  { operation: "health", pattern: /^\/health$/, path: "/health" },
  { operation: "search", pattern: /^\/v2\/knowledge\/search$/, path: "/v2/knowledge/search" },
  { operation: "check", pattern: /^\/v2\/knowledge\/check$/, path: "/v2/knowledge/check" },
  { operation: "links", pattern: /^\/v2\/knowledge\/notes\/([^/]+)\/links$/, path: "/v2/knowledge/notes/<reference>/links" },
  { operation: "show", pattern: /^\/v2\/knowledge\/notes\/([^/]+)$/, path: "/v2/knowledge/notes/<reference>" },
] as const;
const STATUS: Record<ApiErrorCode, number> = { INVALID: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, INTERNAL: 500 };

async function startHubInstance(config: HubConfig, options: {
  web?: HubWeb;
  log?: (line: string) => void;
  now?: () => Date;
  authorize?: typeof authorize;
  watch?: WatchOptions;
  operations?: OperationOptions;
  assistantHome?: string;
  assistantFetch?: typeof fetch;
  paperFetch?: PaperFetch;
  inbox?: InboxOptions;
  imageHostingSend?: ImageHostingSend;
  pushFetch?: typeof fetch;
  quotaFetch?: typeof fetch;
  jevFetch?: JevFetch;
  funAsr?: FunAsrOptions;
  githubProjectApp?: GitHubProjectApp;
  githubDeliveryProvider?: typeof import("@lumio/platform").githubDelivery;
  assistantModel?: AssistantModel;
  assistantTools?: AssistantTool[];
} = {}) {
  if (config.vault && !(await stat(config.vault)).isDirectory()) throw new HubError("INVALID", { key: "server.lumio_vault_must_be_a_directory", args: [] });
  config = { ...config, localRuntime: await rememberLocalRuntime(config.stateDir, config.localRuntime) };
  const store = await HubStore.open(config.stateDir);
  const knowledge = config.vault ? new KnowledgeService(new FileKnowledgeRepository(config.vault, { stateDir: config.stateDir })) : undefined;
  const privileged = new Privileged(store, options.now);
  const log = options.log ?? console.log;
  const warning = networkWarning(config);
  if (warning) log(warning);
  const decide = options.authorize ?? authorize;
  let server: Bun.Server<SpeechSocketData>;
  const lens = new LensRelay(store, options.now);
  const pairing = new Pairing(store, config, () => localHubUrl(config.hostname, server.port!), options.now);
  let vaultWatch: Awaited<ReturnType<typeof startVaultWatch>> | undefined;
  let modules: BusinessModules | undefined;
  const hooks: RoutineHooks = {
    plans: (actor) => modules?.routines.plans(actor) ?? [],
    adopt: (actor, id, now, lease, offer) => modules?.routines.adopt(actor, id, now, lease, offer),
  };
  try {
    const assistantConfig = new AssistantConfiguration({ home: options.assistantHome ?? config.assistantHome, external: config.assistantModel, fetch: options.assistantFetch,
      reload: model => modules!.assistant.setModel(configuredModel(model)) });
    const model = await assistantConfig.load();
    modules = new BusinessModules({ ...config, assistantModel: model }, store, options);
    modules.assistantConfig = assistantConfig;
    await modules.artifacts.recover();
    const writes = new WriteCoordinator();
    const journal=config.vault ? new VersionStore(store.db,config.vault,{stateDir:config.stateDir}) : undefined;
    vaultWatch = config.vault ? await startVaultWatch(config, { ...options.watch, log, onNote:async path=>{
      await options.watch?.onNote?.(path);
      await journal?.observe(path);
    } }) : {
        exclusive: <T>(action: () => Promise<T>) => writes.exclusive(action),
        notify: (_path: string) => {}, issue: (_path: string, line: string) => log(line), drain: () => writes.drain(),
        status: async () => ({ watching: false, last_full_sync: null, pending_files: 0, issues: [] }), stop: () => writes.drain(),
      };
    const watch = vaultWatch;
    if (config.vault) modules.aiNotes = new AiNotes(config, store, modules.resources,
      action => watch.exclusive(action), (path, message) => watch.issue(path, message), options.now ?? (() => new Date()));
    const now = options.now ?? (() => new Date());
    const inboxProxy = await InboxProxySettings.open(config.stateDir);
    modules.imageHosting = await ImageHosting.open(config, store, options.imageHostingSend);
    modules.glances = new Glances(config, store, modules.artifacts, action => watch.exclusive(action), () => server.port!, now);
    const collectionModel = (owner: string) => {
      if (options.assistantModel) return { model: options.assistantModel, settings: { model: "default" } };
      const profile = modules!.ai.defaultAssistantProfile(owner);
      if (profile) return modules!.ai.model(owner, profile);
      if (model) return { model: configuredModel(model), settings: { model: model.model } };
    };
    modules.markdownModel = collectionModel;
    modules.topicCards = new TopicCards(modules,store,collectionModel,decide);
    const inbox = modules.inbox = new Inbox(config, store, modules.ai, () => modules!.trash,
      action => watch.exclusive(action), now, (path, message) => watch.issue(path, message), inboxProxy, { ...options.inbox, titleModel: collectionModel },
      capture => modules!.notices.capture(capture), modules.glances, modules.artifacts);
    modules.trash = new Trash(config, store, modules, action => watch.exclusive(action), now, (path, message) => watch.issue(path, message), inbox);
    if (config.vault) {
      modules.revisions=new Revisions(config,store,modules,action=>watch.exclusive(action),collectionModel,decide);
      modules.noteMemory=new NoteMemory(config,store,modules,collectionModel,now,decide);
      await modules.revisions.recover();
    }
    await modules.trash.sweep();
    modules.trash.start();
    const authoring = modules.collectionAuthoring = new KnowledgeAuthoring(config, store, action => watch.exclusive(action),
      (path, message) => watch.issue(path, message), options.paperFetch, modules.semantic);
    modules.collections = new Collections(store, modules, config, () => options.inbox?.network ?? inboxProxy.network(), now, collectionModel);
    modules.voiceIdeas = new VoiceIdeas(config, store, modules.assistantStore, modules.glances, authoring, modules.resources);
    const speech = new SpeechSessions(modules.speech, modules.funAsr, store, options.now ?? (() => new Date()), log);
    const updateArtifacts = new UpdateArtifacts(config.stateDir, store.runtimeVersion);
    const handle = async (request: Request, server: Bun.Server<SpeechSocketData>, lang: Language, url: URL, file: HubWebFile | undefined): Promise<Response | undefined> => {
        const start = performance.now();
        const time = new Date().toISOString();
        let identity: Identity | null = null;
        let status = 500;
        // Logging uses route templates, so references (or secrets in a URL) cannot leak.
        const v2 = V2_ROUTES.find((route) => request.method === route.method && route.pattern.test(url.pathname));
        const route = v2 ?? ROUTES.find((route) => request.method === ("method" in route ? route.method : "GET") && route.pattern.test(url.pathname));
        const speechPath = [SPEECH_PATH, VOCABULARY_PATH, BINDINGS_PATH].includes(url.pathname);
        const lensPath = request.method === "POST" && ["/v2/lens/control", "/v2/lens/receive"].includes(url.pathname);
        const path = lensPath ? url.pathname : speechPath ? url.pathname : route && "path" in route ? route.path
          : route ? `/v2/knowledge/${route.operation.split(".")[1]}` : "<unmatched>";
        let clientIp = server.requestIP(request)?.address ?? null;
        if (config.trustedProxy && clientIp === config.trustedProxy) {
          const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
          if (forwarded && isIP(forwarded)) clientIp = forwarded;
        }
        try {
          if (!browserAllowed(request, config, server.port!)) { status = 403; return browserDenied(); }
          if (url.pathname === SPEECH_PATH && request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            if (!server.upgrade(request, { data: { lang } })) {
              throw new HubError("INVALID", { key: "speech.upgrade_failed", args: [] });
            }
            status = 101;
            return undefined;
          }
          if (url.pathname === "/github-app/register" && request.method === "GET") {
            const response = modules!.instanceGitHub.registrationPage(url.searchParams.get("state"), (options.now ?? (() => new Date()))());
            status = response.status;
            return response;
          }
          if (file) {
            status = 200;
            return webFileResponse(file, request.method, options.web!.csp, modules!.imageHosting.previewOrigins());
          }
          if (url.pathname === "/" && !options.web) { status = 404; return Response.json(ApiError.parse({ error: { code: "NOT_FOUND", message: msg("server.endpoint_not_found") } }), { status }); }
          if(url.pathname.startsWith("/v2/native-mcp/")){const response=await modules!.native.mcpHandle(request);status=response.status;return response;}
          if (lensPath && url.pathname === "/v2/lens/receive") {
            const response = await lens.receive(request);
            status = response.status;
            return response;
          }
          if (route?.operation === "health") identity = store.authenticate(request.headers.get("authorization"), (options.now ?? (() => new Date()))());
          if (route?.operation !== "health" && route?.operation !== "runtime.join" && route?.operation !== "client.join") {
            identity = store.authenticate(request.headers.get("authorization"), (options.now ?? (() => new Date()))());
            if (!identity && request.method === "POST" && (v2?.path === "/v2/personal/glasses-renew" || v2?.path === "/v2/personal/glasses-revoke")) {
              identity = modules!.personal?.grantIdentity(request.headers.get("authorization")) ?? null;
            }
            if (!identity && v2?.path === "/v2/personal/glasses" && request.method === "GET") {
              identity = modules!.personal?.glassesIdentity(request.headers.get("authorization")) ?? null;
            }
            if (!identity) throw new HubError("UNAUTHENTICATED", { key: "server.a_valid_bearer_token_is_required", args: [] });
          }
          if (lensPath) {
            if (decide(identity!.actor, { operation: "assistant.presentation" }).result !== "allow")
              throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
            const response = await lens.control(request, identity!);
            status = response.status;
            return response;
          }
          if (speechPath) {
            const response = await modules!.speech.handle(request, identity!);
            status = response.status;
            return response;
          }
          if(url.pathname==="/v2/runtime/research"&&request.method==="POST"){
            server.timeout(request,120);
            const data=await modules!.research.control(identity!,await request.json().catch(()=>null));
            status=200;
            return Response.json(data,{headers:{"Cache-Control":"no-store"}});
          }
          if (url.pathname === "/v2/runtime/reading" && request.method === "POST") {
            server.timeout(request, 175);
            const ack = await modules!.readings.invoke(identity!, await request.json().catch(() => null), request.signal,request.headers.get("X-Lumio-Research")==="1");
            status = 200;
            return Response.json(ack);
          }
          if(url.pathname.startsWith("/v2/runtime/native")){const response=await modules!.native.channel(request,identity!);status=response.status;return response;}
          if (url.pathname.startsWith("/v2/execution/updates/")) {
            // Allow stalls during large downloads through a reverse proxy.
            server.timeout(request, 120);
            const response = await updateArtifacts.handle(request, identity!);
            status = response.status;
            return response;
          }
          if(url.pathname==="/v2/runtime/claude-usage"){const response=await modules!.native.usage.claude(request,identity!);status=response.status;return response;}
          if(url.pathname==="/v2/ai/usage"||/^\/v2\/ai\/connections\/[^/]+\/usage\//.test(url.pathname)){
            // Native quota queries can take up to 36 s. Keep the HTTP request alive for the reply.
            if (request.method === "POST" && url.pathname.endsWith("/usage/refresh")) server.timeout(request, 45);
            const response=await modules!.native.usage.human(request,identity!);
            store.audit(identity!,"assistant.config","allow",undefined,"applied");status=response.status;return response;
          }
          // Native account preflight waits up to 22s for the Runtime, including on cold starts.
          if (url.pathname === "/v2/ai/foreground" || (url.pathname.startsWith("/v2/ai/connections/") && url.pathname.endsWith("/auth")))
            server.timeout(request, 60);
          if((url.pathname.startsWith("/v2/ai/") && url.pathname !== "/v2/ai/knowledge-bindings")||url.pathname.startsWith("/v2/assistant/native-sessions")){const response=await modules!.native.handle(request,identity!);store.audit(identity!,"assistant.config","allow",undefined,"applied");status=response.status;return response;}
          if (!route) throw new HubError("NOT_FOUND", { key: "server.endpoint_not_found", args: [] });
          const knowledgeRoute = !v2 && KNOWLEDGE_ROUTES.find(item => item.operation === route.operation);
          if (knowledgeRoute) {
            const response = await authoring.handle(request, knowledgeRoute.operation, identity!, decide, (options.now ?? (() => new Date()))());
            status = response.status; return response;
          }
          if (v2) {
            const response = await handleV2(request, server, v2, identity!, store, modules!, decide, (options.now ?? (() => new Date()))(), lang);
            status = response.status; return response;
          }
          if ((PAIRING_OPERATIONS as readonly string[]).includes(route.operation)) {
            const response = await handlePairing(request, route.operation as PairingOperation, route.pattern.exec(url.pathname)?.[1], identity, store, decide, pairing, privileged);
            status = response.status; return response;
          }
          if (route.operation === "runtime.privileged.status" || route.operation === "runtime.privileged.report") {
            const response = await handlePrivileged(request, route.operation, route.pattern.exec(url.pathname)?.[1], identity!, store, decide, privileged);
            status = response.status; return response;
          }
          if (route.operation === "runtime.job-activity" || route.operation === "job.activity.attention"
            || route.operation === "job.activity.read" || route.operation === "job.activity.actions") {
            const decision = decide(identity!.actor, { operation: route.operation });
            if (decision.result !== "allow") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
            const match = route.pattern.exec(url.pathname);
            const kind = url.pathname === "/v2/execution/activity/capabilities" ? "capabilities" : route.operation === "job.activity.attention" ? "attention" : route.operation === "job.activity.actions" ? "actions"
              : match?.[2] === "events" ? "events" : "live";
            const response = route.operation === "runtime.job-activity"
              ? await modules!.jobActivity.runtime(request, identity!, now())
              : await modules!.jobActivity.human(request, identity!, match?.[1], kind, now());
            status = response.status;
            return response;
          }
          if (route.operation === "job.submit" || route.operation === "job.cancel") {
            const response = await handleJobs(request, route.operation, route.pattern.exec(url.pathname)?.[1], identity!, store, decide, (options.now ?? (() => new Date()))(), config);
            status = response.status; return response;
          }
          if (route.operation === "runtime.register" || route.operation === "runtime.sync" || route.operation === "runtime.ack" || route.operation === "runtime.results" || route.operation === "runtimes") {
            const response = await handleRuntime(request, route.operation, identity!, store, decide, (options.now ?? (() => new Date()))(), hooks,
              job => modules!.runtimeRound(job));
            status = response.status;
            if (route.operation === "runtime.sync") {
              const now = (options.now ?? (() => new Date()))();
              const runtime = store.runtimes(now).find(value => value.actor === identity!.actor.id);
              if (runtime) notifyRuntimeUpdate(store, modules!.notifications, runtime, now);
            }
            if (route.operation === "runtime.results" && response.status === 200) {
              modules!.reconcile();
            }
            return response;
          }
          // Reject runtime access before reading operation bodies or querying the vault.
          if (identity?.actor.role === "runtime" && ["actors", "proposals", "proposal.accept", "proposal.reject"].includes(route.operation)) {
            const decision = decide(identity.actor, { operation: route.operation });
            if (decision.result !== "allow") {
              store.auditDenied(identity, route.operation);
              throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] }, { reason: decision.result === "deny" ? decision.reason : "Approval required" });
            }
          }
          if (route.operation === "proposals" && (!url.searchParams.has("status") || url.searchParams.get("status") === "pending")) {
            status = 200; return Response.json((await modules!.capabilities.execute("approval.proposal.list", {}, identity!)).result);
          }
          if (route.operation === "operations" || route.operation === "actors" || route.operation === "proposals" || route.operation === "proposal.accept" || route.operation === "proposal.reject") {
            const response = await vaultWatch!.exclusive(() => handleOperation(request,
              route.operation,
              route.pattern.exec(url.pathname)?.[1], identity!, store, config, decide, { ...options.operations, privileged, workCommands: modules!.workCommands, projectOperations: modules!.projectOperations, now: now() }));
            status = response.status;
            return response;
          }
          const privateValue = url.searchParams.get("include_private");
          const includePrivate = privateValue === "true";
          const decision = decide(identity?.actor ?? null, { operation: route.operation, includePrivate: route.operation === "health" ? false : includePrivate });
          if (decision.result !== "allow") {
            if (identity) store.auditDenied(identity, route.operation);
            status = 403;
            return Response.json(ApiError.parse({ error: { code: "FORBIDDEN", message: msg("server.request_not_authorized"), reason: decision.result === "deny" ? decision.reason : "Approval required" } }), { status });
          }
          if (route.operation === "health") { status = 200; return Response.json({ ok: true, version }); }
          if (privateValue !== null && privateValue !== "true" && privateValue !== "false") throw new HubError("INVALID", { key: "server.include_private_must_be_true_or_false", args: [] });
          const queryOptions: SearchOptions = { stateDir: config.stateDir, includePrivate };
          if (!config.vault && ["search", "show", "links", "check"].includes(route.operation)) throw new HubError("INVALID", { key: "server.no_knowledge_directory_configured_work_and_execution_are_available_i", args: [] });
          let result: unknown;
          if (route.operation === "status") {
            result = await vaultWatch!.status(includePrivate);
          } else if (route.operation === "check") {
            result = await knowledge!.check(queryOptions);
          } else if (route.operation === "search") {
            const type = url.searchParams.get("type");
            const limit = url.searchParams.get("limit");
            if (type !== null && !NOTE_TYPES.includes(type as SearchOptions["type"] & string)) throw new HubError("INVALID", { key: "query.unknown_note_type", args: [] });
            if (limit !== null && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)))) throw new HubError("INVALID", { key: "query.limit_must_be_a_positive_integer", args: [] });
            const query = url.searchParams.get("q") ?? "";
            // The human client can list all notes and request more than the capability limit.
            result = !query || (limit !== null && Number(limit) > 100) ? await knowledge!.search(query, { ...queryOptions,
              ...(type !== null ? { type: type as SearchOptions["type"] } : {}), ...(limit !== null ? { limit: Number(limit) } : {}) })
              : (await modules!.capabilities.execute("knowledge.note.search", { query,
                ...(type !== null ? { type } : {}), ...(limit !== null ? { limit: Number(limit) } : {}) }, identity!, undefined, { includePrivate })).result;
          } else {
            let reference: string;
            try { reference = decodeURIComponent(route.pattern.exec(url.pathname)![1]!); }
            catch { throw new HubError("INVALID", { key: "server.invalid_url_encoding_in_reference", args: [] }); }
            result = (await modules!.capabilities.execute(route.operation === "show" ? "knowledge.note.show" : "knowledge.note.links", { ref: reference }, identity!, undefined, { includePrivate })).result;
          }
          status = 200;
          return Response.json(result);
        } catch (cause) {
          let code: ApiErrorCode = "INTERNAL", message = msg("server.hub_could_not_process_the_request");
          let details: Omit<ApiError["error"], "code" | "message"> = {};
          if (cause instanceof HubError) { code = cause.code; message = errorMessage(cause); details = cause.details; }
          else if(cause instanceof Error&&cause.name==="ZodError"){code="INVALID";message=msg("ai.invalid");}
          else if (cause instanceof CoreError) {
            if (cause.code === "NOTE_NOT_FOUND") { code = "NOT_FOUND"; message = errorMessage(cause); }
            else if (["INVALID_QUERY", "INVALID_LIMIT", "AMBIGUOUS_REFERENCE"].includes(cause.code)) { code = "INVALID"; message = errorMessage(cause); }
          }
          status = STATUS[code];
          return Response.json(ApiError.parse({ error: { code, message, ...details } }), { status });
        } finally {
          if (identity && status < 400) store.activity(identity);
          log(JSON.stringify({ time, actor_id: identity?.actor.id ?? null, token_label: identity?.label ?? null,
            method: request.method, path, status, duration_ms: performance.now() - start, client_ip: clientIp }));
        }
    };
    server = Bun.serve<SpeechSocketData>({ hostname: config.hostname, port: config.port,
      websocket: speech.handlers(),
      async fetch(request, server) {
        const lang = language({ LUMIO_LANG: request.headers.get("Accept-Language") ?? undefined });
        const url = new URL(request.url);
        const file = request.method === "GET" || request.method === "HEAD" ? options.web?.files.get(url.pathname) : undefined;
        const response = await withLanguage(lang, () => handle(request, server, lang, url, file));
        return response && webResponse(response, options.web?.csp, file?.immutable);
      },
    });
    modules.native.setPort(server.port!);
    modules.inbox.start();
    modules.collections.start();
    modules.glances.start(() => modules!.voiceIdeas.recoverPending());
  } catch (cause) { modules?.stop(); await modules?.recovery.stop(); await modules?.delivery.stop(); await modules?.noteMemory?.stop(); await modules?.personal?.drain(); await modules?.imageHosting?.stop(); await modules?.glances?.stop(); await modules?.collections?.stop(); await modules?.inbox?.stop(); await modules?.trash?.stop(); await modules?.notices.stop(); await modules?.explorations.stop(); await modules?.notifications.stop(); await vaultWatch?.stop(); store.close(); throw cause; }
  return { server, store, modules: modules!, async stop(graceMs: number) { await modules?.drainChats(graceMs); modules?.stop(); await modules?.recovery.stop(); await modules?.delivery.stop(); await modules?.noteMemory?.stop(); await modules?.native.stop(); await server.stop(true); await modules?.personal?.drain(); await modules?.imageHosting?.stop(); await modules?.glances?.stop(); await modules?.collections?.stop(); await modules?.inbox.stop(); await modules?.speech.drain(); await modules?.trash?.stop(); await modules?.notices.stop(); await modules?.explorations.stop(); await modules?.notifications.stop(); await modules?.artifacts.drain(); await vaultWatch?.stop(); store.close(); } };
}

/** One Hub or offline migration owns a state directory. OS locks disappear on crashes, without deleting lock files. */
export async function startHub(config: HubConfig, options: Parameters<typeof startHubInstance>[1] = {}) {
  const lease = await acquireStateLease(config.stateDir);
  try {
    const hub = await withLanguage("en", () => startHubInstance(config, options)); let stopped: Promise<void> | undefined;
    return { ...hub, stop(graceMs = 0) { stopped ??= hub.stop(graceMs).finally(() => lease.close()); return stopped; } };
  } catch (cause) { lease.close(); throw cause; }
}
