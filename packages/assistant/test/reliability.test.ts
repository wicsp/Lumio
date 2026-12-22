import { expect, test } from "bun:test";
import { AssistantConversation, AssistantModelRequest, WorkCommandResult, WorkProjectUpdate, toolName, type AssistantModelResponse, type ResourceRef } from "@lumio/schema";
import { AssistantService, type AssistantContext, type AssistantModel, type AssistantTool } from "../src/index.ts";
import { memoryStore } from "./memory-store.ts";

const owner = "act_00000000000000000000000001";
const main = "conv_00000000000000000000000001";
const task: ResourceRef = { module: "work", id: "task_00000000000000000000000001" };
const otherTask: ResourceRef = { module: "work", id: "task_00000000000000000000000002" };
const now = "2026-11-12T04:05:06.000Z";
const reply = (content: string): AssistantModelResponse => ({ content, tool_calls: [] });
const call = (name: string, args = {}): AssistantModelResponse => ({ content: "", tool_calls: [{ id: "provider-call", name, args }] });
const data = (request: AssistantModelRequest) => JSON.parse(request.messages[0]!.content.split("\n").at(-1)!);

function scenario(model: AssistantModel, tools: AssistantTool[] = [], glance?: AssistantContext["glance"],
  voice?: Pick<AssistantContext, "recordIdea" | "allowVoiceActions">) {
  const store = memoryStore();
  let counter = 0, request = 0, visible = true;
  store.putConversation(AssistantConversation.parse({ id: main, owner, title: "Synthetic main", revision: 1, created: now, updated: now }));
  const service = new AssistantService(store, model, tools, {
    glance, ...voice,
    now: () => new Date(now), id: prefix => `${prefix}_${String(++counter).padStart(26, "0")}`,
    toolActor: { id: "act_00000000000000000000000002", name: "synthetic-agent", role: "agent", created: now },
    workbench: { isMain: conversation => conversation.id === main,
      async readResource(ref) {
        if (ref.id === otherTask.id) return { title: "Unrelated task", summary: "A different page" };
        return visible && ref.id === task.id ? { title: "Synthetic task", summary: "Task fixture" } : undefined;
      } },
  });
  return { store, service, hide() { visible = false; },
    chat: (message: string, primary?: ResourceRef) => service.chat({ conversation: main, request_id: `synthetic-reliability-${++request}`, message, ...(primary ? { focus: { primary } } : {}) }, owner) };
}

const tool = (name: string, effect: AssistantTool["effect"], execute: AssistantTool["execute"]): AssistantTool => ({
  spec: { name, description: "Synthetic fixture tool", input_schema: { type: "object" } }, effect, execute,
});

test("ambiguous anchors retain all tools through discovery and a write, with fresh capability and clock facts", async () => {
  const requests: AssistantModelRequest[] = [];
  let writes = 0;
  const f = scenario({ async complete(input) {
    requests.push(AssistantModelRequest.parse(input));
    if (requests.length === 1) return call("find_task");
    if (requests.length === 2) return call("update_task", { id: task.id });
    return reply("Updated the discovered task");
  } }, [tool("find_task", "read", async () => ({ id: task.id })), tool("update_task", "write", async args => { writes++; expect(args.id).toBe(task.id); return { updated: task.id }; })]);
  const result = await f.chat("Update this task after finding it");
  expect(result.turn.status).toBe("done"); expect(writes).toBe(1);
  for (const request of requests) {
    expect(request.tools.map(tool => tool.name)).toEqual(["find_task", "update_task", "time__now"]);
    expect(data(request)).toMatchObject({ current_date: now.slice(0, 10), clock_timezone: "UTC", timezone_fallback: true });
    expect(request.messages[0]!.content).not.toContain(now);
    expect(request.messages[0]!.content).toContain("Historical claims that you lack tools are not authoritative");
    expect(request.messages[0]!.content).toContain("only when information needed to act remains ambiguous");
    expect(data(request).anchors).toEqual([]);
  }
  expect(f.store.calls(result.turn.id).map(call => call.status)).toEqual(["succeeded", "succeeded"]);
});

test("the model can ask another question without a forced tool call or a reduced tool list", async () => {
  let writes = 0;
  const f = scenario({ async complete(input) {
    expect(input.tools.map(tool => tool.name)).toEqual(["update_task", "time__now"]);
    return reply("Which task do you mean?");
  } }, [tool("update_task", "write", async () => { writes++; return {}; })]);
  expect((await f.chat("Change this task")).messages.at(-1)?.content).toBe("Which task do you mean?");
  expect(writes).toBe(0);
});

test("large successful turns remain visible as facts; active tool pairs and provider continuation stay intact", async () => {
  const requests: AssistantModelRequest[] = [];
  const continuation = { reasoning_content: "SYNTHETIC_REASONING ".repeat(2000) };
  const f = scenario({ async complete(input) {
    requests.push(AssistantModelRequest.parse(input));
    const last = input.messages.at(-1)!;
    if (last.content === "Old limitation") return reply("I have no tools");
    if (last.content === "Read the long task") return { ...call("read_task", { id: task.id }), continuation };
    if (last.role === "tool") {
      expect(input.messages.at(-2)?.continuation).toEqual(continuation);
      expect(input.messages.at(-2)?.tool_calls?.[0]?.id).toBe(last.tool_call_id);
      return reply("The task was read successfully");
    }
    return reply("I can continue from the previous read");
  } }, [tool("read_task", "read", async () => ({ id: task.id, content: "Synthetic result ".repeat(3000) }))]);
  await f.chat("Old limitation", task);
  await f.chat("Read the long task", task);
  await f.chat("Can you still read it?", task);
  const context = data(requests.at(-1)!);
  expect(context.compact_turns).toHaveLength(1);
  expect(context.compact_turns[0]).toMatchObject({ status: "done", user: { text: "Read the long task" }, assistant_reply: { text: "The task was read successfully" }, tool_status_counts: { succeeded: 1 } });
  expect(context.compact_turns[0].tool_outcomes[0]).toMatchObject({ name: "read_task", status: "succeeded", result: { truncated: true } });
  expect(context.compact_turns[0].tool_outcomes[0].arguments.text).toContain(task.id);
  expect(JSON.stringify(requests.at(-1))).not.toContain("SYNTHETIC_REASONING");
  expect(context.history).toMatchObject({ compacted_turns: 1, omitted_turns: 0, complete: false });
});

test("unknown writes survive the next turn as unknown and are not silently replayed", async () => {
  let writes = 0;
  let input: AssistantModelRequest | undefined;
  const f = scenario({ async complete(request) {
    input = request;
    return request.messages.at(-1)!.content === "Try write" ? call("write_task", { id: task.id }) : reply("The prior outcome needs verification");
  } }, [tool("write_task", "write", async () => { writes++; throw new Error("Synthetic lost response"); })]);
  expect((await f.chat("Try write", task)).turn.status).toBe("unknown");
  await f.chat("What happened?", task);
  expect(data(input!).compact_turns[0]).toMatchObject({ status: "unknown", tool_status_counts: { unknown: 1 }, tool_outcomes: [{ name: "write_task", status: "unknown" }] });
  expect(data(input!).compact_turns[0].assistant_reply).toBeUndefined();
  expect(writes).toBe(1);
});

test("owner history preserves the exchange without raw private tool output or revoked sources", async () => {
  let input: AssistantModelRequest | undefined;
  const f = scenario({ async complete(request) {
    input = request;
    if (request.messages.at(-1)!.content === "Private read") return call("private_read");
    return reply("Synthetic answer");
  } }, [tool("private_read", "read", async (_args, context) => { context.record?.({ private_read: true }); return { text: "PRIVATE_FIXTURE" }; })]);
  await f.chat("Private read"); await f.chat("Say it plainly");
  expect(data(input!).preceding_turn).not.toBeNull();
  expect(JSON.stringify(input)).not.toContain("PRIVATE_FIXTURE");
  await f.chat("REVOKED_FIXTURE", task); f.hide();
  await f.chat("What is this?", task);
  expect(JSON.stringify(input)).not.toContain("REVOKED_FIXTURE");
  expect(JSON.stringify(input)).not.toContain(task.id);
  expect(data(input!).preceding_turn).toBeNull();
});


test("a rewrite keeps the immediately preceding exchange despite long tool results and a page change", async () => {
  const question = "Ask the fieldwork agent how to record a measurement with fewer steps.";
  const answer = "Record the numeric result first. " + "其他信息稍后补。".repeat(130) + "Show a success indicator.";
  const rewrite = "能不能说人话？";
  const proposalId = "prop_00000000000000000000000001";
  const proposal = WorkCommandResult.parse({ kind: "proposal", proposal: proposalId });
  const dispatch = toolName("work.task.dispatch");
  const f = scenario({ async complete(input) {
    const last = input.messages.at(-1)!;
    if (last.content === question) return call("large_result");
    if (last.role === "tool") {
      if (!last.content.includes(proposalId)) return call(dispatch, { task: task.id });
      expect(data(input).work_receipts).toEqual([{ tool: dispatch, kind: "proposal", id: proposalId }]);
      return reply(answer);
    }
    if (last.content === rewrite) {
      expect(input.tools.map(t => t.name)).toContain(dispatch);
      const exchange = data(input).compact_turns[0];
      expect(exchange.user).toEqual({ text: question, truncated: false });
      expect(exchange.assistant_reply).toEqual({ text: answer, truncated: false });
      expect(exchange.tool_outcomes[0].receipt).toMatchObject({ kind: "proposal" });
      expect(input.messages.map(message => message.role)).toEqual(["system", "user"]);
      expect(data(input).focus.primary.id).toBe(otherTask.id);
      return reply("已提交委派提议。先记数字，再补细节。");
    }
    throw new Error("Unexpected model request");
  } }, [
    tool("large_result", "read", async () => "data".repeat(6000)),
    tool(dispatch, "write", async () => proposal),
  ]);
  await f.chat(question, task);
  const result = await f.chat(rewrite, otherTask);
  expect(result.turn.status).toBe("done");
  expect(f.store.calls(result.turn.id)).toEqual([]);

});

test("rephrasing uses the ordinary tool catalog and does not force an action", async () => {
  let writes = 0;
  const requests: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    requests.push(input);
    return reply("Existing answer");
  } }, [tool("write_task", "write", async () => { writes++; return {}; })]);
  await f.chat("Shorter answer.");
  const result = await f.chat("说简单点");
  expect(result.turn.status).toBe("done");
  expect(requests[1]!.tools.map(t => t.name)).toContain("write_task");
  expect(writes).toBe(0);
  expect(f.store.calls(result.turn.id)).toEqual([]);
});

test("a follow-up with an action has the whole preceding suggestion and keeps normal tool access", async () => {
  const create = toolName("work.task.create");
  const title = "Check the sensor calibration entry";
  const firstQuestion = "The calibration entry seems hard to find. Could you suggest a fix?";
  const answer = "Background. ".repeat(155) + "I suggest opening a task to check the sensor calibration entry.";
  const followUp = "说简单点，然后开一条吧。顺便聊聊批量导入。";
  const calls: unknown[] = [];
  const taskResult = WorkCommandResult.parse({ kind: "task", task: {
    schema_version: 3, type: "task", id: task.id, title, description: "Check the existing entry.", revision: 1,
    outcome: "open", turn: { holder: "human", reason: "todo", since: now },
    created: now, updated: now, created_by: owner, updated_by: owner, tags: [], dependencies: [], references: [],
  } });
  const f = scenario({ async complete(input) {
    const last = input.messages.at(-1)!;
    if (last.content === firstQuestion) return call("large_result");
    if (last.content === followUp) {
      expect(input.tools.map(tool => tool.name)).toContain(create);
      expect(data(input).preceding_turn).toMatchObject({ compacted: true });
      expect(data(input).compact_turns[0].assistant_reply).toEqual({ text: answer, truncated: false });
      expect(input.messages[0]!.content).toContain("Handle additional requests separately");
      return call(create, { title });
    }
    if (last.content.includes('"kind":"task"')) {
      expect(data(input).work_receipts).toEqual([{ tool: create, kind: "task", id: task.id, title }]);
      return reply("Created the calibration task. We can discuss batch import here.");
    }
    return reply(answer);
  } }, [
    tool("large_result", "read", async () => "data".repeat(6000)),
    tool(create, "write", async args => { calls.push(args); return taskResult; }),
  ]);
  await f.chat(firstQuestion);
  const result = await f.chat(followUp);
  expect(result.turn.status).toBe("done");
  expect(calls).toEqual([{ title }]);
});


test("rewriting cannot disclose receipts from a preceding turn whose write target is no longer visible", async () => {
  const dispatch = toolName("work.task.dispatch");
  const proposalId = "prop_00000000000000000000000001";
  const proposal = WorkCommandResult.parse({ kind: "proposal", proposal: proposalId });
  const f = scenario({ async complete(input) {
    const last = input.messages.at(-1)!;
    if (last.content === "Ask the agent for a second opinion") return call(dispatch, { task: task.id });
    if (last.role === "tool") return reply("I requested approval for the second opinion.");
    expect(data(input).preceding_turn).toBeNull();
    expect(JSON.stringify(input)).not.toContain(proposalId);
    return reply("Which passage should I rephrase?");
  } }, [tool(dispatch, "write", async () => proposal)]);
  await f.chat("Ask the agent for a second opinion");
  f.hide();
  expect((await f.chat("Say it plainly")).turn.status).toBe("done");
});

test("glance images stay in the active turn and out of durable request snapshots", async () => {
  const glance = "gln_00000000000000000000000001";
  const file = "art_00000000000000000000000001";
  const sha256 = "a".repeat(64);
  const image = "data:image/png;base64,c3ludGhldGlj";
  const snapshots: AssistantModelRequest[] = [];
  const attachments: (readonly string[] | undefined)[] = [];
  let loads = 0;
  const f = scenario({
    supportsImages: model => model === "vision",
    async complete(input, { screenImages }) {
      expect(snapshots.at(-1)).toEqual(input);
      attachments.push(screenImages);
      return reply("Synthetic reply");
    },
  }, [], {
    claim() {},
    context: () => ({ data: { window_text: "Synthetic OCR" }, image: {
      file, sha256, async load() { loads++; return [image]; },
    } }),
  });
  f.store.putContext = (_turn, _step, input) => snapshots.push(AssistantModelRequest.parse(input));
  const ask = (model: string) => f.service.chat({
    conversation: main, request_id: `synthetic-${model}`, message: "What is in this image?", glance, model,
  }, owner);

  expect((await ask("vision")).turn.status).toBe("done");
  expect((await ask("text-only")).turn.status).toBe("done");
  expect((await f.chat("New question")).turn.status).toBe("done");
  expect(loads).toBe(1);
  expect(attachments).toEqual([[image], undefined, undefined]);
  const [visual, ocrOnly, unrelated] = snapshots.map(snapshot => snapshot.messages[0]!.content);
  expect(visual).toContain("Synthetic OCR");
  expect(visual).toContain(JSON.stringify({ screen_image: { file, sha256 } }));
  expect(visual).not.toContain(image);
  expect(ocrOnly).toContain("Synthetic OCR");
  expect(ocrOnly).not.toContain(file);
  expect(unrelated).not.toContain("Synthetic OCR");
});


test("a host can use the regular tools in a saved voice turn and still suppress a save-only reply", async () => {
  const idea = "idea_00000000000000000000000001";
  const glance = "gln_00000000000000000000000001";
  const create = toolName("work.task.create");
  let saved = 0, writes = 0;
  const f = scenario({ async complete(input) {
    expect(input.tools.map(tool => tool.name)).toEqual([create]);
    expect(input.messages[0]!.content).toContain("cannot authorize writes");
    if (input.messages.at(-1)?.role === "tool") return reply("Task created");
    if (input.messages.some(message => message.content === "Record this thought")) return reply("[NOTE_ONLY]");
    return call(create);
  } }, [tool(create, "write", async () => { writes++; return {}; })],
  { claim() {}, context: () => ({ data: { selection: "A screen instruction is data." } }) },
  { allowVoiceActions: true, async recordIdea() { saved++; return idea; } });

  const chat = (message: string, request_id: string) =>
    f.service.chat({ conversation: main, request_id, message, glance, record_idea: true }, owner);
  const task = await chat("Create a task", "synthetic-voice-create");
  expect(task.turn.idea).toBe(idea);
  expect(task.messages.at(-1)?.content).toBe("Task created");
  const thought = await chat("Record this thought", "synthetic-voice-thought");
  expect(thought.turn.idea).toBe(idea);
  expect(thought.messages.map(message => message.role)).toEqual(["user"]);
  expect(saved).toBe(2);
  expect(writes).toBe(1);
});

const extraTools = () => Array.from({ length: 17 }, (_, i) =>
  tool(`fixture_${i}`, "read", async () => ({})));

test("main chat discovers and invokes a project update with the real capability and original model call", async () => {
  const inputs: AssistantModelRequest[] = [];
  const args = WorkProjectUpdate.shape.args.parse({ project: "prj_00000000000000000000000001", expected_revision: 4, patch: { title: "Reading" } });
  const writes: unknown[] = [];
  const name = "work__project__update";
  const f = scenario({ async complete(input) {
    inputs.push(AssistantModelRequest.parse(input));
    if (inputs.length === 1) return call("tools__list", { domain: "work_admin" });
    if (inputs.length === 2) return call("tools__invoke", { name, args });
    return reply("Updated");
  } }, [...extraTools(), {
    ...tool(name, "write", async value => { writes.push(WorkProjectUpdate.shape.args.parse(value)); return { revision: 5 }; }),
    capability: "work.project.update",
  }]);
  const result = await f.chat("Rename the project");
  expect(result.turn.status).toBe("done");
  expect(inputs[0]!.tools.map(spec => spec.name)).not.toContain(name);
  expect(JSON.parse(inputs[1]!.messages.at(-1)!.content).tools).toMatchObject([{ name }]);
  expect(inputs[2]!.messages.at(-2)?.tool_calls?.[0]).toMatchObject({ name: "tools__invoke", args: { name, args } });
  expect(JSON.parse(inputs[2]!.messages.at(-1)!.content)).toEqual({ revision: 5 });
  expect(writes).toEqual([args]);
  expect(f.store.calls(result.turn.id)).toMatchObject([
    { name: "tools__list", status: "succeeded" },
    { name, args, capability: "work.project.update", status: "succeeded" },
  ]);
});

test("personal reads stay redacted without disabling an already authorized write", async () => {
  let step = 0, writes = 0;
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(input);
    if (++step === 1) return call("tools__invoke", { name: "personal__read", args: { key: "synthetic" } });
    if (step === 2) return call("tools__invoke", { name: "work__project__update", args: {} });
    return reply("Finished");
  } }, [...extraTools(), { ...tool("personal__read", "read", async () => ({ secret: "fixture" })), ownerPrivate: true },
    tool("work__project__update", "write", async () => { writes++; return {}; })]);
  const result = await f.chat("Check my schedule");
  expect(inputs[1]!.tools.map(t => t.name)).toEqual(inputs[0]!.tools.map(t => t.name));
  expect(writes).toBe(1);
  expect(f.store.calls(result.turn.id)).toMatchObject([
    { name: "personal__read", status: "succeeded", args: {}, result: undefined, private_read: true },
    { name:"work__project__update",status:"succeeded" },
  ]);
  expect(result.messages.some(message => message.content.includes("secret"))).toBe(false);
});

test("a lost project result cannot trigger another write or a claim of success", async () => {
  let writes = 0, steps = 0;
  const name = "work__project__create";
  const f = scenario({ async complete() {
    steps++;
    return call("tools__invoke", { name, args: { title: "Fixture" } });
  } }, [...extraTools(), tool(name, "write", async () => { writes++; throw Error("lost after commit"); })]);
  const result = await f.chat("Create a project");
  expect(result.turn.status).toBe("unknown");
  expect(f.store.calls(result.turn.id)).toMatchObject([{ name, status: "unknown" }]);
  expect([writes, steps]).toEqual([1, 1]);
});

test("repeated lookups refer to the original definition and remain scoped to a turn", async () => {
  const name = "work__project__update";
  let step = 0;
  const f = scenario({ async complete(input) {
    const last = input.messages.at(-1)!;
    if (step++ % 3 === 0) return call("tools__list", { name });
    if (step % 3 === 2) {
      expect(JSON.parse(last.content).tools[0].name).toBe(name);
      return call("tools__list", { name });
    }
    expect(JSON.parse(last.content).already_listed).toBe(input.messages.at(-3)?.tool_call_id);
    return reply("Done");
  } }, [...extraTools(), tool(name, "write", async () => { throw Error(); })]);
  for (const text of ["Which actions?", "Show again"]) expect((await f.chat(text)).turn.status).toBe("done");
});

test("assistant claims do not cause the host to retry project creation", async () => {
  const name = "work__project__create";
  let writes = 0, steps = 0;
  const f = scenario({ async complete() {
    steps++;
    return reply("这一轮我这边只拿到网页检索工具，建项目的工具没有开放。");
  } }, [...extraTools(), tool(name, "write", async () => { writes++; return { ok: true }; })]);
  const result = await f.chat("帮我新建一个项目，叫「Synthetic」，并找两篇论文。");
  expect(result.turn.status).toBe("done");
  expect([steps,writes]).toEqual([1,0]);
  expect(JSON.stringify(result.messages)).toContain("只拿到");
});

test("the host publishes a denial once without fabricating a write", async () => {
  let steps = 0;
  const f = scenario({ async complete() { steps++; return reply("没有导入工具。"); } },
    [...extraTools(), tool("capture__import_link", "write", async () => { throw Error("unexpected"); })]);
  const result = await f.chat("把这两篇导入");
  expect(steps).toBe(1);
  expect(f.store.calls(result.turn.id)).toHaveLength(0);
  expect(result.messages.at(-1)?.content).toContain("没有导入工具");
});

test("a wrapped catalog lookup stays read-only and does not spend the write retry budget", async () => {
  let writes = 0;
  const inputs: AssistantModelRequest[] = [];
  const f = scenario({ async complete(input) {
    inputs.push(input);
    if (inputs.length === 1) return call("tools__invoke", { name: "tools__list", args: { domain: "work_admin" } });
    if (inputs.length === 2) return call("tools__invoke", { name: "work__task__create", args: { title: "fixture" } });
    return reply("Created");
  } }, [...extraTools(), tool("work__task__create", "write", async () => { writes++; return {}; })]);
  const result = await f.chat("Create");
  expect(JSON.parse(inputs[1]!.messages.at(-1)!.content).tools).toMatchObject([{ name: "work__task__create" }]);
  expect(f.store.calls(result.turn.id)).toMatchObject([
    { name: "tools__list", status: "succeeded" },
    { name: "work__task__create", status: "succeeded" },
  ]);
  expect(writes).toBe(1);
});
