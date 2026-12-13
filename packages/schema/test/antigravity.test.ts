import { expect, test } from "bun:test";
import { AgentTarget, AIConnectionInput, AIQuotaSnapshot, AntigravityResult, NativeRuntimeMessage } from "../src/index.ts";

test("Antigravity targets, device-only subscriptions and old native hello", () => {
  const input = { kind: "antigravity-subscription", name: "Fixture", host: "fixture" } as const;
  expect(AgentTarget.parse("antigravity@fixture")).toBe("antigravity@fixture");
  expect(AgentTarget.safeParse("agy@fixture").success).toBe(false);
  expect(AIConnectionInput.parse(input)).toEqual(input);
  for (const change of [{ host: "hub" }, { base_url: "https://example.invalid" }, { api_key: "fixture" }, { clear_api_key: true }, { clear_api_key: false }])
    expect(AIConnectionInput.safeParse({ ...input, ...change }).success).toBe(false);
  const hello = { type: "hello", protocol: 1, instance: "fixture", version: "1", isolation: "unsupported" } as const;
  expect(NativeRuntimeMessage.parse(hello)).toEqual(hello);
  expect(NativeRuntimeMessage.parse({ ...hello, antigravity_usage: true })).toMatchObject({ antigravity_usage: true });
});

test("Antigravity snapshots require unique windows with one unit or explicit nonnegative credits", () => {
  const base = { source: "antigravity", sampled_at: "2026-12-13T00:00:00Z", windows: [] };
  expect(AIQuotaSnapshot.parse({ ...base, credits_remaining: "0" })).toMatchObject({ credits_remaining: "0" });
  const count = { id: "fixture:day", remaining_count: 0 };
  for (const change of [{}, { credits_remaining: "-1" }, { windows: [count, count] }, { windows: [{ id: "missing" }] },
    { windows: [{ ...count, used_percent: 0 }] }, { windows: [{ ...count, remaining_count: 0.1 }] }])
    expect(AIQuotaSnapshot.safeParse({ ...base, ...change }).success).toBe(false);
  expect(AntigravityResult.safeParse({ status: "ready", account: "person@example.invalid", windows: [count] }).success).toBe(false);
});
