import { LensCommand, LensStatus, LensReceive, LensFrame } from "./lens.ts";
export * from "./lens.ts";
import { CaptureReceiptQuery, AttachmentRead, WritingRead, WritingSave, ImportLink, SharedReading, DeskFile, InputItem, InputProgress } from "./shared-input.ts";
export * from "./shared-input.ts";
import { RetentionInventory, VersionLinks, VersionPage, RevisionCommand, RevisionResult, MemoryCatalog, MemorySetting } from "./revisions.ts";
export * from "./revisions.ts";
import { ImageHostingSettings, ImageHostingUpdate, ImageUploadResult } from "./image-hosting.ts";
import { AIQuotaSnapshot, AIQuotaSettings, AIQuotaView, AIQuotaViews, AliyunBillingUpdate, ClaudeQuotaBindings, ClaudeQuotaSample, ClaudeBackgroundResult } from "./ai-usage.ts";
import {ForegroundBinding,ForegroundUpdate,AIConnection,AIConnectionInput,AIProfile,AIProfileInput,AIUsageBinding,AssistantDefaultBinding,AssistantDefaultBindingUpdate,AIConfiguration,AIConfigurationDelete,AIConfigurationDeleted,AIModel,AIRuntime,NativeAccountBinding,NativeConnectionAction,NativeConnectionView,NativeSession,NativeRuntimeView,NativeApproval,NativeAction,NativeCreate,NativeEventData,NativeEventRecord,NativeSteering,NativeRuntimeCommand,NativeRuntimeMessage,NativeMCPRequest,NativeMCPResult} from "./ai.ts";
import { KnowledgeDocument, KnowledgeEditHistory, KnowledgeUpdateRequest, KnowledgeUpdateResult, KnowledgeContext, KnowledgeRelatedRequest, KnowledgeRelatedResult, KnowledgeReferencesRequest, KnowledgeReferencesResult } from "./knowledge-editing.ts";
/**
 * @lumio/schema —— Lumio 的契约，唯一事实来源（ADR 0003）。
 *
 * 修改这里的任何导出都是契约变更：先写 ADR，人类批准后再改。
 * 其他语言使用 `bun run schema:export` 生成的 JSON Schema，不得手写对应类型。
 */
export * from "./common.ts";
export * from "./collection.ts";
import { Collection, CollectionBrowserPage, CollectionSubmit } from "./collection.ts";
export * from "./knowledge-graph.ts";
export * from "./entities.ts";
export * from "./job.ts";
import { ResearchControl, ResearchControlResult, ReadingFeed, ReadingUpdate, ReadingCommand, ReadingTarget, ReadingWorker, ReadingAPI, ReadingWork, ReadingStart, ReadingLookup, ReadingCancel, ReadingReceipt, ReadingList, ReadingAck, ReadingInvocation, ReadingReport } from "./reading.ts";
export * from "./reading.ts";
export * from "./project-operation.ts";
export * from "./project-delivery-setup.ts";
import { GitHubAccountCommand, GitHubAccountView, GitHubProjectSelection, InstanceGitHubCommand, InstanceGitHubView, ProjectDeliveryDeviceProbe, ProjectDeliveryDeviceReport, ProjectDeliverySetupCommand, ProjectDeliverySetupView, ProjectGitHubCredential } from "./project-delivery-setup.ts";
import { ProjectCheckArchive, ProjectHubDeliveryRequest, ProjectOperationStartResult, ProjectDeploymentApproval, ProjectOperationContext, ProjectOperationPolicy, ProjectOperationReceipt, ProjectOperationRequest, ProjectOperationRegistration, ProjectOperationPolicyUpdate, ProjectOperationStart, ProjectOperationSettings, ProjectDeploymentView } from "./project-operation.ts";
export * from "./job-activity.ts";
export * from "./execution-overview.ts";
import { ExecutionOverview, ExecutionOverviewQuery } from "./execution-overview.ts";
import { JobActivityEvent, JobActivityPage, JobActivitySync, JobActivityAck, JobLiveView, JobAction, JobActionReceipt, JobAttention, JobActivityCapabilities } from "./job-activity.ts";
export * from "./runtime-update.ts";
export * from "./query.ts";
export * from "./actor.ts";
export * from "./operation.ts";
export * from "./proposal.ts";
export * from "./personal.ts";
export * from "./api.ts";
export * from "./security-review.ts";
import { SecurityReviewRequest, SecurityReviewResult } from "./security-review.ts";
export * from "./privileged.ts";
export * from "./setup.ts";
export * from "./work.ts";
export * from "./execution.ts";
export * from "./assistant.ts";
export * from "./storage.ts";
export * from "./capabilities.ts";
export * from "./access.ts";
export * from "./plan.ts";
export * from "./notifications.ts";

import { Actor } from "./actor.ts";
import {
  AssistantConversationDeleteRequest, KnowledgeDeleteRequest, TrashItem, TrashListResult, TrashPurgeRequest, TrashPurgeResult,
  TrashRestoreRequest, TrashRestoreResult, TrashResult,
} from "./trash.ts";
import {
  ResearchOutput, ResearchStatus, ResearchResult, DiscussionQuery, DiscussionPage, MainInputCommand, MainInputPage, AssistantChatRequest, AssistantChatStopRequest, AssistantChatResult, AssistantConversation, AssistantConversationDetail, AssistantEvaluation, TurnDiagnostics, ContextTimeline, AssistantEvent,
  AssistantMemoryCommandRequest, AssistantMemoryCommandResult, AssistantMessagePage, AssistantMessagePageQuery,
  AssistantMemory, AssistantMessage, AssistantModelRequest, AssistantModelResponse, AssistantToolCall, AssistantTurn,
  AssistantConfigUpdate, AssistantConfigView,
} from "./assistant.ts";
import { AgentInfo, AgentRevokeRequest, AgentTokenIssued, AgentTokenRequest, JobAccess } from "./access.ts";
import { CapabilityChange, KnowledgeBodyCommand, KnowledgeAiNoteCommand } from "./capabilities.ts";
import { HandoffPlan, PlanRun, PlanTemplate } from "./plan.ts";
import { NotificationEvent, PushDevice, PushDeviceUpdate, PushPublicKey, PushSubscriptionInput, PushTestResult } from "./notifications.ts";
import { ExecutionRoutine, ExecutionRoutineCommandRequest, ExecutionRoutineInfo } from "./execution.ts";
import { ArtifactOwner, BackupManifest, HubRef, RunLogEvent, StoredArtifact } from "./storage.ts";
import {
  ResourceRef, TaskTurnChange, Turn, WorkAttention, WorkComment, WorkCommandRequest, WorkCommandResult, WorkExecution, WorkProject, WorkTask, WorkTaskDetail,
} from "./work.ts";
import { ApiError, OperationRequest, OperationResult } from "./api.ts";
import { AiNote, Asset, Experiment, Idea, Paper, Post, Source } from "./entities.ts";
import { AgentConcurrencyUpdate, AgentConcurrencyView, ExecutionTarget, Job, JobResult, JobSpec, SubmitJob, RuntimeAck, RuntimeConcurrencyRequest, RuntimeConcurrencySettings, RuntimeHeartbeat, RuntimeInfo, RuntimeRegistered, RuntimeRegistration, RuntimeSync } from "./job.ts";
import { ExecutionRuntimeUpdateCommandRequest, ReleaseManifest, RuntimeUpdateDirective, RuntimeUpdateReport } from "./runtime-update.ts";
import { Operation } from "./operation.ts";
import { PrivilegedApproval, PrivilegedReport, PrivilegedStatus } from "./privileged.ts";
import { CliConfig, ClientInvite, ClientInviteRequest, ClientJoin, ClientJoinRequest, IPhoneShortcutPairing, HubSigningKey, RuntimeInvite, RuntimeInviteRequest, RuntimeJoin, RuntimeJoinRequest } from "./setup.ts";
import { ApprovalSummaryRequest, ApprovalSummaryResult, Proposal } from "./proposal.ts";
import {
  PersonalAssistantReceipts, PersonalCommand, PersonalCommandProposal, PersonalCommandResult, PersonalEvent, PersonalJournalEntry, PersonalSettings,
  PersonalTodo, PersonalPromotionRequest, PersonalWorkLink, PersonalTodoStatusCommand, PersonalProposal, PersonalProposalDecision, PersonalChatRequest, PersonalChatResult, PersonalView, PersonalJournalCommand, GlassesSession, GlassesAgenda, GlassesGrant,
} from "./personal.ts";
import { CheckResult, LinksResult, NoteDetail, ResourceSummary, SearchResult } from "./query.ts";

/** 需要导出为 JSON Schema 的全部契约，键名即输出文件名。 */
import { KnowledgeTemplateRequest, KnowledgeTemplateResult, PaperResolveRequest, PaperResolveResult, KnowledgeCreateRequest, KnowledgeCreateResult } from "./knowledge-authoring.ts";

import { KnowledgeGraphArgs, KnowledgeGraph, KnowledgeGraphEdge } from "./knowledge-graph.ts";
import { Capture, CaptureCommand, CaptureCreate, CaptureCreateResult, CaptureList, CaptureProxySettings, CaptureProxyUpdate, KnowledgeAIBinding, KnowledgeAIBindingUpdate, OriginalFrontmatter } from "./inbox.ts";
import { CaptureGlanceToolArgs, CaptureGlanceToolResult, Glance, GlanceCreate, GlanceDeleteResult, GlanceContextRetention, GlanceAssistantReply, GlanceBrowserPage, GlancePageReadArgs } from "./glance.ts";
import { AssistantMain, AssistantMainEnsure, ContextInspectorResponse, DecisionGateBinding, DecisionGateBindingUpdate, DeskBrief, DeskBriefRefreshRequest, DeskState, DeskStateUpdate, TopicCommand, TopicAction, OpenTopic, Exploration, ExplorationCommand, ExplorationList, FocusSnapshot, InboxIntentRequest, InboxIntentResult, Notice, NoticeCommand, NoticeCommandResult, NoticeList, PaperAnnotation, PaperAnnotationCreate, PaperAnnotationList, WorkbenchAction, WorkbenchReceipt } from "./workbench.ts";
import { SpeechClientMessage, SpeechServerMessage, SpeechVocabulary, SpeechVocabularyUpdate, SpeechBinding, SpeechBindingUpdate } from "./speech.ts";

export const CONTRACTS = {
  "collection-submit": CollectionSubmit,
  "collection-browser-page": CollectionBrowserPage,
  collection: Collection,
  "ai-connection": AIConnection, "ai-connection-input": AIConnectionInput, "ai-profile": AIProfile, "ai-profile-input": AIProfileInput, "ai-usage-binding": AIUsageBinding, "ai-configuration": AIConfiguration, "ai-configuration-delete": AIConfigurationDelete, "ai-configuration-deleted": AIConfigurationDeleted, "ai-model": AIModel, "ai-runtime": AIRuntime,
  "ai-quota-snapshot": AIQuotaSnapshot, "ai-quota-settings": AIQuotaSettings, "ai-quota-view": AIQuotaView, "ai-quota-views": AIQuotaViews,
  "aliyun-billing-update": AliyunBillingUpdate,
  "claude-quota-bindings": ClaudeQuotaBindings, "claude-quota-sample": ClaudeQuotaSample, "claude-background-result": ClaudeBackgroundResult,
  "native-account-binding": NativeAccountBinding, "native-connection-action": NativeConnectionAction, "native-connection-view": NativeConnectionView,
  "native-session": NativeSession, "native-runtime-view": NativeRuntimeView, "native-approval": NativeApproval, "native-action": NativeAction, "native-create": NativeCreate, "native-event": NativeEventData, "native-event-record": NativeEventRecord, "native-steering":NativeSteering, "native-runtime-command": NativeRuntimeCommand, "native-runtime-message": NativeRuntimeMessage, "native-mcp-request": NativeMCPRequest, "native-mcp-result": NativeMCPResult,
  "knowledge-graph-args": KnowledgeGraphArgs,
  "knowledge-graph": KnowledgeGraph,
  "knowledge-graph-edge": KnowledgeGraphEdge,
  "knowledge-document": KnowledgeDocument,
  "knowledge-edit-history": KnowledgeEditHistory,
  "capture-receipt-query": CaptureReceiptQuery, "attachment-read": AttachmentRead, "writing-read": WritingRead, "writing-save": WritingSave, "import-link": ImportLink, "shared-reading": SharedReading, "input-item": InputItem, "desk-file": DeskFile, "input-progress": InputProgress,
  "retention-inventory":RetentionInventory, "knowledge-version-links": VersionLinks, "knowledge-versions": VersionPage, "knowledge-revision-command": RevisionCommand, "knowledge-revision-result": RevisionResult,
  "memory-catalog": MemoryCatalog, "memory-setting": MemorySetting,
  "knowledge-update-request": KnowledgeUpdateRequest,
  "knowledge-update-result": KnowledgeUpdateResult,
  "knowledge-context": KnowledgeContext,
  "knowledge-related-request": KnowledgeRelatedRequest,
  "knowledge-related-result": KnowledgeRelatedResult,
  "knowledge-references-request": KnowledgeReferencesRequest,
  "knowledge-references-result": KnowledgeReferencesResult,

  "knowledge-template-request": KnowledgeTemplateRequest,
  "knowledge-template-result": KnowledgeTemplateResult,
  "paper-resolve-request": PaperResolveRequest,
  "paper-resolve-result": PaperResolveResult,
  "knowledge-create-request": KnowledgeCreateRequest,
  "knowledge-create-result": KnowledgeCreateResult,
  paper: Paper,
  idea: Idea,
  experiment: Experiment,
  source: Source,
  post: Post,
  asset: Asset,
  "ai-note": AiNote,
  "note-body-command": KnowledgeBodyCommand,
  "ai-note-command": KnowledgeAiNoteCommand,
  "resource-summary": ResourceSummary,
  "reading-feed": ReadingFeed, "reading-update": ReadingUpdate, "reading-command": ReadingCommand,
  "research-control":ResearchControl, "research-control-result":ResearchControlResult, "reading-target": ReadingTarget, "reading-worker": ReadingWorker, "reading-api": ReadingAPI, "reading-work": ReadingWork,
  "reading-start": ReadingStart, "reading-lookup": ReadingLookup, "reading-cancel": ReadingCancel,
  "reading-receipt": ReadingReceipt, "reading-list": ReadingList, "reading-report": ReadingReport,
  "reading-invocation": ReadingInvocation, "reading-ack": ReadingAck,
  job: Job,
  "job-spec": JobSpec,
  "project-operation-policy": ProjectOperationPolicy,
  "project-operation-request": ProjectOperationRequest,
  "project-operation-context": ProjectOperationContext,
  "project-deployment-approval": ProjectDeploymentApproval,
  "project-operation-receipt": ProjectOperationReceipt,
  "project-operation-registration": ProjectOperationRegistration,
  "project-operation-policy-update": ProjectOperationPolicyUpdate,
  "project-hub-delivery": ProjectHubDeliveryRequest,
  "project-check-archive": ProjectCheckArchive,
  "project-operation-start": ProjectOperationStart,
  "project-operation-start-result": ProjectOperationStartResult,
  "project-delivery-setup-command": ProjectDeliverySetupCommand,
  "github-account-command": GitHubAccountCommand,
  "github-account-view": GitHubAccountView,
  "github-project-selection": GitHubProjectSelection,
  "instance-github-command": InstanceGitHubCommand,
  "instance-github-view": InstanceGitHubView,
  "project-delivery-setup-view": ProjectDeliverySetupView,
  "project-delivery-device-probe": ProjectDeliveryDeviceProbe,
  "project-delivery-device-report": ProjectDeliveryDeviceReport,
  "project-github-credential": ProjectGitHubCredential,
  "project-operation-settings": ProjectOperationSettings,
  "project-deployment-view": ProjectDeploymentView,
  "submit-job": SubmitJob,
  "job-result": JobResult,
  "job-activity-event": JobActivityEvent,
  "job-activity-page": JobActivityPage,
  "job-activity-sync": JobActivitySync,
  "job-activity-ack": JobActivityAck,
  "job-live-view": JobLiveView,
  "job-action": JobAction,
  "job-action-receipt": JobActionReceipt,
  "job-attention": JobAttention,
  "execution-overview": ExecutionOverview,
  "execution-overview-query": ExecutionOverviewQuery,
  "job-activity-capabilities": JobActivityCapabilities,
  "runtime-registration": RuntimeRegistration,
  "runtime-registered": RuntimeRegistered,
  "runtime-info": RuntimeInfo,
  "runtime-concurrency-request": RuntimeConcurrencyRequest,
  "runtime-concurrency-settings": RuntimeConcurrencySettings,
  "agent-concurrency-update": AgentConcurrencyUpdate,
  "agent-concurrency-view": AgentConcurrencyView,
  "execution-target": ExecutionTarget,
  "runtime-heartbeat": RuntimeHeartbeat,
  "runtime-sync": RuntimeSync,
  "runtime-ack": RuntimeAck,
  "runtime-update-report": RuntimeUpdateReport,
  "runtime-update-directive": RuntimeUpdateDirective,
  "runtime-update-command-request": ExecutionRuntimeUpdateCommandRequest,
  "release-manifest": ReleaseManifest,
  "privileged-approval": PrivilegedApproval,
  "privileged-status": PrivilegedStatus,
  "privileged-report": PrivilegedReport,
  "cli-config": CliConfig,
  "runtime-invite-request": RuntimeInviteRequest,
  "runtime-invite": RuntimeInvite,
  "runtime-join-request": RuntimeJoinRequest,
  "runtime-join": RuntimeJoin,
  "hub-signing-key": HubSigningKey,
  "client-invite-request": ClientInviteRequest,
  "client-invite": ClientInvite,
  "client-join-request": ClientJoinRequest,
  "client-join": ClientJoin,
  "iphone-shortcut-pairing": IPhoneShortcutPairing,
  "search-result": SearchResult,
  "links-result": LinksResult,
  "note-detail": NoteDetail,
  "check-result": CheckResult,
  actor: Actor,
  operation: Operation,
  "operation-request": OperationRequest,
  "operation-result": OperationResult,
  proposal: Proposal,
  "approval-summary-request": ApprovalSummaryRequest,
  "approval-summary-result": ApprovalSummaryResult,
  "api-error": ApiError,
  "lens-command": LensCommand, "lens-status": LensStatus, "lens-receive": LensReceive, "lens-frame": LensFrame,
  "security-review-request": SecurityReviewRequest,
  "security-review-result": SecurityReviewResult,
  // v2 业务对象（ADR 0025，R0-1）
  "resource-ref": ResourceRef,
  "personal-event": PersonalEvent,
  "personal-todo": PersonalTodo,
  "personal-promotion-request": PersonalPromotionRequest,
  "personal-work-link": PersonalWorkLink,
  "personal-journal-entry": PersonalJournalEntry,
  "personal-command": PersonalCommand,
  "personal-command-proposal": PersonalCommandProposal,
  "personal-command-result": PersonalCommandResult,
  "personal-assistant-receipts": PersonalAssistantReceipts,
  "personal-settings": PersonalSettings,
  "personal-todo-status-command": PersonalTodoStatusCommand,
  "personal-proposal": PersonalProposal,
  "personal-proposal-decision": PersonalProposalDecision,
  "personal-chat-request": PersonalChatRequest,
  "personal-chat-result": PersonalChatResult,
  "personal-view": PersonalView,
  "glasses-grant": GlassesGrant,
  "glasses-session": GlassesSession,
  "glasses-agenda": GlassesAgenda,
  "personal-journal-command": PersonalJournalCommand,
  "work-project": WorkProject,
  "work-task": WorkTask,
  "work-comment": WorkComment,
  "work-execution": WorkExecution,
  "work-task-detail": WorkTaskDetail,
  "work-command-request": WorkCommandRequest,
  "work-command-result": WorkCommandResult,
  "execution-routine": ExecutionRoutine,
  "execution-routine-info": ExecutionRoutineInfo,
  "execution-routine-command-request": ExecutionRoutineCommandRequest,
  "assistant-conversation": AssistantConversation,
  "assistant-message": AssistantMessage,
  "assistant-turn": AssistantTurn,
  "assistant-tool-call": AssistantToolCall,
  "assistant-memory": AssistantMemory,
  "research-output": ResearchOutput, "research-status": ResearchStatus, "research-result": ResearchResult,
  "discussion-query": DiscussionQuery,
  "discussion-page": DiscussionPage,
  "main-input-command": MainInputCommand,
  "main-input-page": MainInputPage,
  "assistant-chat-request": AssistantChatRequest,
  "assistant-chat-stop-request": AssistantChatStopRequest,
  "assistant-conversation-detail": AssistantConversationDetail,
  "assistant-evaluation": AssistantEvaluation,
  "turn-diagnostics": TurnDiagnostics,
  "context-timeline": ContextTimeline,
  "assistant-message-page-query": AssistantMessagePageQuery,
  "assistant-message-page": AssistantMessagePage,
  "assistant-chat-result": AssistantChatResult,
  "assistant-model-request": AssistantModelRequest,
  "assistant-model-response": AssistantModelResponse,
  "assistant-event": AssistantEvent,
  "assistant-memory-command-request": AssistantMemoryCommandRequest,
  "assistant-memory-command-result": AssistantMemoryCommandResult,
  "run-log-event": RunLogEvent,
  "stored-artifact": StoredArtifact,
  "backup-manifest": BackupManifest,
  "artifact-owner": ArtifactOwner,
  "hub-ref": HubRef,
  // 能力目录与 agent 访问（ADR 0029，R3-1）；各能力的参数与结果 schema 由 CAPABILITIES 导出
  "capability-change": CapabilityChange,
  "work-attention": WorkAttention,
  "assistant-config-view": AssistantConfigView,
  "assistant-config-update": AssistantConfigUpdate,
  "job-access": JobAccess,
  "agent-token-request": AgentTokenRequest,
  "agent-token-issued": AgentTokenIssued,
  "agent-info": AgentInfo,
  "agent-revoke-request": AgentRevokeRequest,
  // 任务模型 v3、交接计划与通知（ADR 0031、0032，R4-1、R4-1b）
  turn: Turn,
  "task-turn-change": TaskTurnChange,
  "handoff-plan": HandoffPlan,
  "plan-run": PlanRun,
  "plan-template": PlanTemplate,
  "notification-event": NotificationEvent,
  "push-subscription-input": PushSubscriptionInput,
  "push-device": PushDevice,
  "push-device-update": PushDeviceUpdate,
  "push-public-key": PushPublicKey,
  "push-test-result": PushTestResult,
  // 删除与回收站（ADR 0038）
  "trash-item": TrashItem,
  "trash-list-result": TrashListResult,
  "knowledge-delete-request": KnowledgeDeleteRequest,
  "assistant-conversation-delete-request": AssistantConversationDeleteRequest,
  "trash-result": TrashResult,
  "trash-restore-request": TrashRestoreRequest,
  "trash-restore-result": TrashRestoreResult,
  "trash-purge-request": TrashPurgeRequest,
  "trash-purge-result": TrashPurgeResult,
  // 语音输入（ADR 0055，S1-2）
  "speech-client-message": SpeechClientMessage,
  "speech-server-message": SpeechServerMessage,
  "speech-vocabulary": SpeechVocabulary,
  "speech-vocabulary-update": SpeechVocabularyUpdate,
  "speech-binding": SpeechBinding,
  "speech-binding-update": SpeechBindingUpdate,
  // Inbox 与外部资料入库（ADR 0057，I1-1）
  "capture-create": CaptureCreate,
  "capture-create-result": CaptureCreateResult,
  capture: Capture,
  "capture-list": CaptureList,
  "capture-command": CaptureCommand,
  "image-hosting-settings": ImageHostingSettings,
  "image-hosting-update": ImageHostingUpdate,
  "image-upload-result": ImageUploadResult,
  "capture-proxy-settings": CaptureProxySettings,
  "capture-proxy-update": CaptureProxyUpdate,
  "original-frontmatter": OriginalFrontmatter,
  "knowledge-ai-binding": KnowledgeAIBinding,
  "knowledge-ai-binding-update": KnowledgeAIBindingUpdate,
  // 单入口助手与共用工作台（ADR 0059、0060、0061，A1-1）
  "assistant-main-ensure": AssistantMainEnsure,
  "assistant-main": AssistantMain,
  "focus-snapshot": FocusSnapshot,
  "workbench-action": WorkbenchAction,
  "workbench-receipt": WorkbenchReceipt,
  "desk-state": DeskState,
  "desk-state-update": DeskStateUpdate,
  "topic-action": TopicAction,
  "topic-command": TopicCommand,
  "open-topic": OpenTopic,
  "paper-annotation": PaperAnnotation,
  "paper-annotation-create": PaperAnnotationCreate,
  "paper-annotation-list": PaperAnnotationList,
  "inbox-intent-request": InboxIntentRequest,
  "inbox-intent-result": InboxIntentResult,
  "desk-brief": DeskBrief,
  "desk-brief-refresh": DeskBriefRefreshRequest,
  "context-inspector": ContextInspectorResponse,
  notice: Notice,
  "notice-list": NoticeList,
  "notice-command": NoticeCommand,
  "notice-command-result": NoticeCommandResult,
  exploration: Exploration,
  "exploration-list": ExplorationList,
  "exploration-command": ExplorationCommand,
  "decision-gate-binding": DecisionGateBinding,
  "decision-gate-binding-update": DecisionGateBindingUpdate,
  "assistant-markdown-command": MarkdownCommand, "assistant-markdown-result": MarkdownResult,
  "workspace-list": WorkspaceCommands.list, "workspace-save": WorkspaceCommands.save,
  "workspace-read": WorkspaceCommands.read, "workspace-history": WorkspaceCommands.history,
  "workspace-run": WorkspaceCommands.run, "workspace-disable": WorkspaceCommands.disable,
  "workspace-restore": WorkspaceCommands.restore, "workspace-clear": WorkspaceCommands.clear,
  "pi-delegate": PiDelegate, "pi-handoff": PiHandoff, "pi-search-surface": PiSearchSurface,
  "pi-read": PiInputs.read, "pi-search": PiInputs.search, "pi-write": PiInputs.write,
  "pi-edit": PiInputs.edit, "pi-exec": PiInputs.exec, "pi-help": PiHelp,
  "foreground-binding": ForegroundBinding, "foreground-update": ForegroundUpdate,
  "assistant-default-binding": AssistantDefaultBinding,
  "assistant-default-binding-update": AssistantDefaultBindingUpdate,
  // 全局捕获键（ADR 0066，C1-1）
  "glance-create": GlanceCreate,
  "glance-browser-page": GlanceBrowserPage,
  "glance-page-read-args": GlancePageReadArgs,
  glance: Glance,
  "glance-context-retention": GlanceContextRetention,
  "glance-assistant-reply": GlanceAssistantReply,
  "glance-delete-result": GlanceDeleteResult,
  "capture-glance-tool-args": CaptureGlanceToolArgs,
  "capture-glance-tool-result": CaptureGlanceToolResult,
} as const;

export * from "./knowledge-authoring.ts";

export * from "./knowledge-editing.ts";

export * from "./trash.ts";

export * from "./ai.ts";
export * from "./ai-usage.ts";
export * from "./speech.ts";
export * from "./inbox.ts";
export * from "./workbench.ts";
export * from "./glance.ts";

export * from "./image-hosting.ts";

export * from "./commands.ts";
export * from "./workspace.ts";
import { WorkspaceCommands } from "./workspace.ts";
import { PiHelp, PiInputs, PiDelegate, PiHandoff, PiSearchSurface } from "./pi.ts";
export * from "./pi.ts";

export * from "./device-files.ts";
export * from "./typst.ts";
export * from "./assistant-markdown.ts";
import { MarkdownCommand, MarkdownResult } from "./assistant-markdown.ts";
