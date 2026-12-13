import { z } from "zod";
import { idOf, Timestamp } from "./common.ts";

export const AIDecimal = z.string().regex(/^-?[0-9]{1,24}(\.[0-9]{1,12})?$/);
const Threshold = AIDecimal.refine(value => !value.startsWith("-"));
const Percentage = z.number().min(0).max(100);
export const AIQuotaWindow = z.strictObject({
  id: z.string().min(1).max(160),
  label: z.string().min(1).max(120).optional(),
  minutes: z.number().int().positive().max(525600).optional(),
  used_percent: Percentage.optional(),
  resets_at: Timestamp.optional(),
});
const QuotaWindows = z.array(AIQuotaWindow).min(1).max(64)
  .refine(windows => new Set(windows.map(window => window.id)).size === windows.length);
export const AIQuotaStatus = z.enum(["waiting", "unsupported", "credentials", "offline", "error", "stale", "ready"]);
const AccessKeyField = z.string().min(1).max(256).regex(/^[!-~]+$/);
export const AliyunBillingCredentials = z.strictObject({
  site: z.enum(["china", "international"]),
  access_key_id: AccessKeyField,
  access_key_secret: AccessKeyField,
});
export const AliyunBillingUpdate = z.union([AliyunBillingCredentials, z.strictObject({ clear: z.literal(true) })]);
export const AliyunBalanceSnapshot = z.strictObject({
  source: z.literal("aliyun-billing"), sampled_at: Timestamp, currency: z.enum(["CNY", "USD", "JPY"]),
  cash_balance: AIDecimal, available_amount: AIDecimal,
});
const AntigravityWindow = AIQuotaWindow.extend({
  remaining_count: z.number().int().nonnegative().optional(),
}).refine(window => (window.used_percent === undefined) !== (window.remaining_count === undefined));
const antigravityReadings = {
  windows: z.array(AntigravityWindow).max(64)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length && rows.every(row => row.id !== "credits")),
  credits_remaining: Threshold.optional(),
};
const hasReading = (value: { windows: unknown[]; credits_remaining?: string }) =>
  value.windows.length > 0 || value.credits_remaining !== undefined;
export const AntigravityIssue = z.enum(["login_required", "account_unverified", "account_changed",
  "unsupported", "rate_limited", "timeout", "parse_error"]);
export type AntigravityIssue = z.infer<typeof AntigravityIssue>;
export const AntigravityResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), account: z.string().regex(/^[a-f0-9]{64}$/), ...antigravityReadings }).refine(hasReading),
  z.strictObject({ status: z.literal("failed"), issue: AntigravityIssue }),
]);
export type AntigravityResult = z.infer<typeof AntigravityResult>;
export const AIQuotaSnapshot = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("antigravity"), sampled_at: Timestamp, ...antigravityReadings }).refine(hasReading),
  z.strictObject({
    source: z.literal("deepseek"), sampled_at: Timestamp, available: z.boolean(),
    balances: z.array(z.strictObject({
      currency: z.enum(["CNY", "USD"]), total: AIDecimal, topped_up: AIDecimal, granted: AIDecimal,
    })).max(2).refine(balances => new Set(balances.map(balance => balance.currency)).size === balances.length),
  }),
  z.strictObject({ source: z.literal("codex"), sampled_at: Timestamp, windows: QuotaWindows }),
  z.strictObject({ source: z.literal("claude-code"), sampled_at: Timestamp, windows: QuotaWindows, collection: z.literal("background").optional() }),
  AliyunBalanceSnapshot,
]);
export const AIQuotaSettings = z.strictObject({
  monitor: z.boolean(),
  claude_mode: z.enum(["sample", "background"]).optional(),
  /** balance：API 余额低于它时提醒，不分币种，按显示的那笔余额判断（ADR 0071）；remaining_percent：订阅额度剩余低于它时提醒。 */
  thresholds: z.strictObject({ balance: Threshold.optional(), remaining_percent: Percentage.optional() }),
  /** API 余额的监控阈值（ADR 0071）：侧栏显示的那笔余额不低于它时细条满格，低于时按比例缩短。只影响显示，不分币种。 */
  full_balance: Threshold.optional(),
});
export const ClaudeQuotaBinding = z.strictObject({ connection: idOf("aic"), generation: z.string().uuid() });
export const ClaudeQuotaBindings = z.array(ClaudeQuotaBinding);
export const ClaudeQuotaSample = ClaudeQuotaBinding.extend({
  sampled_at: Timestamp,
  windows: z.array(AIQuotaWindow.extend({
    id: z.enum(["five_hour", "seven_day"]),
    label: z.never().optional(),
    used_percent: Percentage,
  })).min(1).max(2).refine(windows => new Set(windows.map(window => window.id)).size === windows.length),
});
export const ClaudeQuotaIssue = z.enum(["login_required", "trust_required", "account_unverified", "account_changed",
  "version_unsupported", "unknown_layout", "rate_limited", "timeout"]);
export const ClaudeQuotaAccount = z.string().regex(/^[a-f0-9]{64}$/);
export const ClaudeBackgroundResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), account: ClaudeQuotaAccount, windows: ClaudeQuotaSample.shape.windows }),
  z.strictObject({ status: z.literal("failed"), issue: ClaudeQuotaIssue }),
]);
export const AIQuotaView = z.strictObject({
  connection: idOf("aic"),
  status: AIQuotaStatus,
  settings: AIQuotaSettings,
  snapshot: AIQuotaSnapshot.optional(),
  attention: z.boolean(),
  aliyun_billing_configured: z.boolean().optional(),
  claude_binding: ClaudeQuotaBinding.optional(),
  claude_issue: ClaudeQuotaIssue.optional(),
  antigravity_issue: AntigravityIssue.optional(),
  antigravity_bound: z.boolean().optional(),
});
export const AIQuotaViews = z.array(AIQuotaView);

export type AIQuotaWindow = z.infer<typeof AIQuotaWindow>;
export type AIQuotaStatus = z.infer<typeof AIQuotaStatus>;
export type AIQuotaSnapshot = z.infer<typeof AIQuotaSnapshot>;
export type AIQuotaSettings = z.infer<typeof AIQuotaSettings>;
export type AIQuotaView = z.infer<typeof AIQuotaView>;
export type AliyunBillingCredentials = z.infer<typeof AliyunBillingCredentials>;
export type AliyunBillingUpdate = z.infer<typeof AliyunBillingUpdate>;
export type ClaudeQuotaBinding = z.infer<typeof ClaudeQuotaBinding>;
export type ClaudeQuotaSample = z.infer<typeof ClaudeQuotaSample>;
export type ClaudeBackgroundResult = z.infer<typeof ClaudeBackgroundResult>;
export type ClaudeQuotaIssue = z.infer<typeof ClaudeQuotaIssue>;
