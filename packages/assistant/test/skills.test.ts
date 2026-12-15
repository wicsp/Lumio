import { test, expect } from "bun:test";
import { CAPABILITIES, capabilityFromTool, toolName, WritingSave, WritingRead } from "@lumio/schema";
import { prepareDisclosedTools, type DisclosableTool } from "../src/tool-disclosure.ts";
import { independentProject, projectCreate, skillExamples, skillPlan } from "../src/skills.ts";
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
    if (name === "history__recall") {
      let query: unknown;
      await recallTool(q => { query = q; }).execute(args);
      expect(query).toEqual(args);
    } else if (name === "writing__save") expect(args).toEqual(WritingSave.parse(args));
    else expect(capabilityFromTool(name)!.args.parse(args)).toEqual(args);
  }
});

test("scoped discovery offers one complete contract, includes direct tools, never invents authority", async () => {
  const available = tools.filter(t => !t.spec.name.startsWith("writing") && !t.spec.name.includes("approval"));
  const plan = skillPlan(available.map(t => t.spec), "新建一个项目，然后回顾上次读过的论文", false);
  expect(plan.selected.map(item => item.skill)).toEqual(["desk","read","recall"]);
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
    const plan = skillPlan(pool.map(t => t.spec), message, false);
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
  expect(independentProject("打开项目")).toBe(false);
  expect(independentProject("根据这篇论文新建一个项目")).toBe(false);
  expect(independentProject("我最近想研究一个问题，大语言模型的上下文窗口越来越长，但它真的能有效利用这么多信息吗？帮我新建一个项目，叫「长上下文与有效记忆」，我们准备从阅读几篇论文开始，最后尝试设计一个自己的验证实验。")).toBe(true);
});

test("negative display requests do not activate the UI catalog, even during creation", () => {
  const specs = [{ name: "ui__navigate", description: "Synthetic", input_schema: {} }];
  const shows = (message: string) => skillPlan(specs, message, false).direct.has("ui__navigate");
  expect(shows("请新建一个项目，名字是 Synthetic Stay，不要打开。")).toBe(false);
  expect(shows("新建项目，先别自动打开")).toBe(false);
  expect(shows("Create a project but don't open it.")).toBe(false);
  expect(shows("不要打开项目，请高亮这段")).toBe(true);
  expect(shows("打开我的书桌")).toBe(true);
});
