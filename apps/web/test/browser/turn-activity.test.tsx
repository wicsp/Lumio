import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ContextInspectorEntry } from "@lumio/schema";
import { createdProject, projectArrival } from "../../src/client/desk/project-arrival.ts";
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
    { name: "knowledge__note__search", status: "succeeded", fields: [], evidence: "searched" },
    { name: "knowledge__original__show", status: "succeeded", fields: [], evidence: "retrieved" },
    { name: "knowledge__original__show", status: "succeeded", fields: [], evidence: "read" },
    { name: "private", status: "succeeded", fields: [] },
    { name: "ui__navigate", status: "succeeded", fields: [], presentations: ["deferred"] },
  ] });
  const html = renderToStaticMarkup(<TurnActivity current={current} entries={[latest,current,{ ...current, step: 0, total_tokens: 190 }]} />);
  for (const label of ["书桌（本轮发言）","按需查阅 阅读","+60 tokens","多余字段 status","已停止重试","私人操作","暂缓展示","已实际检索","已获取原文","原文已送读","推荐候选"]) expect(html).toContain(label);
});


test("only confirmed new projects switch desks and explicit or busy users keep their place", () => {
  const id = "prj_00000000000000000000000001", actor = "act_00000000000000000000000001";
  const created = "2026-12-15T01:00:00Z";
  const project = { schema_version: 2, type: "project", id, title: "Synthetic", description: "", revision: 1, status: "active",
    created, updated: created, created_by: actor, updated_by: actor, tags: [] };
  const call = { name: "work__project__create", capability: "work.project.create", args: {}, status: "succeeded",
    turn: "turn_00000000000000000000000001", id: "tool_00000000000000000000000001", created,
    result: { kind: "project", project }, change: { capability: "work.project.create", target: id } } as const;
  expect(createdProject(call)?.id).toBe(id);
  expect(createdProject({ ...call, private_read: true })).toBeUndefined();
  expect(createdProject({ ...call, status: "failed" })).toBeUndefined();
  expect(createdProject({ ...call, change: { ...call.change, target: actor } })).toBeUndefined();
  expect(projectArrival("新建项目", false, false)).toBe("open");
  expect(projectArrival("新建项目", true, false)).toBe("stale");
  expect(projectArrival("新建项目", false, true)).toBe("deferred");
  for (const message of ["只创建，不要打开", "先别切换", "留在这里", "create a project without switching"])
    expect(projectArrival(message, false, false)).toBe("deferred");
});
