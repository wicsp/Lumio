import { z } from "zod";
import { KnowledgePassage, Id, idOf, RequestId, Revision, Timestamp, ToolCallStatus } from "./common.ts";
import { ResourceRef } from "./work.ts";

/**
 * 单入口助手与共用工作台（ADR 0059、0060、0061 第 1、3、4 节，A1-1）。
 *
 * - 主对话：每个 human 一个，Web 默认进入。锚点（消息 ↔ ResourceRef）是 Assistant 的内部关联表，**不进契约**（ADR 0059 第 1 节）。
 * - 焦点快照随聊天请求发送（`AssistantChatRequest.focus`），只接受主对话；Hub 复验上限（ADR 0060 第 1 节）。
 * - 展示动作只给内置助手在 human 拥有的主对话里使用，不进入外部 agent 的能力目录；
 *   Hub 发出前校验分区、助手对每个 ResourceRef 的可见性，搜索结果须来自本轮已返回给助手的工具结果（ADR 0060 第 2 节）。
 * - 提醒（`ntc_`）与提前探索（`xpl_`）是 Hub 的跨模块协调数据；只有拥有者 human 可读写。
 * - 判断闸门直接绑定 TypeSafe Jev 连接（ADR 0046 规定它不能用于 Profile）。
 *
 * HTTP（全部只授予 human）：
 * - `POST /v2/assistant/main`：AssistantMainEnsure → AssistantMain（幂等；没有时创建）
 * - `POST /v2/assistant/chat`：在 `AssistantChatRequest` 上带 `focus`；非主对话带 `focus` 返回 INVALID
 * - `GET  /v2/notices?unread=&level=&limit=`：NoticeList（新的在前）
 * - `POST /v2/notices/commands`：NoticeCommand → NoticeCommandResult
 * - `GET  /v2/explorations?active=&limit=`：ExplorationList；`GET /v2/explorations/<id>`：Exploration
 * - `POST /v2/explorations/commands`：ExplorationCommand → Exploration
 * - `GET/PUT /v2/ai/decision-binding`：DecisionGateBinding | null / DecisionGateBindingUpdate
 */

// ───────────────────────── 主对话 ─────────────────────────

export const AssistantMainEnsure = z.strictObject({ request_id: RequestId });
export const AssistantMain = z.strictObject({
  conversation: idOf("conv"),
  created: z.boolean().describe("这次请求是否新建了主对话"),
});

// ───────────────────────── 焦点快照（ADR 0060 第 1 节） ─────────────────────────

/** 上限。浏览器按字素边界截断，Hub 复验，超限拒绝。 */
export const FOCUS_LIMITS = {
  /** 整个焦点快照序列化为 JSON 后的 UTF-8 字节数。 */
  max_bytes: 8 * 1024,
  /** 选中文字的字素簇数。 */
  max_selection_graphemes: 512,
  /** 选中的对象个数。 */
  max_selected: 20,
} as const;

/** Web 工作台的分区。设置与回收站不在其中：助手不能把人带到那里。 */
export const WORKBENCH_SECTIONS = ["overview", "knowledge", "work", "execution", "assistant", "approvals", "inbox"] as const;
export const WorkbenchSection = z.enum(WORKBENCH_SECTIONS);

const graphemes = (text: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length;
const utf8Bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * 人此刻在看什么。选中文字是上下文数据，**不能作为人批准任何事的证据**（ADR 0060 第 1 节、0061 第 2 节）。
 * 焦点一旦发给模型，就按实际发送的内容计入请求快照。
 */
// A temporary surface, deliberately outside Id / ResourceRef.
export const TopicId = z.string().regex(/^desk_[0-9A-HJKMNP-TV-Z]{26}$/);
export const FocusSnapshot = z
  .strictObject({
    scene: z.strictObject({
      desk: z.union([z.literal("free"), idOf("prj"), TopicId]),
      revision: z.number().int().nonnegative().safe(),
      captured_at: Timestamp,
      timezone: z.string().min(1).max(80).refine(zone => {
        try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
      }),
      viewport: z.string().min(1).max(512).optional(),
      right: ResourceRef.optional(),
      right_viewport: z.string().min(1).max(512).optional(),
      displayed: z.array(idOf("ann")).max(8),
      draft: z.boolean().optional(),
    }).optional().describe("Message-time desk observation, untrusted, ADR 0108"),
    section: WorkbenchSection.optional().describe("当前分区；在设置、回收站等其他页面时缺省"),
    primary: ResourceRef.optional().describe("页面上的主对象，例如正在看的任务"),
    selected: z.array(ResourceRef).max(FOCUS_LIMITS.max_selected).default([]).describe("页面上选中的对象"),
    selection_text: z.string().min(1).optional().describe("选中的文字"),
  })
  .superRefine((focus, ctx) => {
    if ((focus.scene?.right_viewport && !focus.scene.right) ||
        (!focus.primary && (focus.scene?.viewport || focus.scene?.displayed.length))) {
      ctx.addIssue({ code: "custom", message: "Missing source for desk evidence" });
    }
    if (focus.selection_text !== undefined && graphemes(focus.selection_text) > FOCUS_LIMITS.max_selection_graphemes)
      ctx.addIssue({ code: "custom", path: ["selection_text"], message: `选中文字最多 ${FOCUS_LIMITS.max_selection_graphemes} 个字素` });
    if (utf8Bytes(focus) > FOCUS_LIMITS.max_bytes)
      ctx.addIssue({ code: "custom", message: `焦点快照最多 ${FOCUS_LIMITS.max_bytes} 字节` });
  });

// ───────────────────────── 展示动作（ADR 0060 第 2 节） ─────────────────────────

/** 内置助手的展示工具名。不登记进 `CAPABILITIES`。 */
export const WORKBENCH_TOOLS = ["ui.navigate", "ui.highlight", "ui.show", "ui.clear", "ui.desk_place", "ui.desk_annotate"] as const;
export const WorkbenchToolName = z.enum(WORKBENCH_TOOLS);

export const WorkbenchPresentation = z.enum(["presented", "deferred", "stale"]);
export type WorkbenchPresentation = z.infer<typeof WorkbenchPresentation>;
export const WorkbenchReceipt = z.strictObject({
  tool: idOf("tool"), turn: idOf("turn"), client: RequestId, outcome: WorkbenchPresentation,
});
export type WorkbenchReceipt = z.infer<typeof WorkbenchReceipt>;

export const WORKBENCH_LIMITS = {
  max_refs: 20,
  max_search_results: 10,
  max_note_chars: 200,
} as const;

const Note = z.string().min(1).max(WORKBENCH_LIMITS.max_note_chars);

/** 搜索结果卡片：只能来自本轮已返回给助手的工具结果。 */
export const WorkbenchSearchResult = z.strictObject({
  title: z.string().min(1).max(200),
  url: z.url({ protocol: /^https?$/ }).max(2048),
  snippet: z.string().min(1).max(500).optional(),
});

/** Source line numbers are one-based and belong to the exact note revision. */
export const WorkbenchPassage = KnowledgePassage;
export const WorkbenchPanel = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("passages"), title: Note.optional(), sources: z.array(WorkbenchPassage).min(1).max(4) }),
  z.strictObject({ kind: z.literal("refs"), title: Note.optional(), refs: z.array(ResourceRef).min(1).max(WORKBENCH_LIMITS.max_refs) }),
  z.strictObject({ kind: z.literal("search"), title: Note.optional(), results: z.array(WorkbenchSearchResult).min(1).max(WORKBENCH_LIMITS.max_search_results) }),
  z.strictObject({ kind: z.literal("dependency_graph"), project: ResourceRef.refine((ref) => ref.id.startsWith("prj_"), "必须是项目") }),
]);

/**
 * 一个展示动作；也是对应工具的参数（去掉 `action`）。
 * 动作只带分区与 ID，内容由浏览器以人的凭据读取；Hub 校验在先，浏览器不再判断权限。
 */
export const TextQuoteAnchor = z.strictObject({
  exact: z.string().min(1).max(1000).describe("锚定的原文片段，支持词、句、单段或跨多段"),
  prefix: z.string().max(120).optional(),
  suffix: z.string().max(120).optional(),
  heading: z.string().max(200).optional(),
  page: z.number().int().positive().optional(),
});
export type TextQuoteAnchor = z.infer<typeof TextQuoteAnchor>;

export const PaperAnnotationAuthor = z.enum(["human", "ai"]);
export type PaperAnnotationAuthor = z.infer<typeof PaperAnnotationAuthor>;

export const PaperAnnotationKind = z.enum(["note", "citation", "conflict", "method", "idea"]);
export type PaperAnnotationKind = z.infer<typeof PaperAnnotationKind>;

export const PaperAnnotation = z.strictObject({
  id: idOf("ann"),
  owner: idOf("act"),
  doc_id: z.string().min(1).max(200),
  author: PaperAnnotationAuthor,
  kind: PaperAnnotationKind,
  anchor: TextQuoteAnchor,
  title: z.string().min(1).max(120).optional(),
  body: z.string().min(1).max(2000),
  target_ref: ResourceRef.optional(),
  created: Timestamp,
  updated: Timestamp,
});
export type PaperAnnotation = z.infer<typeof PaperAnnotation>;

export const PaperAnnotationCreate = z.strictObject({
  doc_id: z.string().min(1).max(200),
  author: PaperAnnotationAuthor.default("human"),
  kind: PaperAnnotationKind.default("note"),
  anchor: TextQuoteAnchor,
  title: z.string().min(1).max(120).optional(),
  body: z.string().min(1).max(2000),
  target_ref: ResourceRef.optional(),
});
export type PaperAnnotationCreate = z.infer<typeof PaperAnnotationCreate>;

export const PaperAnnotationList = z.strictObject({
  annotations: z.array(PaperAnnotation),
});
export type PaperAnnotationList = z.infer<typeof PaperAnnotationList>;

export const InboxIntentKind = z.enum(["task", "note", "reference", "idea"]);
export type InboxIntentKind = z.infer<typeof InboxIntentKind>;

export const InboxIntentRequest = z.strictObject({
  text: z.string().min(1).max(4000),
  url: z.string().max(2048).optional(),
  capture_id: idOf("cap").optional(),
  current_desk: z.string().min(1).max(120).optional(),
});
export type InboxIntentRequest = z.infer<typeof InboxIntentRequest>;

export const InboxIntentResult = z.strictObject({
  intent: InboxIntentKind,
  confidence: z.number().min(0).max(1),
  suggested_title: z.string().min(1).max(200),
  suggested_desk: z.string().min(1).max(120).optional(),
  suggested_desk_name: z.string().min(1).max(200).optional(),
  reason: z.string().min(1).max(400),
  evaluator: z.enum(["heuristic", "model"]),
});
export type InboxIntentResult = z.infer<typeof InboxIntentResult>;

export const WorkbenchAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("navigate"), section: WorkbenchSection, target: ResourceRef.optional() }),
  z.strictObject({ action: z.literal("highlight"), refs: z.array(ResourceRef).min(1).max(WORKBENCH_LIMITS.max_refs), note: Note.optional() }),
  z.strictObject({ action: z.literal("show"), panel: WorkbenchPanel }),
  z.strictObject({ action: z.literal("clear") }),
  z.strictObject({
    action: z.literal("desk_place"),
    desk: z.string().min(1).max(120).optional().describe("目标书桌 ID（临时主题、旧项目或 free）；缺省为当前书桌"),
    slot: z.enum(["primary", "reference"]).default("reference").describe("primary 摆为主纸，reference 拉到右侧临时参考"),
    target: ResourceRef,
    note: Note.optional(),
  }),
  z.strictObject({
    action: z.literal("desk_annotate"),
    doc: ResourceRef.describe("要添加边注的目标文档"),
    kind: PaperAnnotationKind.default("idea"),
    anchor: TextQuoteAnchor,
    title: z.string().min(1).max(120).optional(),
    body: z.string().min(1).max(2000),
    target_ref: ResourceRef.optional().describe("可选：点击边注后拉到右侧的关联资料"),
  }),
]);

// ───────────────────────── 纸面书桌状态（ADR 0103） ─────────────────────────

export const DESK_MAX_PRIMARY_PAPERS = 4;
export const DeskPaperKind = z.enum(["home", "note", "task"]);
export type DeskPaperKind = z.infer<typeof DeskPaperKind>;

export const DeskPaperRef = z.strictObject({
  kind: DeskPaperKind,
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(200).optional(),
});
export type DeskPaperRef = z.infer<typeof DeskPaperRef>;

const TopicHome = z.union([idOf("idea"), idOf("pap"), idOf("src"), idOf("exp"), idOf("post")]);
const TopicScope = z.string().trim().max(1200);
export const OpenTopic = z.strictObject({
  title: z.string().trim().min(1).max(180), home: TopicHome.optional(), scope: TopicScope.optional(),
});
export const DeskTopic = OpenTopic.extend({
  id: TopicId, home: TopicHome, scope: TopicScope, archived: z.literal(true).optional(),
  watching: z.array(idOf("task")).max(100), excluded: z.array(idOf("task")).max(100),
});
export type DeskTopic = z.infer<typeof DeskTopic>;
export const TopicAction = z.discriminatedUnion("op", [
  OpenTopic.extend({ op: z.literal("open") }),
  z.strictObject({ op: z.literal("scope"), id: TopicId, scope: TopicScope }),
  z.strictObject({ op: z.literal("home"), id: TopicId, home: TopicHome }),
  z.strictObject({ op: z.literal("close"), id: TopicId }),
  z.strictObject({ op: z.literal("attention"), id: TopicId, task: idOf("task"), mode:z.enum(["watch","exclude","auto"]) }),
]);
export type TopicAction = z.infer<typeof TopicAction>;
export const TopicCommand = z.strictObject({
  request_id: RequestId, expected_revision: z.number().int().nonnegative().safe(), action: z.discriminatedUnion("op", [
    ...TopicAction.options,
    // Manual, owner-only action. Keep it out of the assistant tool schema.
    z.strictObject({ op: z.literal("archive"), id: TopicId, archived: z.boolean() }),
  ]),
});
export type TopicCommand = z.infer<typeof TopicCommand>;
export const DeskStateUpdate = z.strictObject({
  active_desk: z.string().min(1).max(120).optional(),
  desks: z.record(z.string().min(1).max(120), z.array(DeskPaperRef).max(DESK_MAX_PRIMARY_PAPERS)),
  expected_revision: z.number().int().nonnegative().optional(),
});
export type DeskStateUpdate = z.infer<typeof DeskStateUpdate>;

export const DeskState = z.strictObject({
  topics: z.array(DeskTopic).optional(),
  active_desk: z.string().min(1).max(120).optional(),
  desks: z.record(z.string().min(1).max(120), z.array(DeskPaperRef).max(DESK_MAX_PRIMARY_PAPERS)),
  revision: z.number().int().nonnegative().default(0),
  updated: Timestamp.optional(),
});
export type DeskState = z.infer<typeof DeskState>;

// ───────────────────────── L2 桌面工作记忆与上下文透视（ADR 0105） ─────────────────────────

export const TopicSignal = z.strictObject({
  task: idOf("task"), reason: z.enum(["watch","reference","material","dependency","model","discussion"]),
  via: Id.optional(), explanation: z.string().max(250).optional(),
  runs: z.array(z.strictObject({id:idOf("job"), status:z.string().max(64)})).max(6),
});
export type TopicSignal = z.infer<typeof TopicSignal>;
export const DeskBrief = z.strictObject({
  signals: z.array(TopicSignal).max(200).optional(),
  partial: z.boolean().optional(),
  desk_id: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  recent_changes: z.string().max(600),
  suggested_next: z.string().max(400),
  evaluator: z.enum(["model", "heuristic"]),
  updated: Timestamp,
});
export type DeskBrief = z.infer<typeof DeskBrief>;

export const DeskBriefRefreshRequest = z.strictObject({
  desk: z.string().min(1).max(120),
});
export type DeskBriefRefreshRequest = z.infer<typeof DeskBriefRefreshRequest>;

export const ContextCacheZone = z.enum(["stable_prefix", "append_history", "dynamic_tail"]);
export type ContextCacheZone = z.infer<typeof ContextCacheZone>;

export const ContextBlockSource = z.enum([
  "tools",
  "system",
  "memory",
  "l0_desk",
  "l2_brief",
  "focus",
  "history",
  "tool_result",
  "user",
]);
export type ContextBlockSource = z.infer<typeof ContextBlockSource>;

export const ContextInspectorBlock = z.strictObject({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  source: ContextBlockSource,
  cache_zone: ContextCacheZone,
  tokens: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  content: z.string(),
});
export type ContextInspectorBlock = z.infer<typeof ContextInspectorBlock>;

export const ContextInspectorEntry = z.strictObject({
  turn: z.string().min(1).max(64),
  step: z.number().int().nonnegative(),
  created: Timestamp,
  model: z.string().optional(),
  user_preview: z.string().max(200),
  total_tokens: z.number().int().nonnegative(),
  tools_tokens: z.number().int().nonnegative(),
  stable_prefix_tokens: z.number().int().nonnegative(),
  matched_prefix_tokens: z.number().int().nonnegative(),
  estimated_cache_hit_rate: z.number().min(0).max(1),
  prefix_hash: z.string().min(1).max(32),
  prefix_matched: z.boolean(),
  blocks: z.array(ContextInspectorBlock),
  // Requested by new clients only. Once per turn, on its newest snapshot.
  activity: z.array(z.strictObject({
    name: z.string().max(96), status: ToolCallStatus, fields: z.array(z.string().max(64)),
    validation: z.strictObject({
      kind: z.enum(["missing","type","unknown","constraint"]), path: z.string().max(256), attempt: z.number().int().min(1).max(3),
    }).optional(),
    evidence: z.enum(["searched", "retrieved", "read"]).optional(),
    source_id: Id.optional(),
    presentations: z.array(WorkbenchPresentation).optional(),
  })).optional(),
});
export type ContextInspectorEntry = z.infer<typeof ContextInspectorEntry>;

export const ContextInspectorResponse = z.strictObject({
  conversation: z.string().optional(),
  entries: z.array(ContextInspectorEntry),
});
export type ContextInspectorResponse = z.infer<typeof ContextInspectorResponse>;

// ───────────────────────── 提醒（ADR 0059 第 4 节、0061 第 3 节） ─────────────────────────

/** 哪类事件产生的提醒。 */
export const NoticeSourceKind = z.enum(["turn", "proposal", "capture", "watchdog", "exploration"]);

/** 重要：在主对话当前一轮结束后插话并推送；待处理：进入 Today 并标未读；静默：只记录。 */
export const NoticeLevel = z.enum(["important", "digest", "silent"]);

/** 级别是谁定的：规则、判断闸门，或闸门不可用 / 置信度低时的回退（一律 digest）。 */
export const NoticeGrader = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("rule") }),
  z.strictObject({ by: z.literal("gate"), model: z.string().min(1).max(64), confidence: z.number().min(0).max(1) }),
  z.strictObject({ by: z.literal("fallback"), reason: z.enum(["unconfigured", "timeout", "error", "low_confidence"]) }),
]);

/** Watchdog 的一条发现。只读巡检，不停止、不修改任何东西（ADR 0059 第 5 节）。 */
export const WatchdogFinding = z.strictObject({
  kind: z.enum(["stalled_turn", "stale_task", "runtime_offline"]),
  subject: ResourceRef,
  since: Timestamp,
});

export const Notice = z
  .strictObject({
    id: idOf("ntc"),
    owner: idOf("act"),
    source: NoticeSourceKind,
    event: z.string().min(8).max(128).describe("来源事件的去重键；同一事件只产生一条提醒"),
    level: NoticeLevel,
    graded: NoticeGrader,
    subject: ResourceRef.optional().describe("提醒关于哪个对象；问起时助手把锚点切到它"),
    title: z.string().min(1).max(120),
    summary: z.string().min(1).max(2000).optional().describe("预读写的摘要（AI 生成）；私密对象不写摘要"),
    comment: idOf("wmsg").optional().describe("预读写入的任务评论"),
    ai_note: idOf("ain").optional().describe("探索产出的 AI 笔记"),
    findings: z.array(WatchdogFinding).max(50).optional(),
    read: Timestamp.optional(),
    created: Timestamp,
  })
  .refine((notice) => (notice.source === "watchdog") === (notice.findings !== undefined), {
    message: "只有 Watchdog 提醒带 findings，且必须带",
    path: ["findings"],
  });

export const NoticeListArgs = z.strictObject({
  unread: z.boolean().optional(),
  level: NoticeLevel.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const NoticeList = z.strictObject({ notices: z.array(Notice), unread: z.number().int().nonnegative().describe("未读总数（不含静默）") });

export const NoticeCommand = z.strictObject({
  request_id: RequestId,
  op: z.literal("read"),
  notices: z.array(idOf("ntc")).min(1).max(100),
});
export const NoticeCommandResult = z.strictObject({ updated: z.array(idOf("ntc")) });

// ───────────────────────── 提前探索（ADR 0059 第 5 节） ─────────────────────────

/** 默认预算，Hub 配置可改。 */
export const EXPLORATION_DEFAULTS = {
  max_tokens: 200_000,
  max_ms: 30 * 60 * 1000,
} as const;

/** 只能探索人写的想法、任务与项目。 */
const ExplorableRef = ResourceRef.refine((ref) => ["idea_", "task_", "prj_"].some((prefix) => ref.id.startsWith(prefix)), "只能探索想法、任务或项目");

/**
 * `found`：有值得看的结果；`nothing`：试过，无发现；`stopped`：用完预算停止；`cancelled`：人取消；`failed`：出错，不自动重试。
 */
export const ExplorationState = z.enum(["queued", "running", "found", "nothing", "stopped", "cancelled", "failed"]);

export const Exploration = z.strictObject({
  id: idOf("xpl"),
  owner: idOf("act"),
  target: ExplorableRef,
  state: ExplorationState,
  budget: z.strictObject({ max_tokens: z.number().int().positive(), max_ms: z.number().int().positive() }),
  used: z.strictObject({ tokens: z.number().int().nonnegative(), ms: z.number().int().nonnegative() }).optional(),
  ai_note: idOf("ain").optional().describe("产出的 AI 笔记，derived_from 指向 target"),
  notice: idOf("ntc").optional(),
  error: z.string().max(500).optional(),
  revision: Revision,
  created: Timestamp,
  updated: Timestamp,
});

export const ExplorationListArgs = z.strictObject({
  active: z.boolean().optional().describe("true 只列 queued / running"),
  limit: z.number().int().min(1).max(200).default(50),
});
export const ExplorationList = z.strictObject({ explorations: z.array(Exploration) });

/** 标记"可以帮我探索"即 start；同一对象已有进行中的探索时返回它（幂等）。 */
export const ExplorationCommand = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("start"),
    request_id: RequestId,
    target: ExplorableRef,
    budget: z.strictObject({ max_tokens: z.number().int().positive().optional(), max_ms: z.number().int().positive().optional() }).optional(),
  }),
  z.strictObject({ op: z.literal("cancel"), request_id: RequestId, exploration: idOf("xpl"), expected_revision: Revision }),
]);

// ───────────────────────── 判断闸门（ADR 0061 第 1 节） ─────────────────────────

export const DECISION_GATE_DEFAULTS = {
  model: "jev-1.14.0",
  /** Hub 的总时限；超时立即回退。 */
  timeout_ms: 3000,
  /** 分级时低于此置信度按 digest 处理。 */
  min_confidence: 0.8,
} as const;

const JevModel = z.string().regex(/^jev-\d+\.\d+\.\d+$/, "固定到具体版本，如 jev-1.14.0");

/** 闸门绑定到一个 `typesafe-jev` 连接。Hub 校验连接类型与所有者。 */
export const DecisionGateBinding = z.strictObject({
  purpose: z.literal("decision.gate"),
  connection: idOf("aic"),
  model: JevModel,
  revision: Revision,
});

export const DecisionGateBindingUpdate = z.strictObject({
  request_id: RequestId,
  /** null 表示解除绑定：分级一律回退为 digest，对话照常。 */
  connection: idOf("aic").nullable(),
  model: JevModel.optional().describe(`缺省为 ${DECISION_GATE_DEFAULTS.model}`),
  expected_revision: Revision.optional(),
});

/** 设置页"会发送给 TypeSafe 什么"的固定说明，避免各处各写一份。 */
export const DECISION_GATE_DISCLOSURE = ["event_kind", "subject_title", "structured_summary"] as const;

export type AssistantMainEnsure = z.infer<typeof AssistantMainEnsure>;
export type AssistantMain = z.infer<typeof AssistantMain>;
export type WorkbenchSection = z.infer<typeof WorkbenchSection>;
export type FocusSnapshot = z.infer<typeof FocusSnapshot>;
export type WorkbenchToolName = z.infer<typeof WorkbenchToolName>;
export type WorkbenchSearchResult = z.infer<typeof WorkbenchSearchResult>;
export type WorkbenchPanel = z.infer<typeof WorkbenchPanel>;
export type WorkbenchAction = z.infer<typeof WorkbenchAction>;
export type NoticeSourceKind = z.infer<typeof NoticeSourceKind>;
export type NoticeLevel = z.infer<typeof NoticeLevel>;
export type NoticeGrader = z.infer<typeof NoticeGrader>;
export type WatchdogFinding = z.infer<typeof WatchdogFinding>;
export type Notice = z.infer<typeof Notice>;
export type NoticeListArgs = z.infer<typeof NoticeListArgs>;
export type NoticeList = z.infer<typeof NoticeList>;
export type NoticeCommand = z.infer<typeof NoticeCommand>;
export type NoticeCommandResult = z.infer<typeof NoticeCommandResult>;
export type ExplorationState = z.infer<typeof ExplorationState>;
export type Exploration = z.infer<typeof Exploration>;
export type ExplorationListArgs = z.infer<typeof ExplorationListArgs>;
export type ExplorationList = z.infer<typeof ExplorationList>;
export type ExplorationCommand = z.infer<typeof ExplorationCommand>;
export type DecisionGateBinding = z.infer<typeof DecisionGateBinding>;
export type DecisionGateBindingUpdate = z.infer<typeof DecisionGateBindingUpdate>;
