import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ContextInspectorEntry } from "@lumio/schema";
import { TurnActivity } from "../../src/client/desk/context-inspector-modal.tsx";

test("each step shows the actual turn outcome and the current selection independently", () => {
  const current = ContextInspectorEntry.parse({
    turn: "fixture", step: 1, created: "2026-12-15T01:00:00Z", user_preview: "fixture",
    total_tokens: 250, tools_tokens: 50, stable_prefix_tokens: 100, matched_prefix_tokens: 100,
    estimated_cache_hit_rate: 0.4, prefix_hash: "fixture", prefix_matched: true,
    blocks: [{ id: "tail:skill_plan", source: "focus", cache_zone: "dynamic_tail", label: "Skills",
      tokens: 12, bytes: 48, content: JSON.stringify({ selected: [{ skill: "desk", reason: "message" }], available: ["desk","read"], deferred: 7 }) }],
  });
  const latest = ContextInspectorEntry.parse({ ...current, step: 2, activity: [
    { name: "work__project__create", status: "failed", fields: ["title","status"], validation: { kind: "unknown", path: "status", attempt: 3 } },
    { name: "private", status: "succeeded", fields: [] },
    { name: "ui__navigate", status: "succeeded", fields: [], presentations: ["deferred"] },
  ] });
  const html = renderToStaticMarkup(<TurnActivity current={current} entries={[latest,current,{ ...current, step: 0, total_tokens: 190 }]} />);
  for (const label of ["书桌（本轮发言）","按需查阅 阅读","+60 tokens","多余字段 status","已停止重试","私人操作","暂缓展示"]) expect(html).toContain(label);
});
