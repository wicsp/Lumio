import { expect, test } from "bun:test";
import { AssistantConversation, AssistantModelRequest, type AssistantEvent, type AssistantModelResponse, type ResourceRef } from "@lumio/schema";
import { AssistantService, type AssistantContext, type AssistantModel, type AssistantTool } from "../src/index.ts";
import { memoryStore } from "./memory-store.ts";

const owner = "act_00000000000000000000000001", main = "conv_00000000000000000000000001";
const task: ResourceRef = { module: "work", id: "task_00000000000000000000000001" };
const note: ResourceRef = { module: "knowledge", id: "src_00000000000000000000000001" };
const other: ResourceRef = { module: "work", id: "task_00000000000000000000000002" };
const data = (input: AssistantModelRequest) => JSON.parse(input.messages[0]!.content.split("\n").at(-1)!);
const reply = (content: string): AssistantModelResponse => ({ content, tool_calls: [] });
const call = (name: string, args: Record<string, unknown>): AssistantModelResponse => ({ content: "", tool_calls: [{ id: "provider-fixture", name, args }] });

function scenario(model: AssistantModel) {
  const store = memoryStore(), events: AssistantEvent[] = [];
  let count = 0, requests = 0, clock = Date.parse("2026-11-12T16:00:00Z");
  const hidden = new Set<string>();
  const context: AssistantContext = {
    now: () => new Date(clock), id: prefix => `${prefix}_${String(++count).padStart(26, "0")}`,
    toolActor: { id: "act_00000000000000000000000002", name: "synthetic-assistant", role: "agent", created: new Date(clock).toISOString() },
    workbench: { isMain: conversation => conversation.id === main,
      async readResource(ref) { return hidden.has(ref.id) ? undefined : { title: ref.id === note.id ? "Synthetic education note" : "Synthetic task", summary: "Public fixture" }; } },
  };
  const tools: AssistantTool[] = [
    { spec: { name: "web__search", description: "Synthetic search", input_schema: {} }, effect: "read", async execute() { return { result: "WEB_FIXTURE" }; } },
    { spec: { name: "knowledge__note__show", description: "Synthetic read", input_schema: {} }, effect: "read", async execute() { return { note: { id: note.id }, body: "SYNTHETIC_EDUCATION_DECISION" }; } },
    { spec: { name: "ui__navigate", description: "Synthetic navigation", input_schema: {} }, effect: "read", async execute(args) {
      const target = args.target as ResourceRef;
      if (hidden.has(target.id)) throw Object.assign(new Error("Synthetic denial"), { code: "FORBIDDEN" });
      return { displayed: true };
    } },
  ];
  store.putConversation(AssistantConversation.parse({ id: main, owner, title: "Synthetic main", revision: 1, created: context.now().toISOString(), updated: context.now().toISOString() }));
  let service = new AssistantService(store, model, tools, context);
  return { store, events, hidden, context, advance(ms: number) { clock += ms; },
    restart() { service = new AssistantService(store, model, tools, context); },
    async chat(message: string, primary: ResourceRef = task, selected: ResourceRef[] = [], scene?: unknown) {
      clock += 1000;
      return service.chat({ conversation: main, request_id: `synthetic-topic-${++requests}`, message, focus: { section: primary.module === "knowledge" ? "knowledge" : "work", primary, selected, scene } }, owner, { event: event => events.push(event) });
    },
  };
}

test("an old discussion read from an unrelated page is recalled and re-anchored in the same turn, surviving restart", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    const last = input.messages.at(-1)!;
    if (last.content === "聊聊教育") return call("knowledge__note__show", { ref: "synthetic-education-title" });
    if (last.content === "继续刚刚那个教育话题") {
      expect(data(input).recall).toBeUndefined();
      return call("history__recall", { query:"教育" });
    }
    if (last.role === "tool" && !JSON.parse(last.content).displayed && data(input).recall) {
      expect(data(input).recall.entries[0].question).toBe("聊聊教育");
      return call("ui__navigate", { section: "knowledge", target: note });
    }
    if (last.role === "tool" && JSON.parse(last.content).displayed) {
      expect(data(input).anchors.map((entry: { ref: ResourceRef }) => entry.ref.id)).toEqual([note.id]);
      expect(input.messages.some(message => message.role === "tool" && message.content.includes("SYNTHETIC_EDUCATION_DECISION"))).toBe(true);
      expect(data(input).display_requests).toEqual([{ target: note, browser_confirmation: "unavailable" }]);
      expect(data(input).focus.primary.id).toBe(other.id);
      return reply("Continuing the education decision");
    }
    return reply("Synthetic discussion");
  } });
  await f.chat("聊聊教育");
  for (let index = 0; index < 20; index++) await f.chat(`Unrelated round ${index}`, { ...other, id: `task_${String(index + 2).padStart(26, "0")}` });
  f.restart();
  const restored = await f.chat("继续刚刚那个教育话题", other);
  expect(restored.turn.status).toBe("done");
  expect(f.store.messageAnchors(main).get(restored.messages.at(-1)!.id)).toEqual([note]);
  expect(f.events.filter(event => event.type === "topic").at(-1)).toMatchObject({ anchors: [note] });
  f.restart(); await f.chat("Continue that decision", other);
  expect(data(inputs.at(-1)!).anchors.map((entry: { ref: ResourceRef }) => entry.ref.id)).toEqual([note.id]);
});

test("focus snapshots distinguish switching away, returning and unchanged focus without claiming a live navigation outcome", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) { inputs.push(input); return reply("Synthetic current page answer"); } });
  await f.chat("Current task", task); await f.chat("Current task", other); await f.chat("Current task", task); await f.chat("Current task", task);
  expect(inputs.map(input => data(input).focus_observation.change)).toEqual(["first_observation", "changed", "changed", "unchanged"]);
  expect(data(inputs[2]!).focus_observation).toMatchObject({ live: false, source: "client_message_snapshot", previous: { focus: { primary: other } } });
  expect(data(inputs[2]!).focus.primary).toEqual(task);
  expect(inputs[2]!.messages[0]!.content).toContain("not evidence that your earlier answer was wrong");
  expect(inputs[2]!.messages[0]!.content).toContain("Never replay an old navigation");
  expect(f.store.turns().flatMap(turn => f.store.calls(turn.id))).toEqual([]);
});

test("revoked discussion sources never reappear through catalog excerpts or inferred read references", async () => {
  let latest: AssistantModelRequest | undefined;
  const f = scenario({ async complete(input) {
    latest = input;
    return input.messages.at(-1)!.content === "Discuss education" ? call("knowledge__note__show", { ref: note.id }) : reply("Private-source-sensitive discussion");
  } });
  await f.chat("Discuss education", task); f.hidden.add(note.id);
  await f.chat("Return to earlier topic", task);
  const content = JSON.stringify(latest);
  expect(content).not.toContain("Private-source-sensitive discussion");
  expect(content).not.toContain("SYNTHETIC_EDUCATION_DECISION");
  expect(content).not.toContain(note.id);
});

test("failed navigation does not change or persist the active topic", async () => {
  let latest: AssistantModelRequest | undefined;
  const f = scenario({ async complete(input) {
    latest = input;
    return input.messages.at(-1)!.content === "Open unavailable resource" ? call("ui__navigate", { section: "knowledge", target: note }) : reply("Could not open the resource");
  } });
  f.hidden.add(note.id);
  const result = await f.chat("Open unavailable resource");
  expect(data(latest!).anchors.map((entry: { ref: ResourceRef }) => entry.ref.id)).toEqual([task.id]);
  expect(data(latest!).display_requests).toEqual([]);
  expect(f.store.messageAnchors(main).get(result.messages.at(-1)!.id)).toEqual([task]);
});

test("right reference is authorized separately without replacing the current paper", async () => {
  const reference = { ...note, label: "Right reference" };
  const inputs: AssistantModelRequest[] = [];
  const run = scenario({ async complete(input) { inputs.push(input); return reply("Done"); } });
  await run.chat("Explain this", task, [reference]);
  expect(data(inputs[0]!).desk_index.right_reference).toEqual(note);
  expect(data(inputs[0]!).anchors.map((a: { ref: ResourceRef }) => a.ref)).toEqual([task]);
  await run.chat("Compare with the right paper", task, [reference]);
  expect(data(inputs[1]!).anchors.map((a: { ref: ResourceRef }) => a.ref)).toEqual([task]);
  run.hidden.add(note.id);
  await run.chat("Explain this", other, [reference]);
  expect(data(inputs[2]!).desk_index?.right_reference).toBeUndefined();
});

test("model requests pin the send-time desk across tools and recheck right-pane visibility", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(input);
    f.hidden.add(note.id);
    return inputs.length < 3 ? call("knowledge__note__show", { ref: task.id }) : reply("done");
  } });
  f.context.workbench!.deskContext = async (_owner, _agent, _signal, _scope, focus, pinned) => {
    const now = pinned ?? { desk: inputs.length ? "wrong-desk" : focus!.scene!.desk, revision: 1 };
    return { pinned: now, desk_index: now };
  };
  const scene = { desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(),
    viewport: "main excerpt", right: note, right_viewport: "right excerpt", displayed: [] };
  await f.chat("看看这里", task, [], scene);
  expect(inputs).toHaveLength(3);
  expect(data(inputs[0]!).focus.scene.right_viewport).toBe("right excerpt");
  for (const input of inputs.slice(1)) {
    expect(data(input).desk_index.desk).toBe("free");
    expect(data(input).focus.scene.viewport).toBe("main excerpt");
    expect(data(input).focus.selection_text).toBeUndefined();
    expect(input.messages[0]!.content).not.toContain("right excerpt");
  }
});

test("local yesterday recalls the ordered exchange across a topic switch without changing the UI", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(input);
    if (inputs.length === 1) return reply("1. 全文\n2. 层级检索");
    if (input.messages.at(-1)?.content === "昨天第二种方法呢？") return call("history__recall",{day:"2026-11-13"});
    if (input.messages.at(-1)?.content === "再核实原话") return call("history__recall", { query: "检索", resource: note.id });
    return reply("done");
  } });
  const scene = () => ({ desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(), displayed: [] });
  await f.chat("比较检索方案", note, [], scene());
  f.advance(23 * 3600_000);
  for (let i = 0; i < 6; i++) await f.chat("其他话题", task, [], scene());
  f.advance(2 * 3600_000);
  f.restart();
  await f.chat("昨天第二种方法呢？", task, [], scene());
  const recalled = data(inputs.at(-1)!).recall;
  expect(recalled.day).toBe("2026-11-13");
  expect(recalled.entries[0]).toMatchObject({ question: "比较检索方案", reply: "1. 全文\n2. 层级检索", reasons: ["date"] });
  expect(data(inputs.at(-1)!).focus.primary.id).toBe(task.id);
  await f.chat("再核实原话", task, [], scene());
  expect(data(inputs.at(-1)!).recall.entries[0].reply).toContain("层级检索");
  f.hidden.add(note.id);
  await f.chat("再核实原话", task, [], scene());
  expect(data(inputs.at(-1)!).recall.entries).toEqual([]);
  expect(f.store.turns().flatMap(t => f.store.calls(t.id)).map(c => c.name)).toEqual(["history__recall", "history__recall", "history__recall"]);
});

test("a right-paper answer cannot leak into history after revocation even when the primary topic stays visible", async () => {
  const requests: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) { requests.push(input); return reply("detail-from-the-reference"); } });
  const scene = { desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(),
    right: note, right_viewport: "private-after-turn", displayed: [] };
  await f.chat("a question", task, [], scene);
  f.hidden.add(note.id);
  await f.chat("继续之前的讨论", task);
  expect(JSON.stringify(requests.at(-1))).not.toContain("private-after-turn");
  expect(JSON.stringify(requests.at(-1))).not.toContain("detail-from-the-reference");
});

test("creation and recall wording preserve the same structural focus, memory scope and authorized notices", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) { inputs.push(input); return reply("Synthetic answer"); } });
  const selections: string[][] = [];
  f.context.workbench!.pendingNotices = async () => [{ ref: task, summary: "active notice" }, { ref: other, summary: "foreign notice" }];
  f.context.workbench!.organizedNotes = async (_scope, _agent, ids) => { selections.push(ids); return []; };
  for (let i = 0; i < 12; i++) await f.chat("old subject " + i, { ...task, id: "task_" + String(i+5).padStart(26,"0") });
  await f.chat("open task", task);
  expect(data(inputs.at(-1)!).notices.map((n: {summary: string}) => n.summary)).toEqual(["active notice"]);
  const result = await f.chat("帮我新建一个项目，叫「合成实验」，准备读几篇论文。", task);
  expect(result.turn.status).toBe("done");
  const request = inputs.at(-1)!;
  expect(data(request).focus.primary.id).toBe(task.id);
  expect(selections.at(-1)).toContain(task.id);
  expect(JSON.parse(f.store.receipt(owner, result.turn.request_id)!.input).focus.primary.id).toBe(task.id);
  for (const message of ["回顾上次聊过的海藻繁殖", "有哪些未读通知"]) {
    await f.chat(message, task);
    expect(data(inputs.at(-1)!).recall).toBeUndefined();
    expect(data(inputs.at(-1)!).notices).toHaveLength(1);
  }
  await f.chat("帮我新建项目，研究上下文的长度", note, [note, other]);
  expect(data(inputs.at(-1)!).focus.primary.id).toBe(note.id);
  await f.chat("根据当前页面新建一个项目", task);
  expect(data(inputs.at(-1)!).focus.primary.id).toBe(task.id);
});

test("the recommendation resolver rechecks visibility on every use and never skips a revoked reply", async () => {
  const f = scenario({ async complete() { return reply("Synthetic recommendation"); } });
  await f.chat("older", other);
  await f.chat("recommend", task);
  let resolve: (() => Promise<string | undefined>) | undefined;
  f.context.toolsForTurn = (_input, _scope, previous) => { resolve = previous; return []; };
  await f.chat("把这两篇导入", other);
  expect(await resolve!()).toBe("Synthetic recommendation");
  f.hidden.add(task.id);
  expect(await resolve!()).toBeUndefined();
});

test("ordinary questions use local date, retained desk context, and an append-only search step", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    const last = input.messages.at(-1)!;
    if (last.content === "GPU 任务怎么用？") return call("knowledge__note__show", { ref: note.id });
    if (last.content === "今天深圳天气怎么样？") {
      f.advance(3600_000);
      return call("web__search", { query: "深圳天气" });
    }
    return reply(last.role === "tool" && last.content.includes("WEB_FIXTURE") ? "深圳晴" : "done");
  } });
  const scene = () => ({ desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(),
    viewport: "PASSIVE_FIXTURE", displayed: [] });
  f.context.workbench!.deskContext = async () => ({ desk_brief: "DESK_FIXTURE" });
  await f.chat("GPU 任务怎么用？", note, [note], scene());
  const original = scene();
  const result = await f.chat("今天深圳天气怎么样？", note, [note], original);
  expect(result.turn.status).toBe("done");
  const [first, next] = inputs.slice(-2) as [AssistantModelRequest, AssistantModelRequest];
  expect(first.messages.map(m => m.role)).toEqual(["system", "user"]);
  expect(data(first)).toMatchObject({ current_date: "2026-11-13", clock_timezone: "Asia/Singapore" });
  expect(data(first).recall).toBeUndefined();
  expect(data(first).skill_plan.selected).toEqual([]);
  expect(first.tools.map(t => t.name)).toContain("web__search");
  expect(data(first).focus.primary.id).toBe(note.id);
  expect(data(first).desk_brief).toBe("DESK_FIXTURE");
  expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
  expect(next.tools).toEqual(first.tools);
  expect(JSON.parse(f.store.receipt(owner, result.turn.request_id)!.input).focus.scene).toEqual(original);
  await f.chat("那明天呢？", note, [note], scene());
  expect(JSON.stringify(inputs.at(-1))).toContain("深圳晴");
  expect(JSON.stringify(inputs.at(-1))).not.toContain("WEB_FIXTURE");
  await f.chat("今天我们聊过什么？", note, [note], scene());
  expect(data(inputs.at(-1)!).recall).toBeUndefined();
});

test("a clock lookup is live while relative reminders use the original utterance time", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    if (input.messages.at(-1)?.content === "现在几点？") {
      f.advance(20_000);
      return call("time__now", {});
    }
    return reply("done");
  } });
  await f.chat("现在几点？");
  expect(inputs[0]!.tools.map(t => t.name)).toContain("time__now");
  expect(inputs[1]!.messages.at(-1)?.content).toContain("2026-11-12T16:00:21.000Z");
  await f.chat("20 分钟后提醒我休息");
  expect(data(inputs.at(-1)!).sent_at_utc).toBeUndefined();
  expect(JSON.parse(inputs[1]!.messages.at(-1)!.content).sent_at_utc).toBe("2026-11-12T16:00:01.000Z");
});

test("free text never changes the initial protocol, scene, date or retrieval plan", async () => {
  let baseline: unknown;
  for (const message of ["昨天深圳天气怎么样", "今天我们聊过什么？", "What is the weather today?", "说简单点", "记为猜想", "不要导入", "新建项目", "前两篇啊", "Synthetic task"]) {
    const inputs: AssistantModelRequest[] = [];
    const f = scenario({ async complete(input) { inputs.push(input); return reply("done"); } });
    f.context.skillMode = "stable";
    const scene = { desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(), displayed: [] };
    await f.chat(message, note, [note], scene);
    const request = inputs[0]!;
    expect(request.messages.at(-1)?.content).toBe(message);
    expect(data(request).recall).toBeUndefined();
    expect(data(request).focus.primary.id).toBe(note.id);
    expect(data(request).focus.scene.captured_at).toBeUndefined();
    const common = { tools:request.tools, messages:request.messages.slice(0,-1) };
    baseline ??= common;
    expect(baseline).toEqual(common);
  }
});

test("a tool step crossing midnight keeps the date until the next utterance", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(input);
    if (inputs.length === 1) {
      f.advance(60_000);
      return call("web__search", { query: "weather" });
    }
    return reply("done");
  } });
  f.advance(86400_000 - 30_000);
  const scene = () => ({ desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(), displayed: [] });
  await f.chat("今天深圳天气怎么样", note, [], scene());
  await f.chat("今天深圳天气怎么样", note, [], scene());
  expect(inputs.map(i => data(i).current_date)).toEqual(["2026-11-13","2026-11-13","2026-11-14"]);
  expect(inputs[1]!.messages[0]).toEqual(inputs[0]!.messages[0]!);
});

const fixedNames = ["web__search","history__recall","skill__load","tools__list","tools__invoke"];
const prefix = (input: AssistantModelRequest) => input.messages[0]!.content.split("\n").slice(0, -1).join("\n");

test("discovery leaves room for a final answer grounded in the actual tool results", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(input);
    if (inputs.length === 1) return call("skill__load", { skill: "desk" });
    if (inputs.length === 2) return call("tools__invoke", { name: "knowledge__note__show", args: { ref: note.id } });
    if (input.tools.length) return call("tools__list", { domain: "other" });
    return reply("I found the note. It is not on the desk yet.");
  } });
  f.context.maxSteps = 4;
  f.context.skillMode = "stable";
  const result = await f.chat("Resume this topic");
  expect(result.turn.status).toBe("done");
  expect(result.messages.at(-1)?.content).toContain("not on the desk yet");
  expect(inputs).toHaveLength(4);
  expect(inputs[2]!.tools).toEqual(inputs[0]!.tools);
  expect(prefix(inputs[2]!)).toEqual(prefix(inputs[0]!));
  expect(data(inputs[2]!).tool_rounds_remaining).toBe(1);
  expect(inputs[3]!.tools).toEqual([]);
  expect(inputs[3]!.messages[0]!.content).toContain("No more tools");
  expect(JSON.stringify(inputs[3]!.messages)).toContain("SYNTHETIC_EDUCATION_DECISION");
  expect(f.store.calls(result.turn.id)).toHaveLength(3);
});

test("a model ignoring the final answer instruction cannot execute another action", async () => {
  let requests = 0;
  const f = scenario({ async complete(input) {
    if (++requests === 1) return call("skill__load", { skill: "desk" });
    expect(input.tools).toEqual([]);
    return call("ui__navigate", { target: note });
  } });
  f.context.maxSteps = 2;
  f.context.skillMode = "stable";
  const result = await f.chat("Resume");
  expect(result.turn.status).toBe("failed");
  expect(requests).toBe(2);
  expect(f.store.calls(result.turn.id).map(c => c.name)).toEqual(["skill__load"]);
});

test("stable protocol keeps schemas and instructions fixed from first use to desk, clock and daily recall", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    const last = input.messages.at(-1)!;
    if (last.content === "读这篇论文") return call("skill__load", { skill: "read" });
    if (last.content === "现在几点？") return call("tools__invoke", { name: "time__now", args: {} });
    return reply("done");
  } });
  f.context.skillMode = "stable";
  const scene = () => ({ desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(), displayed: [] });
  for (const text of ["今天深圳天气怎么样？","明天呢","今天我们聊过什么？","读这篇论文","现在几点？","新建项目","把这两篇导入"]) {
    expect((await f.chat(text, note, [note], scene())).turn.status).toBe("done");
  }
  expect(inputs[0]!.tools.map(t => t.name)).toEqual(fixedNames);
  for (const input of inputs) {
    expect(input.tools).toEqual(inputs[0]!.tools);
    expect(prefix(input)).toBe(prefix(inputs[0]!));
    expect(prefix(input)).not.toContain("Label each paper");
  }
  expect(inputs[4]!.messages.at(-1)!.content).toContain("Label each paper");
  expect(inputs[6]!.messages.at(-1)!.content).toContain("now_utc");
  expect(inputs[4]!.messages[0]).toEqual(inputs[3]!.messages[0]!);
});

test("explicit daily recall covers older questions, preserves parallel results and rechecks visibility", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    if (input.messages.at(-1)!.content === "今天我们聊过什么？") return { content: "", tool_calls:
      ["algae", "starfruit", "outside"].map((query,i) => ({ name:"history__recall", args:{query,day:"2026-11-14"}, id:"parallel-"+i })) };
    if (input.messages.at(-1)!.role === "tool" && input.messages.at(-2)!.role === "tool") {
      f.hidden.add(note.id);
      return call("history__recall", { day: "2026-11-14" });
    }
    return reply("fixture");
  } });
  f.context.skillMode = "stable";
  f.context.workbench!.deskContext = async () => ({ desk_brief: "PASSIVE_DESK" });
  const scene = () => ({ desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(), displayed: [] });
  await f.chat("outside", task, [], scene());
  f.advance(86400_000);
  await f.chat("algae", note, [], scene());
  await f.chat("starfruit", task, [], scene());
  for (let i = 0; i < 5; i++) await f.chat("later " + i, task, [], scene());
  const result = await f.chat("今天我们聊过什么？", task, [], scene());
  expect(result.turn.status).toBe("done");
  const [start, parallel, final] = inputs.slice(-3) as [AssistantModelRequest, AssistantModelRequest, AssistantModelRequest];
  expect(data(start).recall).toBeUndefined();
  expect(parallel.messages[0]).toEqual(start.messages[0]!);
  const evidence = (input: AssistantModelRequest) => input.messages.filter(m => m.role === "tool").map(m =>
    JSON.parse(m.content).entries.map((e:{question:string}) => e.question));
  expect(evidence(parallel)).toEqual([["algae"],["starfruit"],[]]);
  expect(evidence(final).slice(0,3)).toEqual([[],["starfruit"],[]]);
  expect(evidence(final)[3]).toHaveLength(6);
  expect(evidence(final)[3]).not.toContain("outside");
  expect(JSON.stringify(result.messages.filter(m => m.role === "tool"))).not.toContain("starfruit");
});

test("daily indices page chronologically and preserve incomplete attempts without drafts", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    const last = input.messages.at(-1)!;
    if (last.content === "attempt") throw Error("synthetic interruption");
    if (last.content === "今天我们聊过什么？") return call("history__recall", { day:"2026-11-13" });
    if (last.role === "tool" && JSON.parse(last.content).next_page === 1) return call("history__recall", { day:"2026-11-13", page:1 });
    return reply("done");
  } });
  f.context.skillMode = "stable";
  f.context.contextWindow = 8192;
  const scene = { desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(), displayed: [] };
  await f.chat("attempt", task, [], scene);
  for (let i = 1; i <= 9; i++) await f.chat("entry "+i, task, [], scene);
  await f.chat("今天我们聊过什么？", task, [], scene);
  const index = JSON.parse(inputs.at(-2)!.messages.at(-1)!.content);
  expect(index.next_page).toBe(1);
  expect(index.entries[0]).toMatchObject({ question:"attempt", status:"failed" });
  expect(index.entries[0].reply).toBeUndefined();
  const next = JSON.parse(inputs.at(-1)!.messages.at(-1)!.content);
  expect(next.entries.map((e:{question:string}) => e.question)).toEqual(["entry 8","entry 9"]);
  expect(next.next_page).toBeUndefined();
});

test("standalone wording recall finds failed user text by topic and ID without drafts", async () => {
  const inputs: AssistantModelRequest[] = [];
  const original = "我想研究蓝藻的长期记忆";
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    const last = input.messages.at(-1)!;
    if (last.content === original) throw Error("fixture interruption");
    if (last.content.includes("我的原话")) return call("history__recall",{query:"蓝藻"});
    if (last.role === "tool" && input.messages.filter(m => m.role === "tool").length === 1) {
      const entry = JSON.parse(last.content).entries[0];
      return call("history__recall", { message: entry.first_message });
    }
    return reply("fixture");
  } });
  f.context.skillMode = "stable";
  f.context.workbench!.deskContext = async () => ({ desk_brief: "UNRELATED_DESK" });
  await f.chat(original, task);
  await f.chat("unrelated message", note);
  await f.chat("我之前为什么想研究蓝藻的长期记忆？当时我的原话是什么？", note);
  for (const input of inputs.slice(-2)) {
    expect(JSON.stringify(input)).not.toContain("fixture interruption");
    expect(data(input).recall).toBeUndefined();
  }
  const lookup = JSON.parse(inputs.at(-1)!.messages.at(-1)!.content);
  expect(lookup.entries).toHaveLength(1);
  expect(lookup.entries[0]).toMatchObject({ status: "failed", question: original });
  expect(lookup.entries[0].reply).toBeUndefined();
});

test("a day index is only appended on demand", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    if (input.messages.at(-1)!.content === "今天我们聊过什么？")
      return call("history__recall", { day:"2026-11-13" });
    return reply("done");
  } });
  f.context.skillMode = "stable";
  const scene = { desk: "free", revision: 1, timezone: "Asia/Singapore", captured_at: f.context.now().toISOString(), displayed: [] };
  await f.chat("synthetic item", task, [], scene);
  await f.chat("今天我们聊过什么？", task, [], scene);
  expect(data(inputs.at(-2)!).recall).toBeUndefined();
  expect(JSON.parse(inputs.at(-1)!.messages.at(-1)!.content).entries).toMatchObject([{question:"synthetic item"}]);
});

test("context trims unchanged focus and delivers a new job once, retaining explicit recall beyond the window", async () => {
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({async complete(input) {
    inputs.push(input);
    if (input.messages.at(-1)?.content === "lookup") return call("history__recall", {query:"ORIGINAL_FIXTURE"});
    return reply("ok");
  }});
  await f.chat("ORIGINAL_FIXTURE");
  const created = new Date(f.context.now().getTime() + 500).toISOString();
  const job = "job_00000000000000000000000001";
  f.context.utterances = () => [{id:job, job, request_id:"synthetic-topic-1", created, content:"NEW_FIXTURE"}];
  f.context.workReplies = () => [{job, task:task.id, request_id:"synthetic-topic-1", round:1,
    title:"fixture", status:"done", finished:created, summary:"DUPLICATE_FIXTURE"}];
  await f.chat("second");
  expect(data(inputs.at(-1)!).focus_observation.previous).toBeUndefined();
  expect(data(inputs.at(-1)!).recent_lumio_followups[0].content).toBe("NEW_FIXTURE");
  expect(JSON.stringify(inputs.at(-1))).not.toContain("DUPLICATE_FIXTURE");
  for (let i=0; i<34; i++) await f.chat("later " + i);
  expect(JSON.stringify(inputs.at(-1))).not.toContain("NEW_FIXTURE");
  expect(JSON.stringify(inputs.at(-1))).not.toContain("ORIGINAL_FIXTURE");
  await f.chat("lookup");
  expect(JSON.stringify(inputs.at(-1))).toContain("ORIGINAL_FIXTURE");
});
