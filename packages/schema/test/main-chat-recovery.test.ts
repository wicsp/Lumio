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
