import { describe, expect, test } from "bun:test";
import { AIConnection, AIQuotaView } from "@lumio/schema";
import { canRefreshUsage, supportsUsage, usageSummary } from "../../src/client/ai-usage.ts";
import { balanceBar, timeLeftOf, usageGlance } from "../../src/client/usage-indicator.ts";

const at = "2026-11-10T12:00:00+08:00";
const connection = (kind: "codex-account" | "claude-code-subscription" | "antigravity-subscription" | "deepseek", name: string, id: string) => AIConnection.parse({
  id, owner: "act_01JABCDEFGHJKMNPQRSTVWXYZ0", name, kind, host: kind === "deepseek" ? "hub" : "macsp",
  ...(kind === "deepseek" ? { base_url: "https://api.deepseek.com" } : {}), api_key_set: kind === "deepseek", revision: 1, created: at, updated: at,
});
const view = (id: string, extra: Partial<AIQuotaView>) => AIQuotaView.parse({
  connection: id, status: "ready", attention: false, settings: { monitor: true, thresholds: {} }, ...extra,
});
const codex = connection("codex-account", "Codex", "aic_01JABCDEFGHJKMNPQRSTVWXY01");
const claude = connection("claude-code-subscription", "Claude", "aic_01JABCDEFGHJKMNPQRSTVWXY02");
const deepseek = connection("deepseek", "DeepSeek", "aic_01JABCDEFGHJKMNPQRSTVWXY03");
const windows = (five: number, week: number) => [
  { id: "seven_day", minutes: 10080, used_percent: week },
  { id: "five_hour", minutes: 300, used_percent: five },
];

describe("sidebar usage indicator", () => {
  test("Antigravity keeps credits and alert status in the summary and model windows in the details", () => {
    const usage = view("aic_01JABCDEFGHJKMNPQRSTVWXY04", { attention: true, snapshot: {
      source: "antigravity", sampled_at: at, credits_remaining: "20", windows: windows(37, 97),
    } });
    expect(usageSummary(usage)).toBe("7 days Remaining 3% · 20 AI credits · Needs attention");
  });
  test("Agy groups use one bar per period and a missing credits field does not hide usable quotas", () => {
    const agy = connection("antigravity-subscription", "Agy", "aic_01JABCDEFGHJKMNPQRSTVWXY04");
    const usage = view(agy.id, { antigravity_bound: true, snapshot: { source: "antigravity", sampled_at: at,
      windows: [
        { id: "a:5h", label: "A", minutes: 300, used_percent: 40 },
        { id: "b:5h", label: "B", minutes: 300, used_percent: 15 },
        { id: "a:week", label: "A", minutes: 10080, used_percent: 10 },
        { id: "b:week", label: "B", minutes: 10080, used_percent: 42.6 },
      ] } });
    expect(supportsUsage(agy, usage)).toBe(true);
    expect(canRefreshUsage(agy, usage)).toBe(true);
    expect(canRefreshUsage(agy, { ...usage, antigravity_bound: false })).toBe(false);
    expect(usageSummary(usage)).toBe("B · 7 days Remaining 57.4% · AI credits unavailable · Up to date");
    expect(usageGlance(agy, usage)).toMatchObject({ bars: [60, 57], value: "57%" });
  });
  test("saved Codex readings remain marked and retryable after an unsupported CLI or failed refresh", () => {
    for (const status of ["unsupported", "error", "stale", "offline"] as const) {
      const usage = view(codex.id, { status, snapshot: { source: "codex", sampled_at: at, windows: windows(10, 100) } });
      expect(supportsUsage(codex, usage)).toBe(true);
      expect(canRefreshUsage(codex, usage)).toBe(true);
      expect(usageGlance(codex, usage)).toMatchObject({ previous: true, value: "0%", bars: [90, 0] });
      expect(usageGlance(codex, { ...usage, status: "credentials" })).toMatchObject({ level: "issue", value: "—" });
    }
  });
  test("Antigravity displays real zero credits and count-only quotas without a percentage estimate", () => {
    const subscription = connection("antigravity-subscription", "Antigravity", "aic_01JABCDEFGHJKMNPQRSTVWXY04");
    const snapshot = { source: "antigravity", sampled_at: at, windows: [{ id: "group:week", remaining_count: 0 }] } as const;
    expect(usageGlance(subscription, view(subscription.id, { snapshot: { ...snapshot, windows: [...snapshot.windows] } }))?.value).toBe("0 calls left");
    expect(usageGlance(subscription, view(subscription.id, { attention: true, snapshot: { ...snapshot, windows: [], credits_remaining: "0" } })))
      .toMatchObject({ level: "low", value: "0 AI credits", bars: [] });
  });
  test("subscriptions show the smallest remaining share, bars from short to long windows", () => {
    const glance = usageGlance(claude, view(claude.id, { snapshot: { source: "claude-code", sampled_at: at, windows: windows(66.4, 39) } }));
    expect(glance).toMatchObject({ name: "Claude", level: "ok", remaining: 34, bars: [34, 61], value: "34%",
      arc: { value: "34", progress: 34 } });
  });
  test("attention turns a row low and an exhausted window turns it empty", () => {
    const low = usageGlance(codex, view(codex.id, { attention: true, snapshot: { source: "codex", sampled_at: at, windows: windows(88, 42) } }));
    expect(low).toMatchObject({ level: "low", remaining: 12, value: "12%" });
    const empty = usageGlance(codex, view(codex.id, { snapshot: { source: "codex", sampled_at: at, windows: windows(100, 42) } }));
    expect(empty).toMatchObject({ level: "empty", remaining: 0 });
  });
  test("API balances show the CNY total and become empty when calls are blocked", () => {
    const balances = [{ currency: "USD", total: "3.00", topped_up: "3.00", granted: "0" }, { currency: "CNY", total: "48.20", topped_up: "40.00", granted: "8.20" }] as const;
    expect(usageGlance(deepseek, view(deepseek.id, { snapshot: { source: "deepseek", sampled_at: at, available: true, balances: [...balances] } })))
      .toMatchObject({ level: "ok", value: "¥48.20", bars: [100], resets: [undefined], arc: { value: "48", progress: 100 } });
    const scaled = (full: string) => usageGlance(deepseek, view(deepseek.id, { settings: { monitor: true, thresholds: {}, full_balance: full },
      snapshot: { source: "deepseek", sampled_at: at, available: true, balances: [...balances] } }))?.bars;
    expect(scaled("20")).toEqual([100]);
    expect(scaled("48.20")).toEqual([100]);
    expect(scaled("100")).toEqual([48.2]);
    expect(balanceBar("5", "0")).toBe(100);
    expect(usageGlance(deepseek, view(deepseek.id, { snapshot: { source: "deepseek", sampled_at: at, available: false, balances: [...balances] } }))?.level).toBe("empty");
  });
  test("the arc follows the tightest window even when it is not one of the two bars", () => {
    const glance = usageGlance(codex, view(codex.id, { snapshot: { source: "codex", sampled_at: at, windows: [
      { id: "short", minutes: 60, used_percent: 30 },
      { id: "medium", minutes: 120, used_percent: 50 },
      { id: "long", minutes: 240, used_percent: 68, resets_at: "2026-11-10T13:00:00+08:00" },
    ] } }), Date.parse(at));
    expect(glance).toMatchObject({ bars: [70, 50], value: "32%", arc: { value: "32", progress: 32, reset: 25 } });
  });
  test("a positive fractional balance stays distinguishable from zero", () => {
    const snapshot = { source: "deepseek", sampled_at: at, available: true, balances: [
      { currency: "CNY", total: "0.42", topped_up: "0.42", granted: "0" },
    ] } as const;
    const glance = usageGlance(deepseek, view(deepseek.id, { snapshot: { ...snapshot, balances: [...snapshot.balances] },
      settings: { monitor: true, thresholds: {}, full_balance: "1" } }));
    expect(glance).toMatchObject({ value: "¥0.42", arc: { value: "<1", progress: 42 } });
    expect(glance?.arc?.reset).toBeUndefined();
  });
  test("unmonitored connections are hidden and broken sources show an issue", () => {
    expect(usageGlance(codex, view(codex.id, { settings: { monitor: false, thresholds: {} } }))).toBeUndefined();
    expect(usageGlance(codex, view(codex.id, { status: "waiting" }))).toMatchObject({ level: "issue", value: "—" });
    expect(usageGlance(claude, view(claude.id, { status: "ready", claude_issue: "login_required",
      snapshot: { source: "claude-code", sampled_at: at, windows: windows(10, 10) } }))?.level).toBe("issue");
    // 离线但还有上次读数时照常显示
    expect(usageGlance(codex, view(codex.id, { status: "offline", snapshot: { source: "codex", sampled_at: at, windows: windows(50, 20) } })))
      .toMatchObject({ level: "ok", remaining: 50 });
  });
  test("each bar carries the share of its window left before reset", () => {
    const now = Date.parse(at);
    const glance = usageGlance(codex, view(codex.id, { snapshot: { source: "codex", sampled_at: at, windows: [
      { id: "five_hour", minutes: 300, used_percent: 30, resets_at: "2026-11-10T15:30:00+08:00" },
      { id: "seven_day", minutes: 10080, used_percent: 50 },
    ] } }), now);
    expect(glance).toMatchObject({ bars: [70, 50], resets: [70, undefined] });
    expect(timeLeftOf({ id: "w", minutes: 60, resets_at: "2026-11-10T11:00:00+08:00" }, now)).toBe(0);
    expect(timeLeftOf({ id: "w", minutes: 60, resets_at: "2026-11-10T15:00:00+08:00" }, now)).toBe(100);
    expect(timeLeftOf({ id: "w", resets_at: at }, now)).toBeUndefined();
  });
});
