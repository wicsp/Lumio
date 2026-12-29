import { ApiError, MarkdownCommand, MarkdownResult, TypstPublishRequest, DiscussionQuery, MainInputCommand, TopicCommand } from "@lumio/schema";
import { changeTopic } from "./topics.ts";
import { RevisionCommand, MemorySetting, Id as NoteId } from "@lumio/schema";
import { CoreError as RevisionError } from "@lumio/foundation";
import type { Language } from "@lumio/platform";
import { WorkbenchReceipt, WORKBENCH_TOOLS, toolName, ExecutionOverview, ExecutionOverviewQuery, RESPONSE_REASONS, JobSpec, DeskStateUpdate, PaperAnnotationCreate, InboxIntentRequest, DeskBriefRefreshRequest } from "@lumio/schema";
import { TurnDiagnosticsQuery } from "@lumio/schema";
import { inspectConversationContext, exportTurnDiagnostics, inspectTurns } from "./context-inspector.ts";
import { readDeskBrief, briefInputsFor, briefFingerprint, buildHeuristicBrief, generateDeskBrief } from "./desk-brief.ts";
import { routeInboxIntent } from "./inbox-intent.ts";
import { text as msg } from "./messages.ts";
import { Id, KnowledgeBodyCommand, KnowledgeAiNoteCommand, KnowledgeAiNoteResult, ResourceSummary, KnowledgeGraph, KnowledgeGraphArgs, AgentInfo, AgentTokenRequest, AgentRevokeRequest, AssistantChatRequest, WorkCommandRequest, ExecutionRoutineCommandRequest, RequestId, AssistantToolCall, capability, ExecutionRoutine, PlanTemplate, WorkCommandResult, AssistantEvent, KnowledgeDeleteRequest, AssistantConversationDeleteRequest, TrashListArgs, TrashPurgeRequest, TrashRestoreRequest } from "@lumio/schema";
import { AssistantChatResult, AssistantChatStopRequest, AssistantTurn, AssistantMessagePage, AssistantMainEnsure, AssistantMessagePageQuery, PersonalChatRequest, PersonalChatResult } from "@lumio/schema";
import { newId } from "@lumio/foundation";
import { randomBytes } from "node:crypto";
import { AssistantError } from "@lumio/assistant";
import { captureTranscriptionJobs } from "./capture-job-attention.ts";
import { WorkError } from "@lumio/work";
import type { BusinessModules } from "./modules.ts";
import { boundedText } from "./bounded-body.ts";
import { readHubDeliveryRequest } from "./hub-git-delivery.ts";
import { HubError } from "./errors.ts";
import type { HubStore, Identity } from "./store.ts";
import type { authorize } from "./authorize.ts";
import { IMAGE_HOSTING_ROUTES } from "./image-hosting.ts";
import { GLANCE_ROUTES } from "./glances.ts";
import { INBOX_ROUTES } from "./inbox.ts";
import { COLLECTION_ROUTES } from "./collections.ts";
import { NOTICE_ROUTES } from "./notices.ts";
import { ORIGINAL_CAPABILITY_NAME } from "@lumio/schema";
import { retain } from "./library.ts";
import { handleArtifacts } from "./artifacts.ts";
import { isTaskProposalCapability } from "./capabilities.ts";
import { updateRuntime } from "./runtime-updates.ts";

export const V2_ROUTES = [
  ...INBOX_ROUTES,
  { operation: "personal.read", method: "GET", pattern: /^\/v2\/personal\/glasses$/, path: "/v2/personal/glasses" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/glasses-session$/, path: "/v2/personal/glasses-session" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/glasses-grant$/, path: "/v2/personal/glasses-grant" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/glasses-renew$/, path: "/v2/personal/glasses-renew" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/glasses-revoke$/, path: "/v2/personal/glasses-revoke" },
  ...COLLECTION_ROUTES,
  { operation: "personal.read", method: "GET", pattern: /^\/v2\/personal$/, path: "/v2/personal" },
  { operation: "personal.read", method: "GET", pattern: /^\/v2\/personal\/settings$/, path: "/v2/personal/settings" },
  { operation: "personal.command", method: "PUT", pattern: /^\/v2\/personal\/settings$/, path: "/v2/personal/settings" },
  { operation: "personal.read", method: "GET", pattern: /^\/v2\/personal\/receipts$/, path: "/v2/personal/receipts" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/chat$/, path: "/v2/personal/chat" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/decisions$/, path: "/v2/personal/decisions" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/todo-status$/, path: "/v2/personal/todo-status" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/journal$/, path: "/v2/personal/journal" },
  { operation: "personal.command", method: "POST", pattern: /^\/v2\/personal\/work$/, path: "/v2/personal/work" },
  ...GLANCE_ROUTES,
  ...IMAGE_HOSTING_ROUTES,
  { operation: "security.review", method: "POST", pattern: /^\/v2\/security\/review$/, path: "/v2/security/review" },
  ...NOTICE_ROUTES,
  { operation: "explorations.read", method: "GET", pattern: /^\/v2\/explorations$/, path: "/v2/explorations" },
  { operation: "explorations.read", method: "GET", pattern: /^\/v2\/explorations\/(xpl_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/explorations/<id>" },
  { operation: "explorations.command", method: "POST", pattern: /^\/v2\/explorations\/commands$/, path: "/v2/explorations/commands" },
  { operation: "show", method: "GET", pattern: /^\/v2\/knowledge\/originals$/, path: "/v2/knowledge/originals" },
  { operation: "resource.read", method: "GET", pattern: /^\/v2\/resources\/([^/]+)$/, path: "/v2/resources/<id>" },
  { operation: "knowledge.note.update", method: "POST", pattern: /^\/v2\/knowledge\/note-commands$/, path: "/v2/knowledge/note-commands" },
  { operation: "knowledge.ai-note", method: "POST", pattern: /^\/v2\/knowledge\/ai-note-commands$/, path: "/v2/knowledge/ai-note-commands" },
  { operation: "knowledge.graph", method: "GET", pattern: /^\/v2\/knowledge\/graph$/, path: "/v2/knowledge/graph" },
  { operation: "knowledge.delete", method: "DELETE", pattern: /^\/v2\/knowledge\/notes\/([a-z]+_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/knowledge/notes/<id>" },
  { operation: "assistant.delete", method: "DELETE", pattern: /^\/v2\/assistant\/conversations\/(conv_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/assistant/conversations/<id>" },
  { operation: "trash.list", method: "GET", pattern: /^\/v2\/trash$/, path: "/v2/trash" },
  { operation: "trash.restore", method: "POST", pattern: /^\/v2\/trash\/([a-z]+_[0-9A-HJKMNP-TV-Z]{26})\/restore$/, path: "/v2/trash/<id>/restore" },
  { operation: "trash.purge", method: "DELETE", pattern: /^\/v2\/trash\/([a-z]+_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/trash/<id>" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/targets$/, path: "/v2/execution/targets" },
  ...(["GET", "POST"] as const).map(method => ({
    operation: "proposal.summary" as const, method, pattern: /^\/v2\/approval\/proposals\/(prop_[0-9A-HJKMNP-TV-Z]{26})\/summary$/,
    path: "/v2/approval/proposals/<id>/summary",
  })),
  { operation: "work.command", method: "POST", pattern: /^\/v2\/approval\/proposals\/(prop_[0-9A-HJKMNP-TV-Z]{26})\/withdraw$/, path: "/v2/approval/proposals/<id>/withdraw" },
  { operation: "notifications.push", method: "GET", pattern: /^\/v2\/notifications\/push\/key$/, path: "/v2/notifications/push/key" },
  { operation: "notifications.push", method: "GET", pattern: /^\/v2\/notifications\/push\/devices$/, path: "/v2/notifications/push/devices" },
  { operation: "notifications.push", method: "POST", pattern: /^\/v2\/notifications\/push\/devices$/, path: "/v2/notifications/push/devices" },
  { operation: "notifications.push", method: "PATCH", pattern: /^\/v2\/notifications\/push\/devices\/(pdev_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/notifications/push/devices/<id>" },
  { operation: "notifications.push", method: "DELETE", pattern: /^\/v2\/notifications\/push\/devices\/(pdev_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/notifications/push/devices/<id>" },
  { operation: "notifications.push", method: "POST", pattern: /^\/v2\/notifications\/push\/test$/, path: "/v2/notifications/push/test" },
  { operation: "agents.manage", method: "GET", pattern: /^\/v2\/agents$/, path: "/v2/agents" },
  { operation: "agents.manage", method: "POST", pattern: /^\/v2\/agents\/tokens$/, path: "/v2/agents/tokens" },
  { operation: "agents.manage", method: "POST", pattern: /^\/v2\/agents\/revoke$/, path: "/v2/agents/revoke" },
  { operation: "assistant.config", method: "POST", pattern: /^\/v2\/assistant\/markdown$/, path: "/v2/assistant/markdown" },
  { operation: "assistant.config", method: "GET", pattern: /^\/v2\/assistant\/config$/, path: "/v2/assistant/config" },
  { operation: "assistant.config", method: "PUT", pattern: /^\/v2\/assistant\/config$/, path: "/v2/assistant/config" },
  { operation: "assistant.config", method: "DELETE", pattern: /^\/v2\/assistant\/config$/, path: "/v2/assistant/config" },
  { operation: "assistant.read", method: "GET", pattern: /^\/v2\/assistant\/conversations\/(conv_[0-9A-HJKMNP-TV-Z]{26})\/tools$/, path: "/v2/assistant/conversations/<id>/tools" },
  { operation: "assistant.presentation", method: "POST", pattern: /^\/v2\/assistant\/conversations\/(conv_[0-9A-HJKMNP-TV-Z]{26})\/presentations$/, path: "/v2/assistant/conversations/<id>/presentations" },
  { operation: "assistant.evaluation", method: "GET", pattern: /^\/v2\/assistant\/conversations\/(conv_[0-9A-HJKMNP-TV-Z]{26})\/evaluation$/, path: "/v2/assistant/conversations/<id>/evaluation" },
  { operation: "assistant.read", method: "GET", pattern: /^\/v2\/assistant\/conversations\/(conv_[0-9A-HJKMNP-TV-Z]{26})\/messages$/, path: "/v2/assistant/conversations/<id>/messages" },
  { operation: "assistant.undo", method: "POST", pattern: /^\/v2\/assistant\/tools\/(tool_[0-9A-HJKMNP-TV-Z]{26})\/undo$/, path: "/v2/assistant/tools/<id>/undo" },
  ...(["GET", "PUT"] as const).map(method => ({ operation: "project-operation.policy" as const, method,
    pattern: /^\/v2\/work\/projects\/(prj_[0-9A-HJKMNP-TV-Z]{26})\/operations$/, path: "/v2/work/projects/<id>/operations" })),
  { operation: "project-operation.request", method: "POST", pattern: /^\/v2\/work\/project-operations$/, path: "/v2/work/project-operations" },
  { operation: "project-operation.request", method: "GET", pattern: /^\/v2\/work\/project-operations\/([A-Za-z0-9._:-]{16,128})$/, path: "/v2/work/project-operations/<id>" },
  { operation: "project-operation.policy", method: "GET", pattern: /^\/v2\/work\/project-deployments\/(prop_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/work/project-deployments/<id>" },
  { operation: "project-operation.start", method: "POST", pattern: /^\/v2\/runtime\/project-operations\/start$/, path: "/v2/runtime/project-operations/start" },
  ...(["GET", "POST"] as const).map(method => ({ operation: "delivery-setup.owner" as const, method,
    pattern: /^\/v2\/settings\/github$/, path: "/v2/settings/github" })),
  ...(["GET", "POST"] as const).map(method => ({ operation: "delivery-setup.owner" as const, method,
    pattern: /^\/v2\/settings\/github\/app$/, path: "/v2/settings/github/app" })),
  { operation: "delivery-setup.owner", method: "POST", pattern: /^\/v2\/work\/projects\/(prj_[0-9A-HJKMNP-TV-Z]{26})\/github-repository$/, path: "/v2/work/projects/<id>/github-repository" },
  ...(["GET", "POST"] as const).map(method => ({ operation: "delivery-setup.owner" as const, method,
    pattern: /^\/v2\/work\/projects\/(prj_[0-9A-HJKMNP-TV-Z]{26})\/instance-github$/, path: "/v2/work/projects/<id>/instance-github" })),
  ...(["GET", "POST"] as const).map(method => ({ operation: "delivery-setup.owner" as const, method,
    pattern: /^\/v2\/work\/projects\/(prj_[0-9A-HJKMNP-TV-Z]{26})\/delivery-setup$/, path: "/v2/work/projects/<id>/delivery-setup" })),
  { operation: "delivery-setup.device", method: "POST", pattern: /^\/v2\/runtime\/delivery-setup\/report$/, path: "/v2/runtime/delivery-setup/report" },
  { operation: "delivery-setup.device", method: "POST", pattern: /^\/v2\/runtime\/delivery-setup\/probes$/, path: "/v2/runtime/delivery-setup/probes" },
  { operation: "delivery-setup.device", method: "POST", pattern: /^\/v2\/runtime\/project-operations\/hub-delivery$/, path: "/v2/runtime/project-operations/hub-delivery" },
  { operation: "delivery-setup.device", method: "POST", pattern: /^\/v2\/runtime\/project-operations\/github-credential$/, path: "/v2/runtime/project-operations/github-credential" },
  { operation: "work.read", method: "GET", pattern: /^\/v2\/work\/attention$/, path: "/v2/work/attention" },
  { operation: "work.plan_templates.read", method: "GET", pattern: /^\/v2\/work\/plan-templates$/, path: "/v2/work/plan-templates" },
  { operation:"knowledge.history",method:"GET",pattern:/^\/v2\/knowledge\/versions$/,path:"/v2/knowledge/versions" },
  { operation:"knowledge.update",method:"POST",pattern:/^\/v2\/knowledge\/revision-commands$/,path:"/v2/knowledge/revision-commands" },
  { operation:"assistant.memory.read",method:"GET",pattern:/^\/v2\/assistant\/note-memory$/,path:"/v2/assistant/note-memory" },
  { operation:"assistant.memory.command",method:"POST",pattern:/^\/v2\/assistant\/note-memory$/,path:"/v2/assistant/note-memory" },
  { operation: "assistant.memory.read", method: "GET", pattern: /^\/v2\/assistant\/memories$/, path: "/v2/assistant/memories" },
  { operation: "assistant.memory.command", method: "POST", pattern: /^\/v2\/assistant\/memory-commands$/, path: "/v2/assistant/memory-commands" },
  { operation: "work.read", method: "GET", pattern: /^\/v2\/work\/tasks$/, path: "/v2/work/tasks" },
  { operation: "work.read", method: "GET", pattern: /^\/v2\/work\/tasks\/(task_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/work/tasks/<id>" },
  { operation: "work.read", method: "GET", pattern: /^\/v2\/work\/projects$/, path: "/v2/work/projects" },
  { operation: "work.read", method: "GET", pattern: /^\/v2\/work\/projects\/(prj_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/work/projects/<id>" },
  { operation: "work.command", method: "POST", pattern: /^\/v2\/work\/commands$/, path: "/v2/work/commands" },
  { operation: "execution.overview", method: "GET", pattern: /^\/v2\/execution\/overview$/, path: "/v2/execution/overview" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/jobs$/, path: "/v2/execution/jobs" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/jobs\/([^/]+)$/, path: "/v2/execution/jobs/<job>" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/routines$/, path: "/v2/execution/routines" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/routines\/(rtn_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/execution/routines/<id>" },
  { operation: "execution.command", method: "POST", pattern: /^\/v2\/execution\/commands$/, path: "/v2/execution/commands" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/jobs\/(job_[0-9A-HJKMNP-TV-Z]{26})\/artifacts$/, path: "/v2/execution/jobs/<job>/artifacts" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/artifacts\/(art_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/execution/artifacts/<artifact>" },
  { operation: "execution.read", method: "GET", pattern: /^\/v2\/execution\/artifacts\/(art_[0-9A-HJKMNP-TV-Z]{26})\/content$/, path: "/v2/execution/artifacts/<artifact>/content" },
  { operation: "execution.archive", method: "POST", pattern: /^\/v2\/execution\/artifacts$/, path: "/v2/execution/artifacts" },
  { operation: "execution.archive", method: "PUT", pattern: /^\/v2\/execution\/artifacts\/(art_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/execution/artifacts/<artifact>" },
  { operation: "assistant.read", method: "GET", pattern: /^\/v2\/assistant\/conversations$/, path: "/v2/assistant/conversations" },
  { operation: "assistant.read", method: "GET", pattern: /^\/v2\/assistant\/conversations\/(conv_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/assistant/conversations/<id>" },
  { operation: "assistant.main", method: "POST", pattern: /^\/v2\/assistant\/main$/, path: "/v2/assistant/main" },
  { operation: "desk.read", method: "GET", pattern: /^\/v2\/desk\/reading$/,path:"/v2/desk/reading" },
  { operation: "desk.read", method: "POST", pattern: /^\/v2\/desk\/files$/,path:"/v2/desk/files" },
  { operation: "desk.read", method: "GET", pattern: /^\/v2\/desk\/inputs$/,path:"/v2/desk/inputs" },
  { operation: "desk.read", method: "GET", pattern: /^\/v2\/desk\/material$/,path:"/v2/desk/material" },
  { operation: "desk.write", method: "POST", pattern: /^\/v2\/desk\/material$/,path:"/v2/desk/material" },
  { operation: "desk.read", method: "GET", pattern: /^\/v2\/desk$/, path: "/v2/desk" },
  { operation: "desk.write", method: "PUT", pattern: /^\/v2\/desk$/, path: "/v2/desk" },
  { operation: "desk.read", method: "GET", pattern: /^\/v2\/desk\/annotations$/, path: "/v2/desk/annotations" },
  { operation: "desk.write", method: "POST", pattern: /^\/v2\/desk\/annotations$/, path: "/v2/desk/annotations" },
  { operation: "desk.write", method: "DELETE", pattern: /^\/v2\/desk\/annotations\/([^/]+)$/, path: "/v2/desk/annotations/<id>" },
  { operation: "desk.read", method: "POST", pattern: /^\/v2\/desk\/inbox-route$/, path: "/v2/desk/inbox-route" },
  { operation: "desk.read", method: "GET", pattern: /^\/v2\/desk\/brief$/, path: "/v2/desk/brief" },
  { operation: "desk.write", method: "POST", pattern: /^\/v2\/desk\/brief\/refresh$/, path: "/v2/desk/brief/refresh" },
  { operation: "desk.read", method: "GET", pattern: /^\/v2\/desk\/context-inspector$/, path: "/v2/desk/context-inspector" },
  { operation: "assistant.read", method: "GET", pattern: /^\/v2\/assistant\/readings\/feed$/, path: "/v2/assistant/readings/feed" },
  { operation: "assistant.main", method:"POST", pattern:/^\/v2\/assistant\/typst$/, path:"/v2/assistant/typst" },
  { operation: "assistant.main", method:"POST", pattern:/^\/v2\/assistant\/discussion$/, path:"/v2/assistant/discussion" },
  { operation: "assistant.main", method:"POST", pattern:/^\/v2\/assistant\/inputs$/, path:"/v2/assistant/inputs" },
  { operation: "assistant.main", method: "POST", pattern: /^\/v2\/assistant\/chat\/receipt$/, path: "/v2/assistant/chat/receipt" },
  { operation: "assistant.stop", method: "POST", pattern: /^\/v2\/assistant\/readings\/subscription$/, path: "/v2/assistant/readings/subscription" },
  { operation: "assistant.read", method: "GET", pattern: /^\/v2\/assistant\/readings$/, path: "/v2/assistant/readings" },
  { operation: "assistant.read", method: "GET", pattern: /^\/v2\/assistant\/readings\/(job_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/assistant/readings/<job>" },
  { operation: "assistant.stop", method: "POST", pattern: /^\/v2\/assistant\/readings\/cancel$/, path: "/v2/assistant/readings/cancel" },
  { operation: "assistant.stop", method: "POST", pattern: /^\/v2\/assistant\/chat\/stop$/, path: "/v2/assistant/chat/stop" },
  { operation: "assistant.chat", method: "POST", pattern: /^\/v2\/assistant\/chat$/, path: "/v2/assistant/chat" },
] as const;
export type V2Route = (typeof V2_ROUTES)[number];

async function json(request: Request): Promise<unknown> {
  try { return await request.json(); } catch { throw new HubError("INVALID", { key: "runtime.request_body_must_be_json", args: [] }); }
}
export function moduleError(cause: unknown): HubError | undefined {
  if (cause instanceof WorkError || cause instanceof AssistantError) return new HubError(cause.code, cause.params, { reason: cause.reason });
}
export async function handleV2(request: Request, server: Pick<Bun.Server<undefined>, "timeout">, route: V2Route, identity: Identity, store: HubStore,
  modules: BusinessModules, decide: typeof authorize, now = new Date(), language: Language = "en"): Promise<Response> {
  let decision = decide(identity.actor, { operation: route.operation,
    includePrivate: ["resource.read", "execution.read", "knowledge.graph"].includes(route.operation) && new URL(request.url).searchParams.get("include_private") === "true" });
  let execution = "applied";
  let audited = false;
  const ensureMain = () => modules.assistantMain.ensure(identity.actor.id, now);
  try {
    if (decision.result !== "allow") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] }, { reason: decision.result === "deny" ? decision.reason : msg("v2.approval_required") });
    if (route.path === "/v2/assistant/markdown") {
      if (identity.actor.role!=="human") throw new HubError("FORBIDDEN",{key:"server.request_not_authorized",args:[]});
      const parsed=MarkdownCommand.safeParse(await json(request));
      if (!parsed.success) throw new HubError("INVALID",{key:"v2.invalid_assistant_request_parameters",args:[]});
      if (parsed.data.op==="rewrite") server.timeout(request,60);
      const result=await modules.markdown.command(identity.actor.id,parsed.data,modules.markdownModel,request.signal);
      return Response.json(MarkdownResult.parse(result),{headers:{"Cache-Control":"no-store"}});
    }
    if (route.path === "/v2/assistant/typst") {
      if (identity.actor.role !== "human" || decision.result !== "allow") throw new HubError("FORBIDDEN",{key:"server.request_not_authorized",args:[]});
      const input = TypstPublishRequest.safeParse(await json(request));
      if (!input.success) throw new HubError("INVALID",{key:"v2.invalid_assistant_request_parameters",args:[]});
      server.timeout(request, 120);
      return Response.json(await modules.publications.save(identity.actor.id, input.data.job));
    }
    if (route.path === "/v2/assistant/discussion") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN",{key:"server.request_not_authorized",args:[]});
      const parsed = DiscussionQuery.safeParse(await json(request));
      if (!parsed.success) throw new HubError("INVALID",{key:"v2.invalid_assistant_request_parameters",args:[]});
      const owner=identity.actor.id;
      modules.assistant.ownedConversation(parsed.data.conversation,owner);
      if (!modules.assistantMain.isMain(owner,parsed.data.conversation))
        throw new HubError("NOT_FOUND",{key:"index.conversation_not_found",args:[]});
      return Response.json(modules.delivery.project(owner,parsed.data),{headers:{"Cache-Control":"no-store"}});
    }
    if (route.path === "/v2/assistant/inputs") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN",{key:"server.request_not_authorized",args:[]});
      const parsed = MainInputCommand.safeParse(await json(request));
      if (!parsed.success || (parsed.data.action === "accept" && !parsed.data.message.trim()))
        throw new HubError("INVALID",{key:"v2.invalid_assistant_request_parameters",args:[]});
      const cmd = parsed.data, owner = identity.actor.id;
      const page = store.db.transaction(() => {
        modules.assistant.ownedConversation(cmd.conversation, owner);
        if (!modules.assistantMain.isMain(owner,cmd.conversation))
          throw new HubError("NOT_FOUND",{key:"index.conversation_not_found",args:[]});
        if (cmd.action === "accept") modules.assistantStore.receipt(owner,cmd.request_id); // check purge tombstone
        modules.research.reconcile();
        const accepted=modules.assistantStore.inputs.command(owner,cmd,now.toISOString(),(value,seq)=>modules.research.route(owner,value,seq));
        if(cmd.action==="accept" && request.headers.get("X-Lumio-Resume")==="1")
          modules.recovery.arm(owner,cmd.request_id);
        return accepted;
      }).immediate();
      return Response.json(page,{headers:{"Cache-Control":"no-store"}});
    }
    if (route.path.startsWith("/v2/assistant/readings")) {
      const id = route.pattern.exec(new URL(request.url).pathname)?.[1];
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      const owner = identity.actor.id;
      if (route.path.endsWith("/feed")) server.timeout(request, 30);
      const receipt = route.path.endsWith("/feed")
        ? await modules.readings.feed(owner, new URL(request.url).searchParams.get("revision"), request.signal)
        : route.path.endsWith("/subscription") ? await modules.readings.command(owner, await json(request))
        : request.method === "POST" ? await modules.readings.cancel(owner, await json(request))
        : id ? await modules.readings.get(owner, id) : await modules.readings.list(owner);
      return Response.json(receipt, { headers: { "Cache-Control": "no-store" } });
    }
    if(["/v2/desk/reading","/v2/desk/material","/v2/desk/inputs","/v2/desk/files"].includes(route.path)){
      try{return await modules.shared.handle(request,identity)}
      catch(e){if(e instanceof SyntaxError||e instanceof TypeError||e instanceof Error&&e.name==="ZodError")throw new HubError("INVALID",{key:"editing.invalid",args:[]});throw e}
    }
    if (route.operation==="knowledge.history" || route.operation==="knowledge.update" || route.path==="/v2/assistant/note-memory") {
      if (identity.actor.role!=="human") throw new HubError("FORBIDDEN",{key:"server.request_not_authorized",args:[]});
      const invalid=()=>new HubError("INVALID",{key:"editing.invalid",args:[]});
      const reply=(result:unknown)=>Response.json(result,{headers:{"Cache-Control":"no-store"}});
      if (!modules.revisions || !modules.noteMemory) throw invalid();
      try {
        if (route.operation==="knowledge.history") {
          const params=new URL(request.url).searchParams, older=params.get("older");
          if(params.get("view")==="inventory")return reply(modules.revisions.inventory(identity));
          if (params.has("message")) return reply(await modules.revisions.links(NoteId.parse(params.get("message")),identity));
          if (older!==null && (!Number.isSafeInteger(Number(older)) || Number(older)<1)) throw invalid();
          return reply(await modules.revisions.page(NoteId.parse(params.get("note")),identity,older===null?undefined:Number(older),params.get("view")==="evidence"));
        }
        if (route.operation==="knowledge.update") {
          server.timeout(request,60);
          return reply(await modules.revisions.command(RevisionCommand.parse(await json(request)),identity,now));
        }
        return reply(request.method==="GET" ? await modules.noteMemory.catalog(identity)
          : await modules.noteMemory.set(identity,MemorySetting.parse(await json(request))));
      } catch(error) {
        if (error instanceof RevisionError) throw new HubError("CONFLICT",{key:"editing.revision_conflict",args:[]});
        if (error instanceof Error && error.name==="ZodError") throw invalid();
        throw error;
      }
    }
    if (route.operation === "project-operation.policy") {
      const project = route.pattern.exec(new URL(request.url).pathname)![1]!;
      if (route.path.includes("project-deployments")) return Response.json(modules.projectOperations.deployment(project, identity, now));
      return Response.json(route.method === "PUT" ? modules.projectOperations.savePolicy(project, await json(request), identity, now)
        : modules.projectOperations.settings(project, identity, now));
    }
    if (route.operation === "project-operation.request") {
      const id = route.pattern.exec(new URL(request.url).pathname)?.[1];
      const result = route.method === "POST" ? modules.projectOperations.request(await json(request), identity, now)
        : modules.projectOperations.read(id!, identity);
      return Response.json(result);
    }
    if (route.operation === "project-operation.start") {
      return Response.json(modules.projectOperations.start(await json(request), identity, now,
        target => modules.projectDeliverySetup.requireConnection(target)));
    }
    if (route.operation === "delivery-setup.owner") {
      const project = route.pattern.exec(new URL(request.url).pathname)![1]!;
      const origin = request.headers.get("origin");
      if (route.path === "/v2/settings/github") {
        const account = modules.githubAccount;
        const result = route.method === "GET" ? await account.view(identity,now) : await account.command(identity,origin,await json(request),now);
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      }
      if (route.path.endsWith("/github-repository")) return Response.json(await modules.githubAccount.select(project,identity,origin,await json(request),now));
      const service = modules.projectDeliverySetup;
      if (route.path.endsWith("/instance-github") || route.path === "/v2/settings/github/app") {
        if (project) service.view(project, identity, now);
        const setup = modules.instanceGitHub;
        let view = setup.view(identity, now);
        if (route.method === "POST") {
          let body: unknown;
          try { body = JSON.parse(await boundedText(request.body, 24000)); }
          catch { throw new HubError("INVALID", { key: "runtime.request_body_must_be_json", args: [] }); }
          view = await setup.command(project ?? "settings", body, identity, request.headers.get("origin"), now);
        }
        return Response.json(view, { headers: { "Cache-Control": "no-store" } });
      }
      const command = route.method === "POST" ? await json(request) : undefined;
      const action = (command as {action?: string} | undefined)?.action;
      if (modules.githubAccount.usesInstanceAuthorization() && (action === "connect" || action === "finish")) throw new HubError("CONFLICT",{key:"delivery-setup.changed",args:[]});
      const view = route.method === "GET" ? service.view(project, identity, now) : await service.command(project, command, identity, now);
      return Response.json(view, { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "delivery-setup.device") {
      if (route.path === "/v2/runtime/project-operations/hub-delivery") {
        server.timeout(request, 240);
        return Response.json(await modules.hubGitDelivery.execute(await readHubDeliveryRequest(request), identity, request.signal),
          { headers: { "Cache-Control": "no-store" } });
      }
      const service = modules.projectDeliverySetup;
      if (route.path.endsWith("/probes")) return Response.json(service.poll(identity, now));
      const body = await json(request);
      if (route.path.endsWith("/report")) return Response.json(service.report(body, identity, now));
      const target = modules.projectOperations.githubScope(body, identity, now);
      const token = await service.mint(target, now);
      modules.projectOperations.githubScope(body, identity, now);
      return Response.json(token, { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "personal.read" || route.operation === "personal.command") {
      const personal = modules.personal;
      if (identity.actor.role !== "human" || !personal || personal.owner !== identity.actor.id) {
        throw new HubError("NOT_FOUND", { key: "personal.unavailable", args: [] });
      }
      const response = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
      if (route.path === "/v2/personal/glasses-grant") return response(personal.grantGlasses(identity.label));
      // Run shared authorization first, then require the dedicated credential.
      if (route.path === "/v2/personal/glasses-renew" || route.path === "/v2/personal/glasses-revoke") {
        if (personal.grantIdentity(request.headers.get("authorization"))?.label !== identity.label) {
          throw new HubError("UNAUTHENTICATED", { key: "server.a_valid_bearer_token_is_required", args: [] });
        }
      }
      if (route.path === "/v2/personal/glasses-revoke") {
        personal.revokeGlasses(identity.label);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      if (route.path === "/v2/personal/glasses-renew" || route.path === "/v2/personal/glasses-session") return response(personal.openGlasses(identity.label));
      if (route.path === "/v2/personal/glasses") return personal.glassesAgenda(request);
      if (route.path === "/v2/personal") return response(personal.view(new URL(request.url).searchParams.get("work_links") === "1"));
      if (route.path === "/v2/personal/receipts") return response(personal.recentAutomaticReceipts());
      if (route.path === "/v2/personal/settings" && request.method === "GET") return response(personal.settings());
      const body = await json(request);
      if (route.path === "/v2/personal/work") return response(personal.promote(body, (project, title) => {
        const result = modules.workCommands.execute({ request_id: crypto.randomUUID(), operation: {
          op: "work.task.create", args: { project, title },
        } }, identity);
        if (result.kind !== "task") throw new HubError("CONFLICT", { key: "personal.promotion_changed", args: [] });
        return result.task.id;
      }));
      if (route.path === "/v2/personal/settings") return response(personal.setSettings(body));
      if (route.path === "/v2/personal/chat") {
        const input = PersonalChatRequest.parse(body);
        const previous = personal.legacyReceipt(input);
        if (previous) return response(previous);
        server.timeout(request, 130);
        const { request_id, message, journal_range, profile } = input;
        const signal = AbortSignal.any([request.signal, modules.signal, AbortSignal.timeout(120_000)]);
        await modules.assistantConfig.refresh();
        if (profile) {
          const selected = modules.ai.get(identity.actor.id, profile);
          if (selected.profile.engine !== "lumio" || !selected.connection.base_url)
            throw new HubError("INVALID", { key: "ai.api_profile_required", args: [] });
        }
        const result = await modules.assistant.chat({ request_id, message, journal_range, profile, conversation: ensureMain().conversation },
          identity.actor.id, { signal });
        if (result.turn.status !== "done") throw new HubError("INTERNAL", { key: "personal.model_unavailable", args: [] });
        return response(PersonalChatResult.parse({ reply: result.messages.findLast(message => message.role === "assistant")?.content ?? "",
          proposals: personal.proposalsForTurn(result.turn.id) }));
      }
      if (route.path === "/v2/personal/decisions") return response(personal.decide(body));
      if (route.path === "/v2/personal/journal") return response(personal.journalCommand(body));
      return response(personal.todoCommand(body));
    }
    if (route.operation === "security.review") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      return await modules.securityReview(request);
    }
    const url = new URL(request.url), id = route.pattern.exec(url.pathname)?.[1];
    if (route.operation === "proposal.summary") {
      server.timeout(request, 15);
      return await modules.approvalSummaries.handle(request, id!, identity.actor, store, language);
    }
    if (route.operation === "knowledge.image-settings" || route.operation === "knowledge.image-upload") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      if (route.operation === "knowledge.image-upload") server.timeout(request, 50);
      return await modules.imageHosting.handle(request, id, async (bytes,type) =>
        "lumio:" + (await retain(modules.artifacts, identity.actor.id, "image."+type.split("/")[1], bytes)).id);
    }
    if (route.operation === "explorations.read" || route.operation === "explorations.command") {
      const response = await modules.explorations.handle(request, id, identity);
      audited = true;
      return response;
    }
    if (route.operation === "notices.read" || route.operation === "notices.command") {
      const response = await modules.notices.handle(request, route.operation, identity);
      audited = true;
      return response;
    }
    if (route.operation === "glance.create" || route.operation === "glance.read" || route.operation === "glance.delete") {
      const response = await modules.glances.handle(request, identity, id);
      audited = true;
      return response;
    }
    if (route.operation === "collection.submit" || route.operation === "collection.read" || route.operation === "collection.retry") {
      return await modules.collections.handle(request, route.operation, id, identity);
    }
    if (route.operation === "inbox.create" || route.operation === "inbox.read" ||
        route.operation === "inbox.command" || route.operation === "inbox.bindings" || route.operation === "inbox.proxy-settings") {
      return await modules.inbox.handle(request, route.operation, id, identity);
    }
    if (route.operation === "show") {
      audited = true;
      const result = await modules.capabilities.execute(ORIGINAL_CAPABILITY_NAME, Object.fromEntries(url.searchParams), identity);
      return Response.json(result.result, { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "resource.read") {
      const resource = Id.safeParse(id);
      const privateValue = url.searchParams.get("include_private"), includePrivate = privateValue === "true";
      if (!resource.success || (privateValue !== null && !["true", "false"].includes(privateValue)))
        throw new HubError("INVALID", { key: "capability.invalid", args: [] });
      const summary = await modules.resources.resolve(resource.data, identity, { includePrivate });
      const result = summary.status === "visible" && identity.actor.role === "human" && /^(conv|task)_/.test(summary.id)
        ? { ...summary, knowledge_references: await modules.resources.count(summary.id, identity, includePrivate) }
        : summary;
      return Response.json(ResourceSummary.parse(result), { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "knowledge.ai-note" || route.operation === "knowledge.note.update") {
      const schema = route.operation === "knowledge.ai-note" ? KnowledgeAiNoteCommand : KnowledgeBodyCommand;
      const parsed = schema.safeParse(await json(request));
      if (!parsed.success) throw new HubError("INVALID", { key: "capability.invalid", args: [] });
      audited = true;
      const result = await modules.capabilities.execute(parsed.data.operation.op, parsed.data.operation.args, identity, parsed.data.request_id);
      return Response.json(KnowledgeAiNoteResult.parse(result.result), { status: parsed.data.operation.op.endsWith(".create") ? 201 : 200 });
    }
    if (route.operation === "knowledge.graph") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      const raw = Object.fromEntries([...url.searchParams].map(([key, value]) => [key, value === "true" ? true : value === "false" ? false : value]));
      const args = KnowledgeGraphArgs.safeParse(raw);
      if (!args.success) throw new HubError("INVALID", { key: "capability.invalid_args", args: [] });
      if (!modules.knowledge) throw new HubError("INVALID", { key: "server.no_knowledge_directory_configured_work_and_execution_are_available_i", args: [] });
      return Response.json(KnowledgeGraph.parse(await modules.knowledge.graph({ includePrivate: args.data.include_private, type: args.data.type })), { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "knowledge.delete" || route.operation === "assistant.delete" || route.operation.startsWith("trash.")) {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      const trash = modules.trash;
      const invalid = () => new HubError("INVALID", { key: "trash.invalid", args: [] });
      if (route.operation === "trash.list") {
        const input = TrashListArgs.safeParse(Object.fromEntries(url.searchParams));
        if (!input.success) throw invalid();
        return Response.json(trash.list(identity.actor.id, input.data));
      }
      const body = await json(request);
      if (route.operation === "knowledge.delete") {
        const input = KnowledgeDeleteRequest.safeParse(body);
        if (!input.success) throw invalid();
        const result = await trash.deleteNote(id!, input.data, identity);
        audited = true;
        return Response.json(result);
      }
      if (route.operation === "assistant.delete") {
        const input = AssistantConversationDeleteRequest.safeParse(body);
        if (!input.success) throw invalid();
        const count = await modules.resources.count(id!, identity);
        const result = trash.deleteConversation(id!, input.data.request_id, identity, count);
        audited = true;
        return Response.json(result);
      }
      const restore = route.operation === "trash.restore";
      const input = (restore ? TrashRestoreRequest : TrashPurgeRequest).safeParse(body);
      if (!input.success) throw invalid();
      const result = await trash.change(restore ? "restore" : "purge", id!, input.data.request_id, identity);
      audited = true;
      return Response.json(result);
    }
    if (url.pathname === "/v2/execution/targets") return Response.json((await modules.capabilities.execute("execution.target.list", Object.fromEntries([...url.searchParams].map(([key, value]) => [key, value === "true" ? true : value === "false" ? false : value])), identity)).result);
    if (url.pathname.startsWith("/v2/approval/proposals/")) return Response.json((await modules.capabilities.execute("approval.proposal.withdraw", { proposal: id }, identity)).result);
    if (route.operation === "work.plan_templates.read") return Response.json(PlanTemplate.array().parse(modules.work.planTemplates()));
    if (route.operation === "notifications.push") {
      const push = modules.notifications.push, owner = identity.actor.id;
      // Explicit ownership and role checks also apply when an injected policy is permissive.
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      if (url.pathname.endsWith("/key")) return Response.json(push.key(), { headers: { "Cache-Control": "no-store" } });
      if (request.method === "GET") return Response.json(push.devices(owner), { headers: { "Cache-Control": "no-store" } });
      if (url.pathname.endsWith("/test")) return Response.json(await push.test(owner));
      const body = request.method === "DELETE" ? undefined : await json(request);
      const value = store.db.transaction(() => {
        const value = request.method === "DELETE" ? push.remove(owner, id!) : request.method === "PATCH" ? push.update(owner, id!, body) : push.subscribe(owner, body, request.headers.get("user-agent") ?? "", request.headers.get("origin") ?? undefined);
        store.audit(identity, route.operation, "allow", undefined, "applied"); return value;
      })();
      audited = true;
      return value ? Response.json(value, { headers: { "Cache-Control": "no-store" } }) : new Response(null, { status: 204 });
    }
    if (route.operation === "agents.manage") {
      if (request.method === "GET") return Response.json(AgentInfo.array().parse(store.agents(now)));
      const body = await json(request);
      const parsed = (url.pathname.endsWith("/tokens") ? AgentTokenRequest : AgentRevokeRequest).safeParse(body);
      if (!parsed.success) throw new HubError("INVALID", { key: "agents.invalid_request", args: [] });
      const result = store.db.transaction(() => {
        const value = url.pathname.endsWith("/tokens") ? store.issueAgentToken(parsed.data.name, parsed.data.label)
          : (store.revokeAgent(parsed.data.name, parsed.data.label), undefined);
        store.audit(identity, route.operation, "allow", undefined, "applied"); return value;
      })();
      audited = true;
      return result ? Response.json(result, { headers: { "Cache-Control": "no-store" } }) : new Response(null, { status: 204 });
    }
    if (url.pathname.includes("/artifacts")) return await handleArtifacts(request, identity, store, modules);
    if (route.operation === "assistant.config") {
      if (request.method === "GET") await modules.assistantConfig.refresh();
      const value = request.method === "GET" ? modules.assistantConfig.view() : request.method === "DELETE" ? await modules.assistantConfig.clear() : await modules.assistantConfig.update(await json(request));
      return Response.json(value);
    }
    if (route.operation === "assistant.undo") {
      const body = await json(request);
      const requestId = RequestId.safeParse(body && typeof body === "object" && "request_id" in body ? body.request_id : undefined);
      if (!requestId.success) throw new HubError("INVALID", { key: "capability.invalid", args: [] });
      return Response.json(await modules.undo(id!, identity, requestId.data));
    }
    if (route.operation === "assistant.presentation") {
      const receipt = WorkbenchReceipt.safeParse(await json(request));
      if (!receipt.success) throw new HubError("INVALID", { key: "workbench.invalid_action", args: [] });
      modules.assistant.ownedConversation(id!, identity.actor.id);
      const call = modules.assistantStore.call(receipt.data.tool);
      const created = call?.capability === "work.project.create" && call.name === toolName(call.capability)
        && call.status === "succeeded" && !call.private_read && !call.change?.undone
        && modules.assistantMain.isMain(identity.actor.id, id!) && WorkCommandResult.safeParse(call.result).data;
      const project = created && created.kind === "project" && created.project.id === call?.change?.target;
      if (!call || call.turn !== receipt.data.turn || modules.assistantStore.turn(call.turn)?.conversation !== id
        || (!project && !WORKBENCH_TOOLS.some(name => toolName(name) === call.name)) || !["running", "succeeded"].includes(call.status))
        throw new HubError("CONFLICT", { key: "workbench.invalid_action", args: [] });
      modules.workbench.recordPresentation(receipt.data);
      return Response.json(receipt.data, { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "assistant.evaluation") {
      modules.assistant.ownedConversation(id!, identity.actor.id);
      return Response.json(modules.assistantStore.evaluation(id!, url.searchParams.get("presentations") === "1"), { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "assistant.read" && url.pathname.endsWith("/tools")) {
      const detail = modules.assistant.detail(id!, identity.actor.id);
      return Response.json(AssistantToolCall.array().parse(detail.turns.flatMap(turn => modules.assistantStore.calls(turn.id))));
    }
    if (route.operation === "work.command" || route.operation === "execution.command") {
      const body = await json(request);
      if (route.operation === "execution.command" && typeof body === "object" && body !== null && "operation" in body &&
        typeof body.operation === "object" && body.operation !== null && "op" in body.operation &&
        typeof body.operation.op === "string" && body.operation.op.startsWith("execution.runtime.update.")) {
        audited = true;
        return updateRuntime(store, identity, body, now);
      }
      const parsed = (route.operation === "work.command" ? WorkCommandRequest : ExecutionRoutineCommandRequest).safeParse(body);
      if (!parsed.success) throw new HubError("INVALID", { key: "index.invalid_work_command_parameters", args: [] });
      const { operation, request_id } = parsed.data;
      const respond = (result: unknown, status = 200) => {
        const headers = new Headers();
        if (route.operation === "work.command") {
          const command = WorkCommandRequest.parse(body).operation, outcome = WorkCommandResult.parse(result);
          const offline = modules.workCommands.offlineTargets(command, outcome);
          const advisory = modules.workCommands.advisoryTargets(command, outcome);
          if (offline.length) headers.set("X-Lumio-Offline-Targets", offline.join(", "));
          if (advisory.length) headers.set("X-Lumio-Advisory-Targets", advisory.join(", "));
        }
        return Response.json(result, { status, headers });
      };
      const commandDecision = decision = route.operation === "work.command"
        ? modules.workCommands.decision(identity, WorkCommandRequest.parse(body))
        : decide(identity.actor, { operation: route.operation, command: operation.op, args: operation.args });
      if (commandDecision.result === "needs_approval" && route.operation === "work.command") {
        const value = modules.workCommands.execute(WorkCommandRequest.parse(body), identity);
        audited = true; return respond(value, value.kind === "proposal" ? 202 : 200);
      }
      if (commandDecision.result !== "allow") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] }, { reason: commandDecision.result === "deny" ? commandDecision.reason : msg("v2.approval_required") });
      // These Work commands already have an HTTP path with its own transactional audit.
      if (capability(operation.op) && !isTaskProposalCapability(operation.op)) {
        return respond((await modules.capabilities.execute(operation.op, operation.args, identity, request_id)).result);
      }
      const receipt = operation.op === "work.task.delete" && identity.actor.role === "human"
        ? modules.workStore.receipt(identity.actor.id, request_id)?.result : undefined;
      const referenceCount = operation.op === "work.task.delete" && identity.actor.role === "human"
        && !(receipt?.kind === "trashed" && receipt.knowledge_references !== undefined)
        ? await modules.resources.count(operation.args.task, identity) : undefined;
      const workRequest = route.operation === "work.command" ? WorkCommandRequest.parse(body) : undefined;
      const checkTopics = workRequest && await modules.workCommands.topics.prepare(workRequest.operation, identity);
      const result = store.db.transaction(() => {
        const value = workRequest ? modules.workCommands.execute(workRequest, identity, undefined, undefined, checkTopics) : modules.routines.command(body, identity.actor.id);
        store.audit(identity, route.operation, decision.result, undefined, "applied");
        if (referenceCount !== undefined && "kind" in value && value.kind === "trashed" && value.knowledge_references === undefined) {
          modules.workStore.saveTrashReferenceCount(identity.actor.id, request_id, referenceCount);
          return { ...value, knowledge_references: referenceCount };
        }
        return value;
      })();
      audited = true;
      return respond(result);
    }
    const read = async (name: string, args: Record<string, unknown>) => Response.json((await modules.capabilities.execute(name, args, identity)).result);
    if (route.operation === "execution.overview") {
      const { before } = ExecutionOverviewQuery.parse(Object.fromEntries(url.searchParams));
      const overview = store.executionStore.transaction(() => {
        const tasks = modules.work.tasks();
        return store.executionStore.overview({
          visible: tasks.map(task => task.id),
          background: captureTranscriptionJobs(store.db),
          current: tasks.flatMap(({ turn }) => [turn.job, ...(turn.parallel ?? []).map(branch => branch.job)].filter((id): id is string => !!id)),
          needs: tasks.flatMap(({ outcome, turn }) => outcome === "open" && turn.holder === "human" && turn.round && turn.job
            && (RESPONSE_REASONS as readonly string[]).includes(turn.reason) ? [turn.job] : []),
        }, before);
      });
      if (!overview) throw new HubError("INVALID", { key: "jobs.job_not_found", args: [] });
      return Response.json(ExecutionOverview.parse(overview));
    }
    if (route.operation === "execution.read" && url.pathname.startsWith("/v2/execution/jobs")) {
      if (id && !JobSpec.shape.id.safeParse(id).success) throw new HubError("NOT_FOUND", { key: "jobs.job_not_found", args: [] });
      const filters = Object.fromEntries([...url.searchParams].map(([key, value]) => [key, key === "limit" ? Number(value) : value]));
      return Response.json((await modules.capabilities.execute(id ? "execution.job.show" : "execution.job.list",
        id ? { job: id } : filters, identity, undefined, { chronologicalJobs: !url.searchParams.has("limit") })).result);
    }
    if (route.operation === "execution.read") return id ? Response.json(ExecutionRoutine.parse(modules.routines.get(id))) : await read("execution.routine.list", {});
    if (route.operation === "work.read") {
      if (url.pathname === "/v2/work/attention") return await read("work.attention.list", {});
      if (url.pathname.startsWith("/v2/work/projects")) return await read(id ? "work.project.show" : "work.project.list", id ? { project: id } : Object.fromEntries(url.searchParams));
      if (id) return await read("work.task.show", { task: id });
      const params = Object.fromEntries(url.searchParams); if (params.q !== undefined) { params.query = params.q; delete params.q; }
      return await read("work.task.list", params);
    }
    if (route.operation === "assistant.memory.read") return Response.json(await modules.assistant.memories(identity.actor.id));
    if (route.operation === "assistant.memory.command") {
      const result = await modules.assistant.memoryCommand(await json(request), identity.actor.id, () => {
        store.audit(identity, route.operation, decision.result, undefined, "applied");
      });
      audited = true; return Response.json(result);
    }
    if (route.operation === "assistant.read" && url.pathname.endsWith("/messages")) {
      const params = Object.fromEntries(url.searchParams);
      const query = AssistantMessagePageQuery.safeParse({
        ...params,
        ...(params.include_latest_turn === "1" ? { include_latest_turn: true } : {}),
        ...(params.limit === undefined ? {} : { limit: /^\d+$/.test(params.limit) ? Number(params.limit) : NaN }),
      });
      if (!query.success || url.searchParams.size !== Object.keys(params).length) {
        throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
      }
      const page = modules.assistant.messagePage(id!, identity.actor.id, query.data);
      if (query.data.include_latest_turn) {
        if (!modules.assistantMain.isMain(identity.actor.id, id!))
          throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
        page.latest_turn = modules.assistantStore.latestTurn(id!);
      }
      return Response.json(AssistantMessagePage.parse(page), { headers: { "Cache-Control": "no-store" } });
    }
    const briefInputs = (deskId: string) => {
      const inputs = briefInputsFor(deskId, modules.work, store.executionStore, modules.deskStore.get(identity.actor.id).desks[deskId] ?? []);
      if (!inputs) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
      return inputs;
    };
    if (route.operation === "desk.read") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      if (route.path === "/v2/desk/annotations") {
        const docId = url.searchParams.get("doc")?.trim();
        if (!docId) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
        return Response.json({ annotations: modules.deskStore.listAnnotations(identity.actor.id, docId) }, { headers: { "Cache-Control": "no-store" } });
      }
      if (route.path === "/v2/desk/inbox-route") {
        const parsed = InboxIntentRequest.safeParse(await json(request));
        if (!parsed.success) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
        const projects = modules.work.projects();
        const routed = await routeInboxIntent(parsed.data, projects);
        return Response.json(routed, { headers: { "Cache-Control": "no-store" } });
      }
      if (route.path === "/v2/desk/brief") {
        const deskId = url.searchParams.get("desk")?.trim() || "free";
        if (deskId.startsWith("desk_")) return Response.json(await modules.topicCards.read(identity.actor.id,deskId,false),{headers:{"Cache-Control":"no-store"}});
        const inputs = briefInputs(deskId);
        const brief = readDeskBrief(modules.deskStore, identity.actor.id, deskId, inputs);
        return Response.json(brief, { headers: { "Cache-Control": "no-store" } });
      }
      if (route.path === "/v2/desk/context-inspector") {
        const convParam = url.searchParams.get("conversation")?.trim();
        if (url.searchParams.has("view")) {
          const query = TurnDiagnosticsQuery.safeParse({ turns:url.searchParams.get("turns") ?? undefined });
          if (!query.success || url.searchParams.get("view") !== "turns" || convParam || url.searchParams.has("export"))
            throw new HubError("INVALID", { key:"v2.invalid_assistant_request_parameters", args:[] });
          const main = modules.assistantMain.mainConversation(identity.actor.id);
          return Response.json(inspectTurns(store.db, modules.assistantStore, identity.actor.id, main, query.data.turns),
            { headers:{ "Cache-Control":"no-store" } });
        }
        if (url.searchParams.has("export")) {
          const query = TurnDiagnosticsQuery.safeParse({
            turns: url.searchParams.get("turns") ?? undefined, text: url.searchParams.get("text") ?? undefined,
          });
          if (!query.success || url.searchParams.get("export") !== "turns" || convParam)
            throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
          const main = modules.assistantMain.mainConversation(identity.actor.id);
          const report = exportTurnDiagnostics(store.db, modules.assistantStore, identity.actor.id, main,
            query.data.turns, query.data.text === "1");
          return Response.json(report, { headers: { "Cache-Control": "no-store",
            "Content-Disposition": 'attachment; filename="lumio-turns.json"' } });
        }
        const limit = Number(url.searchParams.get("limit") ?? 12);
        const mainConv = convParam || modules.assistantMain.mainConversation(identity.actor.id);
        const inspected = inspectConversationContext(store.db, identity.actor.id, mainConv, Number.isFinite(limit) ? limit : 12,
          url.searchParams.get("activity") === "1" ? turn => modules.assistantStore.inspectorActivity(turn) : undefined);
        return Response.json(inspected, { headers: { "Cache-Control": "no-store" } });
      }
      return Response.json(modules.deskStore.get(identity.actor.id,url.searchParams.get("topics")==="1"), { headers: { "X-Lumio-Topics":"1", "X-Lumio-Desk-Scene": "1", "X-Lumio-Shared-Input":process.env.LUMIO_SHARED_INTAKE==="0"?"0":"1", "Cache-Control": "no-store" } });
    }
    if (route.operation === "desk.write") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      if (route.path === "/v2/desk/brief/refresh") {
        const parsed = DeskBriefRefreshRequest.safeParse(await json(request));
        if (!parsed.success) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
        const deskId = parsed.data.desk;
        if (deskId.startsWith("desk_")) return Response.json(await modules.topicCards.read(identity.actor.id,deskId,true),{headers:{"Cache-Control":"no-store"}});
        const inputs = briefInputs(deskId);
        const refreshed = await generateDeskBrief(identity.actor.id, deskId, inputs, { db: store.db, ai: modules.ai });
        const latest = briefInputs(deskId);
        const fingerprint = briefFingerprint(latest);
        const brief = fingerprint === briefFingerprint(inputs) ? refreshed : buildHeuristicBrief(deskId, latest);
        return Response.json(modules.deskStore.putBrief(identity.actor.id, brief, fingerprint), { headers: { "Cache-Control": "no-store" } });
      }
      if (route.path === "/v2/desk/annotations") {
        const parsed = PaperAnnotationCreate.safeParse(await json(request));
        if (!parsed.success) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
        const created = modules.deskStore.createAnnotation(identity.actor.id, parsed.data);
        return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
      }
      if (route.path === "/v2/desk/annotations/<id>" && id) {
        const deleted = modules.deskStore.deleteAnnotation(identity.actor.id, id);
        return Response.json({ deleted }, { headers: { "Cache-Control": "no-store" } });
      }
      if (url.searchParams.get("topics") === "command") {
        const command = TopicCommand.safeParse(await json(request));
        if (!command.success) throw new HubError("INVALID",{key:"v2.invalid_assistant_request_parameters",args:[]});
        const result = await changeTopic(modules,identity,decide,command.data,now);
        return Response.json(result.state,{headers:{"Cache-Control":"no-store"}});
      }
      const parsed = DeskStateUpdate.safeParse(await json(request));
      if (!parsed.success) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
      const saved = modules.deskStore.put(identity.actor.id, parsed.data, now.toISOString(),url.searchParams.get("topics")==="1");
      if (saved.conflict) throw new HubError("CONFLICT", { key: "editing.revision_conflict", args: [] });
      return Response.json(saved.state, { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "assistant.read") return Response.json(id ? modules.assistant.detail(id, identity.actor.id) : modules.assistant.conversations(identity.actor.id));
    if (route.operation === "assistant.main") {
      if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      const lookup = AssistantMainEnsure.safeParse(await json(request));
      if (!lookup.success)
        throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
      if (route.path === "/v2/assistant/chat/receipt") {
        const owner = identity.actor.id;
        const receipt = modules.assistantStore.receipt(owner, lookup.data.request_id);
        const turn = receipt && modules.assistantStore.turn(receipt.turn);
        if (!receipt || !turn || !modules.assistantMain.isMain(owner, turn.conversation) ||
            !AssistantChatRequest.safeParse(JSON.parse(receipt.input)).data?.glasses)
          throw new HubError("NOT_FOUND", { key: "index.conversation_not_found", args: [] });
        const conversation = modules.assistant.ownedConversation(turn.conversation, owner);
        const messages = modules.assistantStore.messages(turn.conversation, [turn.id]);
        return Response.json(AssistantChatResult.parse({ conversation, turn, messages }), { headers: { "Cache-Control": "no-store" } });
      }
      const main = store.db.transaction(() => {
        const main = ensureMain();
        store.audit(identity, route.operation, decision.result, undefined, "applied");
        return main;
      }).immediate();
      audited = true;
      return Response.json(main, { headers: { "Cache-Control": "no-store" } });
    }
    if (route.operation === "assistant.stop") {
      const input = AssistantChatStopRequest.safeParse(await json(request));
      if (!input.success) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
      const { conversation, request_id } = input.data;
      const owner = identity.actor.id;
      modules.assistant.ownedConversation(conversation, owner);
      const receipt = modules.assistantStore.receipt(owner, request_id);
      const turn = receipt && modules.assistantStore.turn(receipt.turn);
      if (!turn || turn.conversation !== conversation || !modules.assistantMain.isMain(owner, conversation))
        throw new HubError("NOT_FOUND", { key: "index.conversation_not_found", args: [] });
      if (turn.status === "running") modules.assistant.stopMainChat(owner, request_id);
      // Abort is cooperative. Readers must wait for a persisted terminal state.
      return Response.json(AssistantTurn.parse(turn), { headers: { "Cache-Control": "no-store" } });
    }
    const parsed = AssistantChatRequest.safeParse(await json(request));
    if (!parsed.success) throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
    const owner = identity.actor.id;
    if (parsed.data.glasses) {
      if (identity.actor.role !== "human" || decide(identity.actor, { operation: "assistant.main" }).result !== "allow")
        throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
      parsed.data.conversation ??= ensureMain().conversation;
    }
    const conversation = parsed.data.conversation && modules.assistant.ownedConversation(parsed.data.conversation, owner);
    const native = conversation ? conversation.native_session : undefined;
    const main = !!conversation && !native && modules.assistantMain.isMain(owner, conversation.id);
    if ((parsed.data.reply_to || parsed.data.keep_running || parsed.data.focus || parsed.data.glance || parsed.data.journal_range || parsed.data.personal_edit) && !main)
      throw new HubError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
    const personal = main && modules.personal?.owner === owner ? modules.personal : undefined;
    if ((parsed.data.journal_range || parsed.data.personal_edit) && !personal)
      throw new HubError("NOT_FOUND", { key: "personal.unavailable", args: [] });
    if (parsed.data.record_idea && decide(identity.actor, { operation: "knowledge.create" }).result !== "allow") {
      throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
    }
    if (parsed.data.glance) {
      const glance = modules.glances.get(parsed.data.glance, owner);
      if (parsed.data.capture && (glance.used_by.capture !== parsed.data.capture ||
          !modules.inbox?.ownsSavedGlance(owner, parsed.data.capture, glance.id)))
        throw new HubError("NOT_FOUND", { key: "glance.not_found", args: [] });
      const receipt = modules.assistantStore.receipt(owner, parsed.data.request_id);
      const replay = conversation && receipt && modules.assistantStore.userMessage(conversation.id, receipt.turn);
      if (glance.used_by.message && glance.used_by.message !== (replay ? replay.id : undefined)) {
        throw new HubError("CONFLICT", { key: "glance.conflict", args: [] });
      }
    }
    const profile = parsed.data.profile ?? (conversation ? conversation.profile : undefined);
    const foreground = main && !parsed.data.glance && !parsed.data.personal_edit && !parsed.data.journal_range
      ? modules.native.foreground(owner) : undefined;
    if (foreground?.profile && profile && profile !== foreground.profile)
      throw new HubError("CONFLICT", { key: "ai.conflict", args: [] });
    if (main && profile && !foreground?.session) {
      const selected = modules.ai.get(owner, profile);
      if (selected.profile.engine !== "lumio" || !selected.connection.base_url)
        throw new HubError("INVALID", { key: "ai.api_profile_required", args: [] }, { reason: "ai-api-profile-required" });
    }
    // A model can be silent while thinking. The chat deadline below bounds the turn.
    server.timeout(request, 0);
    await modules.assistantConfig.refresh();
    // No await between this gate and registering the chat. Already accepted
    // desk inputs remain eligible for first execution after the restart.
    if (modules.draining) {
      execution = "deferred";
      const options = { status: 503, headers: { "Retry-After": "3", "Cache-Control": "no-store" } };
      const { request_id } = parsed.data;
      const queued = main && conversation && modules.assistantStore.inputs.command(owner,
        { action: "list", conversation: conversation.id, request_id }, now.toISOString()).items.length;
      // An accepted input can still start after restart. Only an explicit
      // rejection without either receipt may return text to the composer.
      if (queued || modules.assistantStore.receipt(owner, request_id)) return new Response(null, options);
      return Response.json(ApiError.parse({ error: {
        code: "INTERNAL", reason: "chat-not-admitted", message: msg("v2.chat_not_admitted"),
      } }), options);
    }
    const signal = AbortSignal.any([...(native || foreground?.session || parsed.data.keep_running ? [] : [request.signal]), modules.signal, AbortSignal.timeout(native || foreground?.session ? 1800000 : 120000)]);
    const includePersonal = request.headers.get("X-Lumio-Personal-Receipts") === "1";
    const chat = (event?: (value: AssistantEvent) => void) => {
      const run = () => modules.assistant.chat(parsed.data, owner, { signal, event });
      return main ? modules.notices.duringChat(run) : run();
    };
    if (request.headers.get("accept")?.includes("application/x-ndjson")) {
      const progress = request.headers.get("X-Lumio-Assistant-Progress") === "1";
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        let terminal = false;
        let final: Extract<AssistantEvent, { type: "result" | "error" }> | undefined;
        const send = (value: AssistantEvent) => {
          if (request.signal.aborted) return;
          if (!progress && (value.type === "model_waiting" || value.type === "reasoning")) return;
          terminal ||= value.type === "result" || value.type === "error";
          try { controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`)); }
          catch { /* A closed reader cannot interrupt workbench tools or background generation. */ }
        };
        const event = (value: AssistantEvent) => {
          // Existing NDJSON clients require the result or error to be the last frame.
          if (main && (value.type === "result" || value.type === "error")) final = value;
          else send(value);
        };
        void modules.trackChat(chat(event)
          .then(async (result) => {
            if (final && !signal.aborted) {
              await modules.notices.drain().catch(() => {});
              if (!signal.aborted) modules.notices.announce(owner, notice =>
                send(AssistantEvent.parse({ type: "notice", turn: result.turn.id, notice })));
            }
            if (includePersonal && personal && !signal.aborted) {
              for (const receipt of personal.receipts(result.turn.id)) send({ type: "personal", turn: result.turn.id, receipt });
            }
            if (!terminal) send(final ?? (result.turn.status === "done" ? { type: "result", turn: result.turn.id, messages: result.messages }
              : { type: "error", turn: result.turn.id, error: result.turn.error ?? msg("v2.this_round_is_running_or_its_outcome_is_unknown_inspect_the_conversa") }));
          })
          .catch(() => {
            if (final && !terminal) try { send(final); } catch { /* client disconnected */ }
            // The client can inspect the persisted turn after reconnecting.
          })
          .finally(() => { try { controller.close(); } catch { /* client disconnected */ } }));
      } });
      return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
    }
    const result = await modules.trackChat(chat());
    if (main) void modules.notices.drain().catch(() => {});
    const receipts = includePersonal && personal?.receipts(result.turn.id);
    const personalSummary = receipts && receipts.map(({ operation, result }) => {
      const title = "title" in operation.args ? operation.args.title : undefined;
      return [title, msg(`personal.receipt.${result.status}`)].filter(Boolean).join(" · ");
    }).join("\n");
    return Response.json(personalSummary ? { ...result, personal: receipts, personal_summary: personalSummary } : result,
      personal ? { headers: { "Cache-Control": "no-store" } } : undefined);
  } catch (cause) {
    const error = moduleError(cause);
    execution = error?.code ?? (cause instanceof HubError ? cause.code : "INTERNAL");
    throw error ?? cause;
  } finally {
    if (!audited && (!["work.read", "execution.read", "assistant.read", "assistant.memory.read"].includes(route.operation) || execution !== "applied" || decision.result !== "allow")) {
      store.audit(identity, route.operation, decision.result, undefined, execution);
    }
  }
}
