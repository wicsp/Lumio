import { expect, test } from "bun:test";
import { AssistantModelRequest } from "@lumio/schema";
import { budgetRequest } from "../src/request-budget.ts";

test("request budget reserves output, reduces optional data and preserves live pairs, rule and prompt", () => {
  const request = AssistantModelRequest.parse({
    messages: [{ role: "system", content: "rules\n" + JSON.stringify({ topic_candidates: ["data".repeat(10000)], focus: { section: "work" } }) },
      { role: "user", content: "上一轮" }, { role: "assistant", content: "complete" },
      { role: "user", content: "这轮原话" }, { role: "assistant", content: "", tool_calls: [{ id: "call", name: "read", args: {} }] },
      { role: "tool", content: "ok", tool_call_id: "call" }],
    tools: [{ name: "read", description: "read", input_schema: { type: "object" } }],
  });
  const before = structuredClone(request.messages.slice(1));
  const { fits, trace, used } = budgetRequest(request, 3, 8192);
  expect(fits).toBe(true);
  expect(trace.removed).toEqual(["topic_candidates"]);
  expect(trace.tools).toBeGreaterThan(0);
  expect(used + trace.reserve).toBeLessThanOrEqual(8192);
  expect(request.messages.slice(1)).toEqual(before);
  expect(request.messages[0]!.content).toStartWith("rules\n");
  request.messages.at(-1)!.content = "x".repeat(40000);
  expect(budgetRequest(request, 3, 8192).fits).toBe(false);
  expect(request.messages.at(-1)!.content.length).toBe(40000);
});
