import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContextInspectorResponse, DeskBrief, DeskState, PaperAnnotation, WorkbenchAction } from "@lumio/schema";
import { inspectConversationContext } from "../src/context-inspector.ts";
import { readDeskBrief, buildHeuristicBrief, scopeDeskBrief, type DeskBriefInputs } from "../src/desk-brief.ts";
import { DeskStore } from "../src/desk-store.ts";
import { routeInboxIntent } from "../src/inbox-intent.ts";

function setupDb() {
  const db = new Database(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE actors (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL, created TEXT NOT NULL);
    INSERT INTO actors VALUES ('act_01J00000000000000000000001', 'alice', 'human', '2026-12-13T00:00:00.000Z');
    INSERT INTO actors VALUES ('act_01J00000000000000000000002', 'bob', 'human', '2026-12-13T00:00:00.000Z');
  `);
  return db;
}

test("DeskStore persists per-owner desk state with revision conflicts and never evicts human papers on full desk", () => {
  const db = setupDb();
  const store = new DeskStore(db);
  const alice = "act_01J00000000000000000000001";
  const bob = "act_01J00000000000000000000002";

  expect(store.get(alice)).toEqual({ desks: {}, revision: 0 });

  const saved = store.put(
    alice,
    {
      active_desk: "free",
      desks: {
        free: [
          { kind: "note", id: "n1", title: "Note 1" },
          { kind: "note", id: "n2", title: "Note 2" },
        ],
      },
      expected_revision: 0,
    },
    "2026-12-13T10:00:00.000Z",
  );
  expect(saved.conflict).toBeUndefined();
  expect(DeskState.parse(saved.state).revision).toBe(1);
  expect(saved.state.desks.free).toHaveLength(2);
  expect(store.get(bob)).toEqual({ desks: {}, revision: 0 });

  // Stale expected_revision is rejected instead of clobbering newer state
  const stale = store.put(alice, { desks: { free: [] }, expected_revision: 0 });
  expect(stale.conflict).toBe(true);
  expect(store.get(alice).desks.free).toHaveLength(2);

  // Deduplicates existing paper
  const dup = store.placePrimary(alice, "free", { kind: "note", id: "n1" }, "2026-12-13T10:01:00.000Z");
  expect(dup.placed).toBe(true);
  expect(dup.state.desks.free).toHaveLength(2);

  // Appends up to 4 and refuses to evict existing human papers when a 5th is placed
  store.placePrimary(alice, "free", { kind: "note", id: "n3" }, "2026-12-13T10:02:00.000Z");
  store.placePrimary(alice, "free", { kind: "note", id: "n4" }, "2026-12-13T10:03:00.000Z");
  const full = store.placePrimary(alice, "free", { kind: "task", id: "t5" }, "2026-12-13T10:04:00.000Z");
  expect(full.placed).toBe(false);
  expect(full.full).toBe(true);
  expect(full.state.desks.free?.map(p => p.id)).toEqual(["n1", "n2", "n3", "n4"]);

  db.close();
});

test("DeskStore persists TextQuote overlay annotations per owner and document", () => {
  const db = setupDb();
  const store = new DeskStore(db);
  const alice = "act_01J00000000000000000000001";
  const bob = "act_01J00000000000000000000002";

  const created = store.createAnnotation(alice, {
    doc_id: "pap_01J00000000000000000000001",
    author: "human",
    kind: "citation",
    anchor: { exact: "attention is all you need", prefix: "paper shows ", suffix: " for seq2seq" },
    body: "可与实验二结论对照",
    target_ref: { module: "knowledge", id: "pap_01J00000000000000000000002", label: "实验二" },
  });
  expect(PaperAnnotation.parse(created).id.startsWith("ann_")).toBe(true);
  expect(store.listAnnotations(alice, "pap_01J00000000000000000000001")).toHaveLength(1);
  expect(store.listAnnotations(bob, "pap_01J00000000000000000000001")).toHaveLength(0);

  // Bob cannot delete Alice's annotation
  expect(store.deleteAnnotation(bob, created.id)).toBe(false);
  expect(store.deleteAnnotation(alice, created.id)).toBe(true);
  expect(store.listAnnotations(alice, "pap_01J00000000000000000000001")).toHaveLength(0);

  const action = WorkbenchAction.parse({
    action: "desk_annotate",
    doc: { module: "knowledge", id: "pap_01J00000000000000000000001" },
    kind: "conflict",
    anchor: { exact: "baseline accuracy 72%" },
    body: "与上一轮实验日志不一致",
  });
  expect(action.action).toBe("desk_annotate");

  db.close();
});

test("routeInboxIntent leaves captures unclassified unless a model evaluates them", async () => {
  const projects = [
    {
      schema_version: 2 as const,
      id: "prj_01J00000000000000000000001",
      type: "project" as const,
      title: "论文写作",
      status: "active" as const,
      goal: "完成 ACL 2026 投稿",
      description: "",
      tags: ["acl"],
      revision: 1,
      created: "2026-12-01T00:00:00.000Z",
      updated: "2026-12-01T00:00:00.000Z",
      created_by: "act_01J00000000000000000000001",
      updated_by: "act_01J00000000000000000000001",
    },
  ];

  const taskRoute = await routeInboxIntent({ text: "下周开会需要准备论文写作 1 分钟发言稿" }, projects);
  expect(taskRoute).toMatchObject({ intent: "note", confidence: 0 });
  expect(taskRoute.suggested_desk).toBeUndefined();
  const url = "https://arxiv.org/abs/2401.00001";
  expect(await routeInboxIntent({text: url}, projects)).toMatchObject({intent:"note", confidence:0});
  expect(await routeInboxIntent({text:"开会", url}, projects, async () => { throw Error("offline"); }))
    .toMatchObject({intent:"reference", confidence:0});

  const customRoute = await routeInboxIntent(
    { text: "随便一句" },
    projects,
    async () => ({
      intent: "idea",
      confidence: 0.95,
      suggested_title: "自训模型分类",
      suggested_desk: "free",
      reason: "自定义判别模型判定为灵感",
      evaluator: "model",
    }),
  );
  expect(customRoute.evaluator).toBe("model");
  expect(customRoute.intent).toBe("idea");
});

test("DeskBrief caches L2 working memory and ContextInspector estimates comparable prefix size", () => {
  const db = setupDb();
  const store = new DeskStore(db);
  const alice = "act_01J00000000000000000000001";

  const brief = buildHeuristicBrief("free", {
    tasks: [],
    jobs: [],
    papers: [{ kind: "note", id: "pap_1", title: "Attention Paper" }],
  });
  expect(DeskBrief.parse(store.putBrief(alice, brief)).desk_id).toBe("free");
  expect(store.getBrief(alice, "free")?.summary).toContain("Attention Paper");

  expect(store.getBrief(alice, "free", "changed")).toBeUndefined();
  expect(new DeskStore(db).getBrief(alice, "free")).toBeUndefined();

  // Seed two consecutive turns sharing the same static system prefix + tools
  db.exec(`
    CREATE TABLE assistant_conversations (id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE assistant_turns (id TEXT PRIMARY KEY, conversation TEXT NOT NULL);
    CREATE TABLE assistant_contexts (turn TEXT NOT NULL, step INTEGER NOT NULL, request TEXT NOT NULL, created TEXT NOT NULL, tool_actor TEXT, PRIMARY KEY (turn, step));
  `);
  const convId = "conv_01J00000000000000000000001";
  db.query("INSERT INTO assistant_conversations VALUES (?, ?)").run(convId, JSON.stringify({ id: convId, owner: alice }));
  db.query("INSERT INTO assistant_turns VALUES (?, ?)").run("turn_01J00000000000000000000001", convId);
  db.query("INSERT INTO assistant_turns VALUES (?, ?)").run("turn_01J00000000000000000000002", convId);

  const staticPrefix = "You are the Lumio assistant.\n\nRuntime capabilities (authoritative for this request):\n{}";
  const req1 = {
    model: "deepseek-chat",
    tools: [{ name: "knowledge__note__show", description: "Read note", input_schema: {} }],
    messages: [
      {
        role: "system",
        content: `${staticPrefix}\n${JSON.stringify({
          current_time_utc: "2026-12-14T10:00:00.000Z",
          desk_index: { active_desk: "free", papers: [{ slot: "primary_1", kind: "note", id: "pap_1", title: "Attention Paper" }] },
          desk_brief: brief,
          topic_candidates: [{ question: "历史话题", reply: "过去的回答" }],
          notices: [{ summary: "一条通知" }], summaries: [{ summary: "一条摘要" }],
          focus: { primary: { module: "knowledge", id: "pap_1" } },
        })}`,
      },
      { role: "user", content: "What is scaled dot-product attention?" },
    ],
  };
  const req2 = {
    ...req1,
    messages: [
      {
        role: "system",
        content: `${staticPrefix}\n${JSON.stringify({
          current_time_utc: "2026-12-14T10:01:00.000Z",
          desk_index: { active_desk: "free", papers: [{ slot: "primary_1", kind: "note", id: "pap_1", title: "Attention Paper" }] },
          desk_brief: brief,
          topic_candidates: [{ question: "历史话题", reply: "过去的回答" }],
          notices: [{ summary: "一条通知" }], summaries: [{ summary: "一条摘要" }],
          focus: { primary: { module: "knowledge", id: "pap_1" } },
        })}`,
      },
      { role: "user", content: "What is scaled dot-product attention?" },
      { role: "assistant", content: "It scales dot products by 1/sqrt(d_k)." },
      { role: "user", content: "Compare it with additive attention." },
    ],
  };
  db.query("INSERT INTO assistant_contexts VALUES (?, 0, ?, ?, NULL)").run("turn_01J00000000000000000000001", JSON.stringify(req1), "2026-12-14T10:00:00.000Z");
  db.query("INSERT INTO assistant_contexts VALUES (?, 0, ?, ?, NULL)").run("turn_01J00000000000000000000002", JSON.stringify(req2), "2026-12-14T10:01:00.000Z");

  const inspected = ContextInspectorResponse.parse(inspectConversationContext(db, alice, convId, 10));
  expect(inspected.entries).toHaveLength(2);
  // Latest entry (turn 2) matches turn 1's static prefix hash without counting the system message twice!
  const latest = inspected.entries[0]!;
  expect(latest.matched_prefix_tokens).toBeGreaterThan(latest.stable_prefix_tokens);
  expect(latest.blocks.find(b => b.source === "tools")?.content).toContain("input_schema");
  expect(latest.prefix_matched).toBe(true);
  for (const id of ["focus", "turn", "summaries", "notices", "topic_candidates", "l0_desk", "l2_brief"]) {
    const block = latest.blocks.find(b => b.id === "tail:" + id)!;
    expect(block.bytes).toBe(Buffer.byteLength(JSON.stringify(JSON.parse(block.content))));
  }
  expect(JSON.parse(latest.blocks.find(b => b.id === "tail:focus")!.content)).toEqual({ focus: { primary: { module: "knowledge", id: "pap_1" } } });
  expect(latest.estimated_cache_hit_rate).toBe(Number((latest.matched_prefix_tokens / latest.total_tokens).toFixed(3)));
  expect(latest.blocks.some(b => b.source === "l0_desk")).toBe(true);
  expect(latest.blocks.some(b => b.source === "l2_brief")).toBe(true);
  db.query("UPDATE assistant_contexts SET request = ? WHERE turn = ?")
    .run(JSON.stringify({ ...req2, model: "another-model" }), latest.turn);
  expect(inspectConversationContext(db, alice, convId, 10).entries[0]?.matched_prefix_tokens).toBe(0);

  db.close();
});

test("desk brief isolates project snapshots and sorts by finish before limiting", () => {
  const run = (day: number, task: string, project?: string | null) => ({
    project, spec: { id: String(day), source: { task }, created: "2026-11-01T00:00:00Z" },
    status: "done", result: { finished: new Date(Date.UTC(2026, 11, day)).toISOString() },
  });
  const inputs = {
    project: { id: "a" }, papers: [],
    tasks: [{ id: "ta", project: "a" }, { id: "tb", project: "b" }, { id: "tc" }],
    jobs: [1, 4, 2, 5, 6, 3].map(day => run(day, "ta")).concat([
      run(7, "tb", "a"), run(8, "ta", "b"), run(9, "tc"), run(10, "unknown"), run(11, "ta", null),
    ]),
  } as unknown as DeskBriefInputs;
  const scoped = scopeDeskBrief("a", inputs);
  expect(scoped.jobs.map(j => j.spec.id)).toEqual(["7", "6", "5", "4", "3"]);
  expect(scoped.tasks.map(t => t.id)).toEqual(["ta"]);
  expect(scopeDeskBrief("free", { ...inputs, project: undefined }).jobs.map(j => j.spec.id)).toEqual(["11", "9"]);
  expect(() => scopeDeskBrief("b", inputs)).toThrow();
});

test("assistant rechecks the brief even if the user never opened the summary page", () => {
  const db = setupDb();
  const store = new DeskStore(db);
  const owner = "act_01J00000000000000000000001";
  const input = { tasks: [], jobs: [], papers: [{ kind: "note" as const, id: "n", title: "old-title" }] };
  readDeskBrief(store, owner, "free", input);
  input.papers[0]!.title = "fresh-title";
  const fresh = readDeskBrief(store, owner, "free", input, false);
  expect(fresh.summary).toContain("fresh-title");
  expect(fresh.summary).not.toContain("old-title");
  db.close();
});
