import { test, expect } from "bun:test";
import { WorkbenchAction, TopicAction, CAPABILITIES, capabilityFromTool, toolName, WritingSave, WritingRead } from "@lumio/schema";
import { prepareDisclosedTools, type DisclosableTool } from "../src/tool-disclosure.ts";
import { onDemandPlan, projectCreate, skillExamples, skillPlan } from "../src/skills.ts";
import { recallTool } from "../src/recall.ts";
import { describeInput } from "../src/tool-recovery.ts";
import { estimateRequestTokens } from "../src/request-budget.ts";

const tools: DisclosableTool[] = CAPABILITIES.map(def => ({
  spec: { name: toolName(def.name), description: def.summary.en, input_schema: def.args.toJSONSchema() },
  effect: def.kind, async execute() { throw Error("Discovery must not execute"); },
}));
tools.push(recallTool(() => {}));
for (const [name, schema] of [["writing__save", WritingSave], ["writing__read", WritingRead]] as const) {
  tools.push({ spec: { name, description: name, input_schema: schema.toJSONSchema({ io: "input" }) },
    effect: name === "writing__read" ? "read" : "write", async execute() {} });
}

test("minimum examples satisfy the current action contracts and read-only recall", async () => {
  for (const [name, args] of Object.entries(skillExamples)) {
    if (name === "topic__manage") expect(TopicAction.safeParse(args).success).toBe(true);
    else if (name === "history__recall") {
      let query: unknown;
      await recallTool(q => { query = q; }).execute(args);
      expect(query).toEqual(args);
    } else if (name === "writing__save") expect(args).toEqual(WritingSave.parse(args));
    else expect(capabilityFromTool(name)!.args.parse(args)).toEqual(args);
  }
});

test("scoped discovery offers one complete contract, includes direct tools, never invents authority", async () => {
  const available = tools.filter(t => !t.spec.name.startsWith("writing") && !t.spec.name.includes("approval"));
  const plan = skillPlan(available.map(t => t.spec));
  expect(plan.selected).toEqual([]);
  expect(plan.lookup("write")).toBeUndefined();
  for (const small of [false, true]) {
    const { exposedSpecs, execTools } = prepareDisclosedTools(available, small, plan);
    expect(exposedSpecs.map(t => t.name)).toContain(projectCreate);
    const list = (args: object) => execTools.find(t => t.spec.name === "tools__list")!.execute({ ...args }, undefined as never);
    expect(JSON.stringify(await list({}))).not.toContain("input_schema");
    expect(await list({ name: projectCreate })).toMatchObject({ tools: [{ name: projectCreate, input_schema: { properties: { goal: { type: "string" } } } }] });
    expect(await list({ name: "approval__proposal__accept" })).toMatchObject({ tools: [] });
    expect(await list({ skill: "write" })).toMatchObject({ error: "Method unavailable" });
    expect(await list({ skill: "read" })).toMatchObject({ example: 'knowledge__note__search({"query":"<keywords>"})' });
  }
});

test("field failures are actionable without disclosing invalid values", () => {
  const def = capabilityFromTool(projectCreate)!;
  for (const [raw, kind, path] of [[{}, "missing", "title"], [{ title: 5 }, "type", "title"],
    [{ title: "ok", requestId: "secret" }, "unknown", "requestId"], [{ title: "ok", secret: "secret" }, "unknown", "$"]] as const) {
    const parsed = def.args.safeParse(raw);
    if (parsed.success) throw Error("Expected bad input");
    const problem = describeInput(parsed.error.issues, def.args.toJSONSchema(), raw);
    expect(problem).toMatchObject({ kind, path });
    expect(JSON.stringify(problem)).not.toContain("secret");
  }
});

test("fixed catalog comparison measures legacy, examples and focused methods on identical inputs", () => {
  const rows = ["你好", "新建一个项目", "上次读的论文", "写入笔记", "读论文并记录猜想，明天提醒我"].map((message, index) => {
    const pool = index < 3 ? tools.filter(t => !t.spec.name.startsWith("writing")) : tools;
    const plan = skillPlan(pool.map(t => t.spec));
    const estimates = (["legacy","examples","focused"] as const).map(mode => {
      const methods = mode === "legacy" ? undefined : plan;
      const { exposedSpecs } = prepareDisclosedTools(pool, false, methods, mode === "focused");
      return estimateRequestTokens(JSON.stringify(exposedSpecs) + (methods?.instructions ?? ""));
    });
    expect(estimates[2]!).toBeLessThan(estimates[0]!);
    return [message, ...estimates];
  });
  if (process.env.LUMIO_TEST_SKILL_COSTS) console.log(JSON.stringify(rows));
});

test("examples are neutral and references preserve the current desk", () => {
  expect(JSON.stringify(skillExamples)).not.toMatch(/RULER|长上下文|context window/i);
  const specs = [{ name: "ui__navigate", description: "Synthetic", input_schema: {} }];
  for (const plan of [skillPlan(specs), onDemandPlan(specs)]) {
    expect(plan.selected).toEqual([]);
    expect(plan.lookup("desk")?.names).toEqual(["ui__navigate"]);
    expect(plan.direct.has(projectCreate)).toBe(false);
    expect(plan.lookup("read")).toBeUndefined();
  }
});

test("desk resumption supplies only permitted direct examples, using one existing note and the returned desk", () => {
  const plan = (...names: string[]) => onDemandPlan(names.map(name => ({ name, description: name, input_schema: {} })));
  const names = ["knowledge__note__search", "knowledge__note__show", "knowledge__note__links", "topic__manage", "ui__desk_place"];
  const resume = plan(...names).lookup("desk")!.resume!;
  expect(resume.map(item => item.name)).toEqual(names);
  const note = "idea_00000000000000000000000001";
  const desk = "desk_00000000000000000000000001";
  for (const { name, args } of resume) {
    const input = JSON.parse(JSON.stringify(args).replaceAll("<note_id>", note).replaceAll("<desk_id>", desk));
    if (name === "topic__manage") expect(TopicAction.parse(input)).toMatchObject({ op: "open", home: note });
    else if (name === "ui__desk_place") expect(WorkbenchAction.parse({ action: "desk_place", ...input }))
      .toMatchObject({ slot: "primary", desk, target: { module: "knowledge", id: note } });
    else expect(capabilityFromTool(name)!.args.parse(input)).toMatchObject(input);
  }
  expect(plan("topic__manage").lookup("desk")!.resume!.map(item => item.name)).toEqual(["topic__manage"]);
  expect(plan("knowledge__note__show").lookup("desk")).toBeUndefined();
});
