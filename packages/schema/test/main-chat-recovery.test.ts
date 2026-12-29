import { expect, test } from "bun:test";
import { AssistantChatRequest, AssistantChatStopRequest, AssistantMessagePageQuery, CONTRACTS } from "../src/index.ts";

test("background continuation is opt-in, stop identifies one existing request and history cursors stay independent", () => {
  const request = { conversation: "conv_00000000000000000000000001", request_id: "synthetic-chat-001" };
  expect(AssistantChatRequest.parse({ ...request, message: "fixture" }).keep_running).toBeUndefined();
  expect(AssistantChatRequest.parse({ ...request, message: "fixture", keep_running: true }).keep_running).toBe(true);
  expect(AssistantChatRequest.safeParse({ request_id: request.request_id, message: "fixture", keep_running: true }).success).toBe(false);
  expect(CONTRACTS["assistant-chat-stop-request"].parse(request)).toEqual(request);
  expect(AssistantChatStopRequest.safeParse({ ...request, owner: "other" }).success).toBe(false);
  expect(AssistantMessagePageQuery.safeParse({ include_latest_turn: true, before: "amsg_00000000000000000000000001" }).success).toBe(false);
});

test("lens requests use device time and bounded verified hints without model or focus overrides", () => {
  const sent = "2026-12-29T14:00:00Z";
  const glasses = { sent, timezone: "Asia/Shanghai", reminders: { verified_at: sent, keys: ["a".repeat(64)] } };
  const input = { request_id: "voice-fixture-001", keep_running: true as const, message: "明天呢", glasses };
  expect(AssistantChatRequest.parse(input)).toEqual(input);
  for (const diff of [{ model: "other" }, { keep_running: undefined }, { glasses: { ...glasses, timezone: "invalid" } },
    { glasses: { ...glasses, reminders: { ...glasses.reminders, selected: "b".repeat(64) } } },
    { glasses: { ...glasses, reminders: { ...glasses.reminders, keys: Array(51).fill("a".repeat(64)) } } }])
    expect(AssistantChatRequest.safeParse({ ...input, ...diff }).success).toBe(false);
});
