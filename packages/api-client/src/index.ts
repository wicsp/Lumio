import { LensCommand, LensStatus } from "@lumio/schema";
import { MarkdownCommand, MarkdownResult, TypstPublished, TypstPublishRequest } from "@lumio/schema";
import { ReadingFeed, ReadingCommand, ReadingUpdate, ReadingCancel, ReadingReceipt, ReadingList } from "@lumio/schema";
import {DeviceFileRequest,DeviceFileResult,DeskFile,InputItem,SharedReading,InputProgress} from "@lumio/schema";
import { RetentionInventory, VersionLinks, VersionPage, RevisionCommand, RevisionResult, MemoryCatalog, MemorySetting } from "@lumio/schema";
import { GitHubAccountView, GitHubAccountCommand, GitHubProjectSelection, InstanceGitHubCommand, InstanceGitHubView, ProjectDeliverySetupCommand, ProjectDeliverySetupView, ProjectOperationRequest, ProjectOperationReceipt, ProjectOperationSettings, ProjectOperationPolicyUpdate, ProjectDeploymentView } from "@lumio/schema";
import { AgentConcurrencyView, AgentConcurrencyUpdate, ApprovalSummaryRequest, ApprovalSummaryResult } from "@lumio/schema";
import { ImageHostingSettings, ImageHostingUpdate, ImageUploadResult } from "@lumio/schema";
import { SecurityReviewRequest, SecurityReviewResult, Glance } from "@lumio/schema";
import { Collection, CollectionSubmit } from "@lumio/schema";
import { Capture, CaptureCommand, CaptureList, CaptureListArgs, CaptureProxySettings, CaptureProxyUpdate, KnowledgeAIBinding, KnowledgeAIBindingUpdate, CaptureCreate, CaptureCreateResult, KnowledgeBodyCommand, KnowledgeAiNoteCommand, KnowledgeAiNoteResult, KnowledgeOriginal, KnowledgeOriginalShowArgs, ResourceSummary } from "@lumio/schema";
import {ForegroundBinding,ForegroundUpdate,AIConnection,AIConnectionInput,AIProfile,AIProfileInput,AIConfiguration,AssistantDefaultBinding,AssistantDefaultBindingUpdate,AIRuntime,NativeConnectionAction,NativeConnectionView,NativeSession,NativeCreate,NativeAction,NativeEventRecord} from "@lumio/schema";
import { DiscussionPage, DiscussionQuery, MainInputCommand, MainInputPage, WorkbenchReceipt, AssistantEvaluation, AssistantMain, AssistantMainEnsure, TurnDiagnostics, ContextTimeline, ContextInspectorResponse, DeskBrief, DeskBriefRefreshRequest, DeskState, DeskStateUpdate, TopicCommand, Exploration, ExplorationCommand, ExplorationList, ExplorationListArgs, InboxIntentRequest, InboxIntentResult, NoticeCommand, NoticeCommandResult, NoticeList, NoticeListArgs, PaperAnnotation, PaperAnnotationCreate, PaperAnnotationList } from "@lumio/schema";
import { AIQuotaSettings, AIQuotaView, AIQuotaViews, AliyunBillingUpdate } from "@lumio/schema";
import { KnowledgeGraph, KnowledgeGraphArgs, Id, KnowledgeDocument, KnowledgeEditHistory, KnowledgeUpdateRequest, KnowledgeUpdateResult, KnowledgeRelatedRequest, KnowledgeRelatedResult, KnowledgeReferencesRequest, KnowledgeReferencesResult } from "@lumio/schema";
import { KnowledgeTemplateRequest, KnowledgeTemplateResult, PaperResolveRequest, PaperResolveResult, KnowledgeCreateRequest, KnowledgeCreateResult } from "@lumio/schema";
import { ExecutionTarget, ExecutionTargetListArgs } from "@lumio/schema";
import { AssistantChatStopRequest, AssistantTurn, AssistantMessagePage, AssistantMessagePageQuery } from "@lumio/schema";
import { AssistantConversationDeleteRequest, KnowledgeDeleteRequest, TrashListArgs, TrashListResult, TrashPurgeRequest, TrashPurgeResult, TrashRestoreRequest, TrashRestoreResult, TrashResult } from "@lumio/schema";
import { PushSubscriptionInput, PushDevice, PushDeviceUpdate, PushPublicKey, PushTestResult } from "@lumio/schema";
import { AgentInfo, AgentTokenIssued, AgentTokenRequest, AgentRevokeRequest, ClientInvite, ClientInviteRequest, ClientJoin, ClientJoinRequest, RuntimeInvite, RuntimeInviteRequest } from "@lumio/schema";
import { AssistantConfigView, AssistantConfigUpdate, AssistantToolCall, ExecutionJobListArgs, RequestId, WorkTaskListArgs, WorkAttention, WorkCommandRequest, WorkCommandResult, PlanTemplate, type WorkCommand, WorkTask, WorkTaskDetail, WorkProject, ExecutionRoutine, ExecutionRoutineCommandRequest, ExecutionRoutineInfo,
  ProjectStatus, AssistantMemory, AssistantMemoryCommandRequest, AssistantMemoryCommandResult, AssistantChatRequest, AssistantChatResult, AssistantConversation, AssistantConversationDetail, AssistantEvent, StoredArtifact, idOf } from "@lumio/schema";
import { ExecutionOverview, ExecutionOverviewQuery, JobLiveView, JobActivityPage, JobActivityQuery, JobAction, JobActionReceipt, JobAttention, JobActivityCapabilities } from "@lumio/schema";
import { Job, JobSpec, JobStatus, RuntimeName, SubmitJob, RuntimeInfo, Actor, OperationRequest, OperationResult, Proposal, ProposalStatus, ApiError, CheckResult, LinksResult, NoteDetail, SearchResult, type ApiErrorCode, type NoteRef } from "@lumio/schema";

export type StreamFailure = "network" | "truncated" | "protocol" | "aborted";
export class ApiClientError extends Error {
  streamFailure?: StreamFailure;
  hubUrl?: string;
  readonly code: ApiErrorCode;
  readonly operation: ApiError["error"]["operation"];
  readonly reason: string | undefined;
  readonly proposal: string | undefined;
  constructor(error: ApiError["error"], public readonly status?: number) {
    super(error.message);
    this.name = "ApiClientError";
    this.code = error.code;
    this.operation = error.operation;
    this.reason = error.reason;
    this.proposal = error.proposal;
  }
}
export { SubmitJob };
export interface SubmitJobInput {
  runtime: string; run: import("@lumio/schema").JobRun; connection?: string; workdir?: string; timeout_seconds?: number; gpus?: number[];
}
export interface QueryOptions { includePrivate?: boolean }
export interface SearchOptions extends QueryOptions { type?: NoteRef["type"]; limit?: number }

export function createClient(options: { url: string; token?: string; language?: string; fetch?: typeof globalThis.fetch; onOfflineTargets?: (targets: string[]) => void }) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const base = options.url.replace(/\/+$/, "");
  function transportError(message: string, status?: number): ApiClientError {
    const error = new ApiClientError({ code: "INTERNAL", message }, status);
    if (status === undefined) { try { error.hubUrl = new URL(base).origin; } catch { /* invalid URL */ } }
    return error;
  }
  let topicSupport = false;
  let deskScene = false, sharedInput=false;
  async function request<T>(path: string, params: Record<string, string>, schema: { parse(value: unknown): T }, body?: unknown, method?: string, signal?: AbortSignal, extraHeaders?: Record<string, string>): Promise<T> {
    let status: number | undefined;
    try {
      const url = new URL(`${base}${path}`);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      const multipart = body instanceof FormData ? body : undefined;
      const response = await fetcher(url, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { ...(options.language ? { "Accept-Language": options.language } : {}), ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}), ...(body === undefined || multipart ? {} : { "Content-Type": "application/json" }), ...extraHeaders },
        ...(body === undefined ? {} : { body: multipart ?? JSON.stringify(body) }), ...(signal ? { signal } : {}), redirect: "error",
      });
      status = response.status;
      if (response.status === 204 && response.ok) return schema.parse(undefined);
      const responseBody: unknown = await response.json();
      if (!response.ok) throw new ApiClientError(ApiError.parse(responseBody).error, response.status);
      const result = schema.parse(responseBody);
      if (path === "/v2/desk" && body === undefined) topicSupport = response.headers.get("X-Lumio-Topics") === "1";
      if (path === "/v2/desk" && body === undefined) deskScene = response.headers.get("X-Lumio-Desk-Scene") === "1";
      if (path==="/v2/desk"&&body===undefined)sharedInput=response.headers.get("X-Lumio-Shared-Input")==="1";
      const offline = response.headers.get("X-Lumio-Offline-Targets");
      if (offline) options.onOfflineTargets?.(offline.split(",").map(target => target.trim()));
      return result;
    } catch (cause) {
      if (cause instanceof ApiClientError) throw cause;
      // Fetch/schema errors can contain request URLs or response data. Do not expose them.
      throw transportError("无法调用 Hub，或 Hub 返回了不合法的响应", status);
    }
  }
  function validate<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ApiClientError({ code: "INVALID", message: "请求参数不合法" });
    return parsed.data;
  }
  const queryParams = (options: QueryOptions): Record<string, string> => options.includePrivate === undefined ? {} : { include_private: String(options.includePrivate) };
  return {
    lens(input: LensCommand, signal?: AbortSignal) {
      return request("/v2/lens/control", {}, LensStatus, validate(LensCommand, input), "POST", signal);
    },
    securityReview(input: SecurityReviewRequest) {
      return request("/v2/security/review", {}, SecurityReviewResult, validate(SecurityReviewRequest, input));
    },
    submitCollection(input: CollectionSubmit) {
      return request("/v2/collections", {}, Collection, validate(CollectionSubmit, input));
    },
    collection(id: string) {
      return request(`/v2/collections/${validate(idOf("col"), id)}`, {}, Collection);
    },
    capture(input: CaptureCreate) {
      return request("/v2/inbox/captures", {}, CaptureCreateResult, validate(CaptureCreate, input));
    },
    captures(args: Partial<CaptureListArgs> = {}) {
      const parsed = validate(CaptureListArgs, args);
      return request("/v2/inbox/captures", { untriaged: String(parsed.untriaged), limit: String(parsed.limit) }, CaptureList);
    },
    getCapture(id: string) {
      return request(`/v2/inbox/captures/${validate(idOf("cap"), id)}`, {}, Capture);
    },
    captureCommand(id: string, input: CaptureCommand) {
      return request(`/v2/inbox/captures/${validate(idOf("cap"), id)}/commands`, {}, Capture, validate(CaptureCommand, input));
    },
    /** 全局捕获键的所见（ADR 0066，C1-5）：只读，human 专用。 */
    glance(id: string) {
      return request(`/v2/glances/${validate(idOf("gln"), id)}`, {}, Glance);
    },
    /** 所见的截图（JPEG / PNG）。截图已按保留期删除或无权查看时抛 NOT_FOUND。 */
    async glanceImage(id: string): Promise<Blob> {
      const path = `/v2/glances/${validate(idOf("gln"), id)}/image`; let status: number | undefined;
      try {
        const response = await fetcher(new URL(`${base}${path}`), { headers: { ...(options.language ? { "Accept-Language": options.language } : {}), ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) }, redirect: "error" });
        status = response.status;
        if (!response.ok) throw new ApiClientError(ApiError.parse(await response.json()).error, status);
        const type = (response.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (type !== "image/jpeg" && type !== "image/png") throw transportError("Hub 返回的截图格式不合法", status);
        return new Blob([await response.arrayBuffer()], { type });
      } catch (cause) {
        if (cause instanceof ApiClientError) throw cause;
        throw transportError("无法读取截图", status);
      }
    },
    captureProxySettings() {
      return request("/v2/inbox/proxy-settings", {}, CaptureProxySettings);
    },
    saveCaptureProxySettings(input: CaptureProxyUpdate) {
      return request("/v2/inbox/proxy-settings", {}, CaptureProxySettings, validate(CaptureProxyUpdate, input), "PUT");
    },
    knowledgeBindings() {
      return request("/v2/ai/knowledge-bindings", {}, KnowledgeAIBinding.array());
    },
    saveKnowledgeBinding(input: KnowledgeAIBindingUpdate) {
      return request("/v2/ai/knowledge-bindings", {}, KnowledgeAIBinding.array(), validate(KnowledgeAIBindingUpdate, input), "PUT");
    },
    showOriginal(ref: string) {
      return request("/v2/knowledge/originals", validate(KnowledgeOriginalShowArgs, { ref }), KnowledgeOriginal);
    },
    readingFeed(revision?: string, signal?: AbortSignal) {
      return request("/v2/assistant/readings/feed", revision ? { revision } : {}, ReadingFeed, undefined, "GET", signal);
    },
    readingCommand(input: ReadingCommand) {
      return request("/v2/assistant/readings/subscription", {}, ReadingUpdate, validate(ReadingCommand, input));
    },
    readings() { return request("/v2/assistant/readings", {}, ReadingList); },
    reading(job: string) { return request("/v2/assistant/readings/" + validate(idOf("job"), job), {}, ReadingReceipt); },
    cancelReading(job: string) { return request("/v2/assistant/readings/cancel", {}, ReadingReceipt, validate(ReadingCancel, { job })); },
    aiConfiguration(){return request("/v2/ai/config",{},AIConfiguration);},
    /** ADR 0083：账号级默认助手 Profile，存在 Hub。 */
    foreground() { return request("/v2/ai/foreground", {}, ForegroundBinding); },
    setForeground(input: ForegroundUpdate) {
      return request("/v2/ai/foreground", {}, ForegroundBinding, validate(ForegroundUpdate, input), "PUT");
    },
    assistantDefault() { return request("/v2/ai/assistant-binding", {}, AssistantDefaultBinding.nullable()); },
    setAssistantDefault(input: AssistantDefaultBindingUpdate) {
      return request("/v2/ai/assistant-binding", {}, AssistantDefaultBinding.nullable(), validate(AssistantDefaultBindingUpdate, input), "PUT");
    },
    agentConcurrency() { return request("/v2/ai/concurrency", {}, AgentConcurrencyView); },
    setAgentConcurrency(input: AgentConcurrencyUpdate) {
      return request("/v2/ai/concurrency", {}, AgentConcurrencyView, validate(AgentConcurrencyUpdate, input), "PUT");
    },
    aiUsage() { return request("/v2/ai/usage", {}, AIQuotaViews); },
    saveAliyunBilling(id: string, input: AliyunBillingUpdate) {
      return request(`/v2/ai/connections/${validate(idOf("aic"), id)}/usage/aliyun-billing`, {}, AIQuotaView, validate(AliyunBillingUpdate, input), "PUT");
    },
    refreshAIUsage(id: string) {
      return request(`/v2/ai/connections/${validate(idOf("aic"), id)}/usage/refresh`, {}, AIQuotaView, undefined, "POST");
    },
    saveAIUsageSettings(id: string, settings: AIQuotaSettings) {
      return request(`/v2/ai/connections/${validate(idOf("aic"), id)}/usage/settings`, {}, AIQuotaView, validate(AIQuotaSettings, settings), "PUT");
    },
    bindAntigravityUsage(id: string) {
      return request(`/v2/ai/connections/${validate(idOf("aic"), id)}/usage/bind`, {}, AIQuotaView, undefined, "POST");
    },
    bindClaudeUsage(id: string) {
      return request(`/v2/ai/connections/${validate(idOf("aic"), id)}/usage/bind`, {}, AIQuotaView, undefined, "POST");
    },
    aiRuntimes(){return request("/v2/ai/runtimes",{},AIRuntime.array());},
    saveAIConnection(input:AIConnectionInput,id?:string){return request(`/v2/ai/connections${id?`/${validate(idOf("aic"),id)}`:""}`,{},AIConnection,validate(AIConnectionInput,input),id?"PUT":"POST");},
    saveAIProfile(input:AIProfileInput,id?:string){return request(`/v2/ai/profiles${id?`/${validate(idOf("aip"),id)}`:""}`,{},AIProfile,validate(AIProfileInput,input),id?"PUT":"POST");},
    nativeConnection(id: string) { return request(`/v2/ai/connections/${validate(idOf("aic"), id)}/auth`, {}, NativeConnectionView); },
    nativeConnectionAction(id: string, input: NativeConnectionAction) {
      return request(`/v2/ai/connections/${validate(idOf("aic"), id)}/auth`, {}, NativeConnectionView, validate(NativeConnectionAction, input));
    },
    createNativeSession(input:NativeCreate){return request("/v2/assistant/native-sessions",{},NativeSession,validate(NativeCreate,input));},
    nativeSessions(){return request("/v2/assistant/native-sessions",{},NativeSession.array());},
    nativeSession(id:string){return request(`/v2/assistant/native-sessions/${validate(idOf("ais"),id)}`,{},NativeSession);},
    nativeAction(id:string,input:NativeAction){return request(`/v2/assistant/native-sessions/${validate(idOf("ais"),id)}/actions`,{},NativeSession,validate(NativeAction,input));},
    nativeEvents(id:string,after=0){return request(`/v2/assistant/native-sessions/${validate(idOf("ais"),id)}/events`,{after:String(after)},NativeEventRecord.array());},
    knowledgeGraph(args: KnowledgeGraphArgs = {}) {
      const input = validate(KnowledgeGraphArgs, args);
      return request("/v2/knowledge/graph", Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])), KnowledgeGraph);
    },
    noteBodyCommand(input: KnowledgeBodyCommand) {
      return request("/v2/knowledge/note-commands", {}, KnowledgeAiNoteResult, validate(KnowledgeBodyCommand, input));
    },
    aiNoteCommand(input: KnowledgeAiNoteCommand) {
      return request("/v2/knowledge/ai-note-commands", {}, KnowledgeAiNoteResult, validate(KnowledgeAiNoteCommand, input));
    },
    /** 任意 Lumio ID 的可见摘要（ADR 0051）：对话与任务另带被知识引用的次数。 */
    resource(id: string, options: QueryOptions = {}) {
      return request(`/v2/resources/${encodeURIComponent(validate(Id, id))}`, queryParams(options), ResourceSummary);
    },
    imageHostingSettings() {
      return request("/v2/knowledge/image-hosting", {}, ImageHostingSettings);
    },
    saveImageHosting(input: ImageHostingUpdate) {
      return request("/v2/knowledge/image-hosting", {}, ImageHostingSettings, validate(ImageHostingUpdate, input), "PUT");
    },
    uploadNoteImage(id: string, file: File, signal?: AbortSignal) {
      const body = new FormData();
      body.set("image", file);
      return request("/v2/knowledge/notes/" + encodeURIComponent(validate(Id, id)) + "/images", {}, ImageUploadResult, body, "POST", signal);
    },
    messageNotes(message:string) {
      return request("/v2/knowledge/versions",{message:validate(Id,message)},VersionLinks);
    },
    sharedReading(note:string){return request("/v2/desk/reading",{note:validate(Id,note)},SharedReading)},
    submitMaterial(file:DeskFile){return request("/v2/desk/material",{},InputItem,validate(DeskFile,file))},
    deskFile(id:string,index:number){return request("/v2/desk/material",{request:id,index:String(index)},DeskFile)},
    deviceFiles(input:DeviceFileRequest){return request("/v2/desk/files",{},DeviceFileResult,validate(DeviceFileRequest,input))},
    inputProgress(){return request("/v2/desk/inputs",{},InputProgress)},
    retryCollection(id:string){return request(`/v2/collections/${validate(idOf("col"),id)}/retry`,{},Collection,{})},
    retentionInventory(){return request("/v2/knowledge/versions",{view:"inventory"},RetentionInventory)},
    noteVersions(note:string,older?:number) {
      return request("/v2/knowledge/versions",{view:"evidence",note:validate(Id,note),...(older?{older:String(older)}:{})},VersionPage);
    },
    revisionCommand(command:RevisionCommand) {
      return request("/v2/knowledge/revision-commands",{},RevisionResult,validate(RevisionCommand,command));
    },
    noteMemory() { return request("/v2/assistant/note-memory",{},MemoryCatalog); },
    setNoteMemory(setting:MemorySetting) {
      return request("/v2/assistant/note-memory",{},MemoryCatalog,validate(MemorySetting,setting));
    },
    knowledgeEditHistory(id: string, olderThan?: number) {
      const cursor = olderThan === undefined ? "" : "?" + new URLSearchParams({ older_than: String(olderThan) });
      return request(`/v2/knowledge/notes/${encodeURIComponent(validate(Id, id))}/history${cursor}`, {}, KnowledgeEditHistory);
    },
    knowledgeDocument(id: string) { return request(`/v2/knowledge/notes/${encodeURIComponent(validate(Id, id))}/document`, {}, KnowledgeDocument); },
    // 删除与回收站（ADR 0038）：只有人可用。任务与项目的删除走 workCommand。
    deleteNote(id: string, input: KnowledgeDeleteRequest) { return request(`/v2/knowledge/notes/${encodeURIComponent(validate(Id, id))}`, {}, TrashResult, validate(KnowledgeDeleteRequest, input), "DELETE"); },
    deleteConversation(id: string, input: AssistantConversationDeleteRequest) { return request(`/v2/assistant/conversations/${validate(idOf("conv"), id)}`, {}, TrashResult, validate(AssistantConversationDeleteRequest, input), "DELETE"); },
    trash(args: TrashListArgs = {}) { const input = validate(TrashListArgs, args); return request("/v2/trash", input.kind ? { kind: input.kind } : {}, TrashListResult); },
    restoreTrash(id: string, input: TrashRestoreRequest) { return request(`/v2/trash/${encodeURIComponent(validate(Id, id))}/restore`, {}, TrashRestoreResult, validate(TrashRestoreRequest, input)); },
    purgeTrash(id: string, input: TrashPurgeRequest) { return request(`/v2/trash/${encodeURIComponent(validate(Id, id))}`, {}, TrashPurgeResult, validate(TrashPurgeRequest, input), "DELETE"); },
    updateNote(id: string, input: KnowledgeUpdateRequest) { return request(`/v2/knowledge/notes/${encodeURIComponent(validate(Id, id))}/document`, {}, KnowledgeUpdateResult, validate(KnowledgeUpdateRequest, input), "PUT"); },
    relatedNotes(input: KnowledgeRelatedRequest) { return request("/v2/knowledge/related", {}, KnowledgeRelatedResult, validate(KnowledgeRelatedRequest, input)); },
    noteReferences(input: KnowledgeReferencesRequest) { return request("/v2/knowledge/references", {}, KnowledgeReferencesResult, validate(KnowledgeReferencesRequest, input)); },
    knowledgeTemplate(input: KnowledgeTemplateRequest) { return request("/v2/knowledge/templates", validate(KnowledgeTemplateRequest, input), KnowledgeTemplateResult); },
    resolvePaper(input: PaperResolveRequest) { return request("/v2/knowledge/papers/resolve", {}, PaperResolveResult, validate(PaperResolveRequest, input)); },
    createNote(input: KnowledgeCreateRequest) { return request("/v2/knowledge/notes", {}, KnowledgeCreateResult, validate(KnowledgeCreateRequest, input)); },
    pushKey() { return request("/v2/notifications/push/key", {}, PushPublicKey); },
    pushDevices() { return request("/v2/notifications/push/devices", {}, PushDevice.array()); },
    subscribePush(input: PushSubscriptionInput) { return request("/v2/notifications/push/devices", {}, PushDevice, validate(PushSubscriptionInput, input)); },
    updatePushDevice(id: string, input: PushDeviceUpdate) {
      return request(`/v2/notifications/push/devices/${validate(idOf("pdev"), id)}`, {}, PushDevice, validate(PushDeviceUpdate, input), "PATCH");
    },
    removePushDevice(id: string) { return request(`/v2/notifications/push/devices/${validate(idOf("pdev"), id)}`, {}, { parse: () => undefined }, undefined, "DELETE"); },
    testPush() { return request("/v2/notifications/push/test", {}, PushTestResult, {}); },
    agents() { return request("/v2/agents", {}, AgentInfo.array()); },
    issueAgentToken(input: AgentTokenRequest) { return request("/v2/agents/tokens", {}, AgentTokenIssued, validate(AgentTokenRequest, input)); },
    revokeAgent(input: AgentRevokeRequest) { return request("/v2/agents/revoke", {}, { parse: () => undefined }, validate(AgentRevokeRequest, input)); },
    executionJobs(filter: ExecutionJobListArgs = {}) {
      return request("/v2/execution/jobs", Object.fromEntries(Object.entries(validate(ExecutionJobListArgs, { limit: 20, ...filter })).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])), Job.array());
    },
    executionJob(id: string) { return request(`/v2/execution/jobs/${validate(idOf("job"), id)}`, {}, Job); },
    assistantConfig() { return request("/v2/assistant/config", {}, AssistantConfigView); },
    updateAssistantConfig(input: AssistantConfigUpdate) { return request("/v2/assistant/config", {}, AssistantConfigView, validate(AssistantConfigUpdate, input), "PUT"); },
    clearAssistantConfig() { return request("/v2/assistant/config", {}, AssistantConfigView, undefined, "DELETE"); },
    assistantTools(conversation: string) { return request(`/v2/assistant/conversations/${validate(idOf("conv"), conversation)}/tools`, {}, AssistantToolCall.array()); },
    undoAssistantTool(tool: string, request_id: string) { return request(`/v2/assistant/tools/${validate(idOf("tool"), tool)}/undo`, {}, WorkCommandResult, { request_id: validate(RequestId, request_id) }); },
    workAttention() { return request("/v2/work/attention", {}, WorkAttention.array()); },
    workCommand(input: WorkCommandRequest) { return request("/v2/work/commands", {}, WorkCommandResult, validate(WorkCommandRequest, input)); },
    githubAccount(command?: GitHubAccountCommand) {
      return request("/v2/settings/github", {}, GitHubAccountView, command && validate(GitHubAccountCommand,command));
    },
    selectGitHubRepository(project: string, selection: GitHubProjectSelection) {
      return request(`/v2/work/projects/${validate(idOf("prj"),project)}/github-repository`, {}, WorkCommandResult, validate(GitHubProjectSelection,selection));
    },
    instanceGitHub(project: string, command?: InstanceGitHubCommand) {
      return request(project === "settings" ? "/v2/settings/github/app" : `/v2/work/projects/${validate(idOf("prj"), project)}/instance-github`, {}, InstanceGitHubView,
        command && validate(InstanceGitHubCommand, command));
    },
    projectDeliverySetup(project: string) {
      return request(`/v2/work/projects/${validate(idOf("prj"), project)}/delivery-setup`, {}, ProjectDeliverySetupView);
    },
    projectDeliverySetupCommand(project: string, input: ProjectDeliverySetupCommand) {
      return request(`/v2/work/projects/${validate(idOf("prj"), project)}/delivery-setup`, {}, ProjectDeliverySetupView,
        validate(ProjectDeliverySetupCommand, input));
    },
    projectOperationSettings(project: string) {
      return request(`/v2/work/projects/${validate(idOf("prj"), project)}/operations`, {}, ProjectOperationSettings);
    },
    updateProjectOperationSettings(project: string, input: ProjectOperationPolicyUpdate) {
      return request(`/v2/work/projects/${validate(idOf("prj"), project)}/operations`, {}, ProjectOperationSettings,
        validate(ProjectOperationPolicyUpdate, input), "PUT");
    },
    requestProjectOperation(input: ProjectOperationRequest) {
      return request("/v2/work/project-operations", {}, ProjectOperationReceipt, validate(ProjectOperationRequest, input));
    },
    projectOperationReceipt(id: string) {
      return request(`/v2/work/project-operations/${encodeURIComponent(validate(RequestId, id))}`, {}, ProjectOperationReceipt);
    },
    projectDeployment(proposal: string) {
      return request(`/v2/work/project-deployments/${validate(idOf("prop"), proposal)}`, {}, ProjectDeploymentView);
    },
    workPlanTemplates() { return request("/v2/work/plan-templates", {}, PlanTemplate.array()); },
    saveWorkPlanTemplate(args: Extract<WorkCommand, { op: "work.plan_template.save" }>["args"], request_id: string) {
      return request("/v2/work/commands", {}, WorkCommandResult, validate(WorkCommandRequest, { request_id, operation: { op: "work.plan_template.save", args } }));
    },
    deleteWorkPlanTemplate(template: string, request_id: string) {
      return request("/v2/work/commands", {}, WorkCommandResult, validate(WorkCommandRequest, { request_id, operation: { op: "work.plan_template.delete", args: { template } } }));
    },
    workTasks(filter: Omit<WorkTaskListArgs, "status"> & { status?: string } = {}) {
      const input = validate(WorkTaskListArgs, filter);
      return request("/v2/work/tasks", Object.fromEntries(Object.entries(input)
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([key, value]) => [key === "query" ? "q" : key, value])), WorkTask.array());
    },
    workTask(id: string) { return request(`/v2/work/tasks/${validate(idOf("task"), id)}`, {}, WorkTaskDetail); },
    workProjects(filter: { status?: string } = {}) { return request("/v2/work/projects", filter.status ? { status: validate(ProjectStatus, filter.status) } : {}, WorkProject.array()); },
    workProject(id: string) { return request(`/v2/work/projects/${validate(idOf("prj"), id)}`, {}, WorkProject); },
    executionCommand(input: ExecutionRoutineCommandRequest) { return request("/v2/execution/commands", {}, ExecutionRoutine, validate(ExecutionRoutineCommandRequest, input)); },
    executionRoutines() { return request("/v2/execution/routines", {}, ExecutionRoutineInfo.array()); },
    executionRoutine(id: string) { return request(`/v2/execution/routines/${validate(idOf("rtn"), id)}`, {}, ExecutionRoutine); },
    jobArtifacts(id: string, query: QueryOptions = {}) { return request(`/v2/execution/jobs/${validate(idOf("job"), id)}/artifacts`, queryParams(query), StoredArtifact.array()); },
    artifact(id: string, query: QueryOptions = {}) { return request(`/v2/execution/artifacts/${validate(idOf("art"), id)}`, queryParams(query), StoredArtifact); },
    async artifactContent(id: string, query: QueryOptions & { library?: boolean } = {}): Promise<Response> {
      const path = `/v2/execution/artifacts/${validate(idOf("art"), id)}/content`; let status: number | undefined;
      try {
        const url = new URL(`${base}${path}`); if (query.library) url.searchParams.set("library","1"); for (const [key, value] of Object.entries(queryParams(query))) url.searchParams.set(key, value);
        const response = await fetcher(url, { headers: { ...(options.language ? { "Accept-Language": options.language } : {}), ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) }, redirect: "error" });
        status = response.status;
        if (!response.ok) throw new ApiClientError(ApiError.parse(await response.json()).error, status);
        return response;
      } catch (cause) {
        if (cause instanceof ApiClientError) throw cause;
        throw transportError("无法读取 Hub 归档文件", status);
      }
    },
    assistantMarkdown(command:MarkdownCommand) {
      return request("/v2/assistant/markdown",{},MarkdownResult,validate(MarkdownCommand,command));
    },
    memories() { return request("/v2/assistant/memories", {}, AssistantMemory.array()); },
    memoryCommand(input: AssistantMemoryCommandRequest) { return request("/v2/assistant/memory-commands", {}, AssistantMemoryCommandResult, validate(AssistantMemoryCommandRequest, input)); },
    /** 提醒（ADR 0059 第 4 节，A1-7）：默认不含静默级别。 */
    notices(args: Partial<NoticeListArgs> = {}) {
      const value = validate(NoticeListArgs, args);
      return request("/v2/notices", { ...(value.unread === undefined ? {} : { unread: String(value.unread) }), ...(value.level ? { level: value.level } : {}), limit: String(value.limit) }, NoticeList);
    },
    readNotices(request_id: string, notices: string[]) { return request("/v2/notices/commands", {}, NoticeCommandResult, validate(NoticeCommand, { request_id, op: "read", notices })); },
    /** 提前探索（ADR 0059 第 5 节，A1-9）。 */
    explorations(args: Partial<ExplorationListArgs> = {}) {
      const value = validate(ExplorationListArgs, args);
      return request("/v2/explorations", { ...(value.active === undefined ? {} : { active: String(value.active) }), limit: String(value.limit) }, ExplorationList);
    },
    explorationCommand(input: ExplorationCommand) { return request("/v2/explorations/commands", {}, Exploration, validate(ExplorationCommand, input)); },
    /** 主对话（ADR 0059，A1-3）：幂等，没有时由 Hub 创建。 */
    publishTypst(job: string) { return request("/v2/assistant/typst", {}, TypstPublished, validate(TypstPublishRequest,{job})); },
    discussion(input: DiscussionQuery) { return request("/v2/assistant/discussion", {}, DiscussionPage, validate(DiscussionQuery,input)); },
    mainInputs(input: MainInputCommand, resume = false) {
      return request("/v2/assistant/inputs", {}, MainInputPage, validate(MainInputCommand, input),
        undefined,undefined,resume ? {"X-Lumio-Resume":"1"} : undefined);
    },
    assistantMain(request_id: string) { return request("/v2/assistant/main", {}, AssistantMain, validate(AssistantMainEnsure, { request_id })); },
    /** 纸面书桌状态（ADR 0103）：跨设备同步每张桌子摊开的主纸与当前书桌。 */
    supportsSharedInput(){return sharedInput},
    supportsDeskScene() { return deskScene; },
    supportsTopics() { return topicSupport; },
    deskState() { return request("/v2/desk", { topics: "1" }, DeskState); },
    topicCommand(input: TopicCommand) { return request("/v2/desk", { topics: "command" }, DeskState, validate(TopicCommand,input), "PUT"); },
    saveDeskState(input: DeskStateUpdate) { return request("/v2/desk", topicSupport ? {topics:"1"} : {}, DeskState, validate(DeskStateUpdate, input), "PUT"); },
    /** 文本引用锚点覆盖层批注与收件箱意图路由（ADR 0104）。 */
    deskAnnotations(docId: string) { return request("/v2/desk/annotations", { doc: docId }, PaperAnnotationList); },
    createDeskAnnotation(input: PaperAnnotationCreate) { return request("/v2/desk/annotations", {}, PaperAnnotation, validate(PaperAnnotationCreate, input)); },
    deleteDeskAnnotation(id: string) { return request(`/v2/desk/annotations/${validate(idOf("ann"), id)}`, {}, { parse: (v: unknown) => v as { deleted: boolean } }, undefined, "DELETE"); },
    routeInboxIntent(input: InboxIntentRequest) { return request("/v2/desk/inbox-route", {}, InboxIntentResult, validate(InboxIntentRequest, input)); },
    /** L2 桌面工作记忆与开发期上下文透视（ADR 0105）。 */
    deskBrief(desk: string) { return request("/v2/desk/brief", { desk }, DeskBrief); },
    refreshDeskBrief(desk: string) { return request("/v2/desk/brief/refresh", {}, DeskBrief, validate(DeskBriefRefreshRequest, { desk })); },
    deskContextTimeline(turns = 7) {
      return request("/v2/desk/context-inspector", { view: "turns", turns: String(turns) }, ContextTimeline);
    },
    deskTurnDiagnostics(turns = 7, text = false) {
      return request("/v2/desk/context-inspector", { export: "turns", turns: String(turns), text: text ? "1" : "0" }, TurnDiagnostics);
    },
    deskContextInspector(conversation?: string, limit = 12, activity = false) {
      return request("/v2/desk/context-inspector", { ...(conversation ? { conversation } : {}), limit: String(limit), ...(activity ? { activity: "1" } : {}) }, ContextInspectorResponse);
    },
    stopAssistantChat(input: AssistantChatStopRequest) {
      return request("/v2/assistant/chat/stop", {}, AssistantTurn, validate(AssistantChatStopRequest, input));
    },
    assistantChat(input: AssistantChatRequest) { return request("/v2/assistant/chat", {}, AssistantChatResult, validate(AssistantChatRequest, input), undefined, undefined, { "X-Lumio-Personal-Receipts": "1" }); },
    conversations() { return request("/v2/assistant/conversations", {}, AssistantConversation.array()); },
    recordPresentation(id: string, receipt: WorkbenchReceipt) {
      return request(`/v2/assistant/conversations/${validate(idOf("conv"), id)}/presentations`, {}, WorkbenchReceipt, validate(WorkbenchReceipt, receipt));
    },
    conversationEvaluation(id: string, withPresentations = false) { return request(`/v2/assistant/conversations/${validate(idOf("conv"), id)}/evaluation`, withPresentations ? { presentations: "1" } : {}, AssistantEvaluation); },
    conversation(id: string) { return request(`/v2/assistant/conversations/${validate(idOf("conv"), id)}`, {}, AssistantConversationDetail); },
    conversationMessages(id: string, query: AssistantMessagePageQuery = {}) {
      const { limit, before, include_latest_turn } = validate(AssistantMessagePageQuery, query);
      return request(`/v2/assistant/conversations/${validate(idOf("conv"), id)}/messages`, {
        ...(limit === undefined ? {} : { limit: String(limit) }), ...(before ? { before } : {}),
        ...(include_latest_turn ? { include_latest_turn: "1" } : {}),
      }, AssistantMessagePage);
    },
    async *assistantEvents(input: AssistantChatRequest, signal?: AbortSignal, progress = false): AsyncGenerator<AssistantEvent> {
      const payload = validate(AssistantChatRequest, input);
      let release: (() => Promise<void>) | undefined;
      let status: number | undefined;
      let phase: StreamFailure = "network";
      try {
        const response = await fetcher(`${base}/v2/assistant/chat`, { method: "POST", redirect: "error", signal,
          headers: { ...(options.language ? { "Accept-Language": options.language } : {}), ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
            ...(progress ? { "X-Lumio-Assistant-Progress": "1" } : {}), "X-Lumio-Personal-Receipts": "1", "Content-Type": "application/json", Accept: "application/x-ndjson" }, body: JSON.stringify(payload) });
        status = response.status;
        if (!response.ok) {
          // A proxy can return an empty or HTML 502 while the Hub restarts.
          if (status < 500) phase = "protocol";
          throw new ApiClientError(ApiError.parse(await response.json()).error, status);
        }
        phase = "truncated";
        if (!response.body) throw new Error("missing stream");
        const reader = response.body.getReader();
        release = async () => { await reader.cancel().catch(() => {}); reader.releaseLock(); };
        const decoder = new TextDecoder(); let pending = "", terminal = false;
        while (true) {
          phase = "network";
          const chunk = await reader.read(); pending += decoder.decode(chunk.value, { stream: !chunk.done });
          let end: number;
          while ((end = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, end); pending = pending.slice(end + 1);
            if (line.trim()) {
              phase = "protocol";
              if (terminal) throw new Error("event after final result");
              const event = AssistantEvent.parse(JSON.parse(line));
              terminal = event.type === "result" || event.type === "error";
              yield event;
            }
          }
          if (chunk.done) break;
        }
        phase = "truncated";
        if (pending.trim() || !terminal) throw new Error("truncated assistant stream");
      } catch (cause) {
        if (cause instanceof ApiClientError) throw cause;
        const error = transportError("未能确认助手回复", status);
        error.streamFailure = signal?.aborted ? "aborted" : phase;
        throw error;
      } finally { await release?.(); }
    },
    runtimeInvite(name: string) { return request("/v2/setup/runtime-invites", {}, RuntimeInvite, validate(RuntimeInviteRequest, { name })); },
    clientInvite(name: string) { return request("/v2/setup/client-invites", {}, ClientInvite, validate(ClientInviteRequest, { name })); },
    clientJoin(code: string) { return request("/v2/setup/client/join", {}, ClientJoin, validate(ClientJoinRequest, { code })); },
    removeRuntime(name: string) { return request(`/v2/execution/runtimes/${encodeURIComponent(validate(RuntimeName, name))}`, {}, { parse: () => undefined }, undefined, "DELETE"); },
    submitJob(input: SubmitJobInput) { return request("/v2/execution/jobs", {}, Job, validate(SubmitJob, input)); },
    jobs(status?: JobStatus, task?: string, routine?: string) {
      return request("/v2/execution/jobs", { ...(status === undefined ? {} : { status: validate(JobStatus, status) }), ...(task === undefined ? {} : { task }),
        ...(routine === undefined ? {} : { routine }) }, Job.array());
    },
    job(id: string) { return request(`/v2/execution/jobs/${encodeURIComponent(validate(JobSpec.shape.id, id))}`, {}, Job); },
    jobLive(id: string) { return request(`/v2/execution/jobs/${encodeURIComponent(validate(JobSpec.shape.id, id))}/live`, {}, JobLiveView); },
    jobEvents(id: string, args: { after?: number; limit?: number } = {}) {
      const { after, limit } = validate(JobActivityQuery, args);
      return request(`/v2/execution/jobs/${encodeURIComponent(validate(JobSpec.shape.id, id))}/events`,
        { after: String(after), limit: String(limit) }, JobActivityPage);
    },
    jobAction(id: string, input: JobAction) {
      return request(`/v2/execution/jobs/${encodeURIComponent(validate(JobSpec.shape.id, id))}/actions`, {}, JobActionReceipt, validate(JobAction, input));
    },
    jobActivityCapabilities() { return request("/v2/execution/activity/capabilities", {}, JobActivityCapabilities); },
    executionOverview(before?: string) {
      return request("/v2/execution/overview", validate(ExecutionOverviewQuery, before === undefined ? {} : { before }), ExecutionOverview);
    },
    jobAttention() { return request("/v2/execution/attention", {}, JobAttention); },
    cancelJob(id: string) { return request(`/v2/execution/jobs/${encodeURIComponent(validate(JobSpec.shape.id, id))}/cancel`, {}, Job, {}); },
    runtimes() { return request("/v2/execution/runtimes", {}, RuntimeInfo.array()); },

    actors() { return request("/v2/system/actors", {}, Actor.array()); },
    operation(input: OperationRequest) { return request("/v2/approval/privileged", {}, OperationResult, validate(OperationRequest, input)); },
    targets(args: { online?: boolean } = {}) { const value = validate(ExecutionTargetListArgs, args); return request("/v2/execution/targets", value.online === undefined ? {} : { online: String(value.online) }, ExecutionTarget.array()); },
    withdrawProposal(id: string) { return request(`/v2/approval/proposals/${encodeURIComponent(validate(idOf("prop"), id))}/withdraw`, {}, Proposal, {}); },
    proposals(status: ProposalStatus = "pending") { return request("/v2/approval/proposals", { status: validate(ProposalStatus, status) }, Proposal.array()); },
    approvalSummary(id: string, signal?: AbortSignal) {
      return request(`/v2/approval/proposals/${validate(idOf("prop"), id)}/summary`, {}, ApprovalSummaryResult, undefined, "GET", signal);
    },
    generateApprovalSummary(id: string, input: ApprovalSummaryRequest, signal?: AbortSignal) {
      return request(`/v2/approval/proposals/${validate(idOf("prop"), id)}/summary`, {}, ApprovalSummaryResult, validate(ApprovalSummaryRequest, input), "POST", signal);
    },
    acceptProposal(id: string) { return request(`/v2/approval/proposals/${encodeURIComponent(id)}/accept`, {}, Proposal, {}); },
    rejectProposal(id: string) { return request(`/v2/approval/proposals/${encodeURIComponent(id)}/reject`, {}, Proposal, {}); },
    search(query: string, options: SearchOptions = {}) {
      return request("/v2/knowledge/search", { q: query, ...queryParams(options),
        ...(options.type !== undefined ? { type: options.type } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      }, SearchResult);
    },
    show(reference: string, options: QueryOptions = {}) {
      return request(`/v2/knowledge/notes/${encodeURIComponent(reference)}`, queryParams(options), NoteDetail);
    },
    links(reference: string, options: QueryOptions = {}) {
      return request(`/v2/knowledge/notes/${encodeURIComponent(reference)}/links`, queryParams(options), LinksResult);
    },
    check(options: QueryOptions = {}) {
      return request("/v2/knowledge/check", queryParams(options), CheckResult);
    },
  };
}
