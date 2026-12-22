import { mergeRequest, passages } from "../src/reading-evidence.ts";
import { Jobs } from "../src/jobs.ts";
import { Readings, checkedReport } from "../src/readings.ts";
import { ReadingFeed, ReadingUpdate, ReadingWork, type ReadingAPI, ReadingList, ReadingReceipt } from "@lumio/schema";
import { expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantModel, AssistantTool } from "@lumio/assistant";
import { newId } from "@lumio/foundation";
import {
  ForegroundBinding, ForegroundUpdate, AIConnection, AIProfile, ApiError, AssistantChatRequest, AssistantChatResult, AssistantConversation, AssistantEvent,
  CAPABILITIES, NativeMCPRequest, NativeMCPResult, NativeRuntimeCommand, NativeRuntimeMessage, ResourceRef, ResourceSummary,
  AssistantEvaluation, WorkbenchReceipt, WORKBENCH_TOOLS, WorkCommandResult, WorkbenchSearchResult, toolName,
  type AssistantModelRequest, type AssistantModelResponse,
} from "@lumio/schema";
import { authorize } from "../src/authorize.ts";
import { readConfig } from "../src/config.ts";
import { startHub } from "../src/server.ts";

const publicRef = ResourceRef.parse({ module: "knowledge", id: "pap_00000000000000000000000001" });
const privateRef = ResourceRef.parse({ module: "knowledge", id: "ast_00000000000000000000000007" });
const missingRef = ResourceRef.parse({ module: "knowledge", id: "pap_00000000000000000000000009" });
const actionNames = WORKBENCH_TOOLS.map(toolName);
const tool = (name: string, args: Record<string, unknown> = {}) => ({ id: randomUUID(), name: toolName(name), args });
const call = (...tool_calls: AssistantModelResponse["tool_calls"]): AssistantModelResponse => ({ content: "", tool_calls });
const done = { content: "Synthetic reply.", tool_calls: [] };

async function fixture(model?: AssistantModel, options: { authorize?: typeof authorize; assistantTools?: AssistantTool[] } = {}, readingEndpoints: ReadingAPI[] = []) {
  const root = await mkdtemp(join(tmpdir(), "lumio-a1-4-")), vault = join(root, "vault");
  await cp(new URL("../../../fixtures/query-vault", import.meta.url), vault, { recursive: true });
  const hub = await startHub({ ...readConfig({ HOME: root, LUMIO_STATE_DIR: join(root, "state"), LUMIO_VAULT: vault }),
    port: 0, readingEndpoints, localRuntime: "server" }, { ...options, assistantModel: model, log() {} });
  const credential = (name: string, role: "human" | "agent" | "runtime" = "human") => {
    const actor = hub.store.createActor(name, role);
    return { actor, token: hub.store.createToken(name, name) };
  };
  const owner = credential("owner");
  const api = (path: string, body?: unknown, token = owner.token, stream = false) => fetch(new URL(path, hub.server.url), {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(stream ? { Accept: "application/x-ndjson" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const seed = (actor = owner.actor, main = true) => {
    const now = new Date(), time = now.toISOString();
    const id = newId("conv", now, randomBytes);
    hub.modules.assistantStore.putConversation(AssistantConversation.parse({ id, owner: actor.id, title: "Synthetic chat", revision: 1,
      created: time, updated: time }));
    if (main) hub.modules.assistantMain.bindMain(actor.id, id);
    return id;
  };
  const chat = (conversation: string, input: Partial<AssistantChatRequest> = {}, stream = true, token = owner.token) =>
    api("/v2/assistant/chat", AssistantChatRequest.parse({ request_id: randomUUID(), message: "Display the requested workbench items.", conversation, ...input }), token, stream);
  return { hub, owner, credential, api, seed, chat, close: async () => { await hub.stop(); await rm(root, { recursive: true, force: true }); } };
}

async function stream(response: Response): Promise<AssistantEvent[]> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toStartWith("application/x-ndjson");
  return (await response.text()).trim().split("\n").map(line => AssistantEvent.parse(JSON.parse(line)));
}

const ui = (events: AssistantEvent[]) => events.filter(event => event.type === "ui");
const failed = (events: AssistantEvent[]) => events.flatMap(event =>
  event.type === "tool" && event.tool.status === "failed" ? [event.tool.result] : []);

test("background reading is scoped, versioned and delivered only on a matching Job result", async () => {
  const args = { sources: [publicRef.id], notify: true, question: "Compare synthetic evidence" };
  let requested = false;
  const f = await fixture({ async complete() {
    if (requested) return done;
    requested = true;
    return call(...[1,2].map(() => ({id:randomUUID(),name:"tools__invoke",args:{name:"reading__start",args}})));
  } });
  try {
    const { ai, capabilities } = f.hub.modules;
    const owner = f.owner.actor.id;
    const connection = ai.connection(owner, {name:"Test", host:"hub", kind:"openai-compatible", base_url:"https://models.example/v1"});
    const profile = ai.profile(owner, {name:"Reader", connection:connection.id, engine:"lumio", model:"synthetic"});
    const main = f.seed();
    const runtime = f.credential("server","runtime");
    const other = f.credential("other");
    f.hub.store.registerRuntime(runtime.actor.id, {protocol_version:2, name:"server", tags:[], engines:[], max_concurrent:1, features:["reading"]},new Date());
    let body = "Original evidence for a test.";
    const execute = capabilities.execute.bind(capabilities);
    spyOn(capabilities, "execute").mockImplementation(async (...params) => {
      if (params[0] !== "knowledge.original.show") return execute(...params);
      expect(params[2].actor.role).toBe("agent");
      return { result: { note: {id:publicRef.id,type:"paper",title:"Test",path:"test.md"}, path:"test.original.md",
        frontmatter:{of:publicRef.id, captured:new Date().toISOString(), extractor:"fixture@1",sha256:"a".repeat(64)},body } };
    });
    const selected = ai.model(owner, profile.id);
    spyOn(ai,"model").mockReturnValue(selected);
    spyOn(ai,"defaultAssistantProfile").mockReturnValue(profile.id);
    let runs = 0;
    spyOn(selected.model,"complete").mockImplementation(async input => {
      expect(input.tools).toHaveLength(0);
      runs++;
      return {content:JSON.stringify({answer:"Synthetic [1]", evidence:[{source:publicRef.id,quote:body}]}),tool_calls:[]};
    });
    const list = async () => ReadingList.parse(await (await f.api("/v2/assistant/readings")).json());
    const start = async () => {
      requested = false;
      const events = await stream(await f.chat(main));
      const items = await list();
      expect(items, JSON.stringify(events.slice(-3))).not.toHaveLength(0);
      return items[0]!;
    };
    const desks = f.hub.modules.deskStore;
    const open = () => desks.topic(owner, { request_id: randomUUID(), expected_revision: desks.get(owner).revision,
      action: { op: "open", home: publicRef.id, title: "Synthetic reading" } });
    const first = open();
    const item = await start();
    expect(item.desk).toBe(first.id);
    expect(item.status).toBe("queued");
    expect(await list()).toHaveLength(1);
    expect(await (await f.api("/v2/assistant/readings",undefined,other.token)).json()).toEqual([]);
    const jobs = new Jobs(f.hub.store);
    const read = async () => ReadingReceipt.parse(await (await f.api("/v2/assistant/readings/"+item.job)).json());
    const feed = async (suffix = "") => ReadingFeed.parse(await (await f.api("/v2/assistant/readings/feed"+suffix)).json());
    const command = (input:object,token?:string) => f.api("/v2/assistant/readings/subscription",{job:item.job,...input},token);
    const queued = await feed();
    expect(queued.items?.[0]).toMatchObject({subscribed:true,status:"queued"});
    expect((await command({subscribed:false},other.token)).ok).toBe(false);
    expect((await command({ack:item.job+":done"})).ok).toBe(false);
    const waiting = f.hub.modules.readings.feed(owner,queued.revision,new AbortController().signal);
    expect(ReadingUpdate.parse(await (await command({subscribed:false})).json()).subscribed).toBe(false);
    expect((await waiting).items?.[0]?.subscribed).toBe(false);
    await command({subscribed:true});
    // Reconstruct the service with only durable state and a clock on the next day.
    const tomorrow = new Readings(f.hub.store,f.hub.modules,"server",()=>new Date(Date.now()+86400000));
    tomorrow.expireQueued();
    expect((await tomorrow.feed(owner,null,new AbortController().signal)).items?.[0]).toMatchObject({
      status:"queued",waiting:"offline",subscribed:true,
    });
    const spec = jobs.get(item.job).spec;
    expect(spec.run).toEqual({ kind:"reading" });
    expect(JSON.stringify(spec)).not.toContain(args.question);
    const invoke = (lease=spec.lease) => f.api("/v2/runtime/reading",{job:item.job,lease},runtime.token);
    expect((await invoke()).ok).toBe(false);
    jobs.ack(runtime.actor.id,[item.job],new Date());
    expect((await invoke("wrong-lease-value")).ok).toBe(false);
    desks.topic(owner, {request_id: randomUUID(), expected_revision: first.state.revision, action:{op:"close",id:first.id}});
    expect((await invoke()).ok).toBe(true);
    expect((await invoke()).ok).toBe(true);
    expect(runs).toBe(1);
    expect((await read()).report).toBeUndefined();
    const lost = {job:item.job,lease:spec.lease,status:"unknown",finished:new Date().toISOString()};
    expect((await f.api("/v1/runtime/results",{...lost,lease:"wrong-lease-value"},runtime.token)).ok).toBe(false);
    for (let n=0; n<2; n++) expect((await f.api("/v1/runtime/results",lost,runtime.token)).ok).toBe(true);
    expect((await feed()).items?.[0]?.event).toBe(item.job+":done");
    for (let n=0; n<2; n++) expect((await command({ack:item.job+":done"})).ok).toBe(true);
    expect((await tomorrow.feed(owner,null,new AbortController().signal)).items?.[0]?.event).toBeUndefined();
    expect(open().id).not.toBe(first.id);
    expect((await list())[0]?.sources).toEqual([publicRef.id]);
    expect((await read()).report?.answer).toBe("Synthetic [1]");
    body = "Changed text";
    expect((await read()).status).toBe("unavailable");
    const second = await start();
    expect(second.job).not.toBe(item.job);
    const cancel = (token:string) => f.api("/v2/assistant/readings/cancel",{job:second.job},token);
    expect((await cancel(other.token)).ok).toBe(false);
    expect(ReadingReceipt.parse(await (await cancel(f.owner.token)).json()).status).toBe("cancelled");
    expect(jobs.get(second.job).status).toBe("cancelled");
    const third = await start();
    jobs.ack(runtime.actor.id,[third.job],new Date());
    const submitted = jobs.get(third.job).spec;
    expect(ReadingReceipt.parse(await (await f.api("/v2/assistant/readings/cancel",{job:third.job})).json()).status).toBe("cancelling");
    expect((await f.api("/v2/runtime/reading",{job:third.job,lease:submitted.lease},runtime.token)).ok).toBe(false);
    const result = {job:third.job,lease:submitted.lease,status:"failed",error:"Reading unavailable",finished:new Date().toISOString()};
    for (let attempt=0; attempt<2; attempt++)
      expect((await f.api("/v1/runtime/results",result,runtime.token)).ok).toBe(true);
    expect(jobs.get(third.job).status).toBe("cancelled");
    expect(jobs.get(third.job).result?.error).toBeUndefined();
    const late = ReadingReceipt.parse(await (await f.api("/v2/assistant/readings/"+third.job)).json());
    expect(late.status).toBe("cancelled");
    expect(late.report).toBeUndefined();
    const fourth = await start();
    jobs.ack(runtime.actor.id,[fourth.job],new Date());
    await f.api("/v2/assistant/readings/cancel",{job:fourth.job});
    const done = {job:fourth.job,lease:jobs.get(fourth.job).spec.lease,status:"done",finished:new Date().toISOString()};
    expect((await f.api("/v1/runtime/results",done,runtime.token)).ok).toBe(true);
    expect(jobs.get(fourth.job).status).toBe("cancelled");
    args.notify = false;
    const expired = await start();
    const nextWeek = new Readings(f.hub.store,f.hub.modules,"server",()=>new Date(Date.now()+8*86400000));
    nextWeek.expireQueued();
    expect((await feed()).items?.[0]).toMatchObject({subscribed:false,status:"failed",event:expired.job+":failed"});
    expect(runs).toBe(1);
  } finally { await f.close(); }
});

test("comparison requires separate qualitative notes and citations keep continuous spans", () => {
  const original = ("A measured observation.\n").repeat(44);
  const pieces = passages(original);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces.every(s=>s.endsWith(".") && s.length<=350)).toBe(true);
  expect(pieces.join(" ")).toBe(original.replace(/\s+/g," ").trim());
  const study = { answer:"200 authors", evidence:[{source:publicRef.id,quote:"A measured observation."}] };
  expect(mergeRequest([study,{...study,basis:"different population"}],"Question")).toBeUndefined();
  expect(mergeRequest([{...study,basis:"controlled"}],"Question")).toBeUndefined();
});

test("parallel reading gates synthesis, pins routes and rechecks shared originals", async () => {
  const args = {sources:[publicRef.id,missingRef.id],question:"Compare both",targets:[] as string[]};
  let requested = false;
  const endpoints: ReadingAPI[] = [];
  const f = await fixture({ async complete() {
    if (requested) return done;
    requested = true;
    return call({id:randomUUID(),name:"tools__invoke",args:{name:"reading__start",args}});
  } },{},endpoints);
  try {
    const { ai, capabilities, readings } = f.hub.modules;
    const owner = f.owner.actor.id;
    const connection = ai.connection(owner,{name:"Test",host:"hub",kind:"openai-compatible",base_url:"https://models.example/v1"});
    const profile = ai.profile(owner,{name:"Reader",connection:connection.id,engine:"lumio",model:"synthetic"});
    const main = f.seed(), local = f.credential("server","runtime"), remote = f.credential("lab","runtime");
    endpoints.push({runtime:remote.actor.id,owner,model:"other",fingerprint:"a".repeat(64)});
    const register = (actor: string, name: string, date = new Date()) => f.hub.store.registerRuntime(actor, {
      protocol_version:2,name,tags:[],engines:[],max_concurrent:1,reading_api_fingerprint:endpoints[0]?.fingerprint,features:["reading","reading_split","reading_api"],
    },date);
    register(local.actor.id,"server");
    register(remote.actor.id,"lab");
    const original = capabilities.execute.bind(capabilities);
    let first = "Synthetic A: no guessing about the second source.";
    spyOn(capabilities,"execute").mockImplementation(async (...params)=>{
      if (params[0] !== "knowledge.original.show") return original(...params);
      const id = (params[1] as {ref:string}).ref;
      return {result:{note:{id,type:"paper",title:"Test",path:"same.md"},path:"same.original.md",
        frontmatter:{of:id,captured:new Date().toISOString(),extractor:"fixture@1",sha256:"a".repeat(64)},
        body:id===publicRef.id ? first : "Synthetic B: verified evidence only."}};
    });
    const selected = ai.model(owner,profile.id);
    spyOn(ai,"model").mockReturnValue(selected);
    spyOn(ai,"defaultAssistantProfile").mockReturnValue(profile.id);
    let calls = 0;
    spyOn(selected.model,"complete").mockImplementation(async input => {
      calls++;
      const text = input.messages.at(-1)!.content;
      if (calls===1) {
        expect(text).not.toContain("Synthetic B");
        return {content:JSON.stringify({answer:"200 total, 2 selected",basis:"synthetic controlled cohort",citations:[1]}),tool_calls:[]};
      }
      expect(text).toContain("synthetic controlled cohort");
      expect(text).toContain("independent comparison");
      expect(text).not.toContain("200");
      expect(text).not.toContain("Synthetic A");
      expect(text).not.toContain("Synthetic B");
      return {content:"Both [1] and [2]",tool_calls:[]};
    });
    const targets = readings.available(owner);
    args.targets = ["server","lab"].map(name=>targets.find(t=>t.runtime===name)!.key);
    const start = async () => {
      requested=false;
      await stream(await f.chat(main));
      return (await readings.list(owner))[0]!;
    };
    const item = await start();
    const jobs = new Jobs(f.hub.store);
    expect(item.workers).toHaveLength(2);
    const [a,b] = item.workers!;
    const eligible = () => f.hub.store.readingReady!(jobs.get(item.job));
    const invoke = (job:string,token:string,output?:string)=>f.api("/v2/runtime/reading",{job,lease:jobs.get(job).spec.lease,output},token);
    const finish = (job:string,actor:string)=>jobs.result(actor,{job,lease:jobs.get(job).spec.lease,status:"done",finished:new Date().toISOString()});
    expect(eligible()).toBe(false);
    jobs.ack(local.actor.id,[a!.job],new Date());
    jobs.ack(remote.actor.id,[b!.job],new Date());
    expect((await invoke(b!.job,local.token)).ok).toBe(false);
    const packet = ReadingWork.parse(await (await invoke(b!.job,remote.token)).json());
    expect(packet.input).not.toContain("Synthetic A");
    expect(packet.input).toContain("Synthetic B");
    expect((await invoke(b!.job,remote.token)).ok).toBe(false);
    expect((await invoke(a!.job,local.token)).ok).toBe(true);
    expect((await readings.get(owner,a!.job)).report).toBeUndefined();
    finish(a!.job,local.actor.id);
    const child = ReadingReceipt.parse(await readings.get(owner,a!.job));
    expect(child.job).toBe(a!.job);
    expect(child.status).toBe("done");
    expect(child.report?.answer).toBe("200 total, 2 selected");
    expect(child.report?.basis).toBeUndefined();
    expect(child.sources).toEqual([publicRef.id]);
    expect(child.workers).toBeUndefined();
    expect(child.report?.evidence.map(e=>e.source)).toEqual([publicRef.id]);
    await expect(readings.get(remote.actor.id,a!.job)).rejects.toThrow();
    const answer = JSON.stringify({answer:"two",basis:"independent comparison",citations:[1]});
    expect((await invoke(b!.job,remote.token,answer)).ok).toBe(true);
    expect(eligible()).toBe(false);
    finish(b!.job,remote.actor.id);
    expect(eligible()).toBe(true);
    register(remote.actor.id,"lab",new Date(Date.now()-200000));
    spyOn(ai,"defaultAssistantProfile").mockReturnValue(undefined);
    jobs.ack(local.actor.id,[item.job],new Date());
    expect((await invoke(item.job,local.token)).ok).toBe(true);
    finish(item.job,local.actor.id);
    const final = await readings.get(owner,item.job);
    expect((await readings.feed(owner,null,new AbortController().signal)).items?.[0]?.event).toBeUndefined();
    register(remote.actor.id,"lab");
    spyOn(ai,"defaultAssistantProfile").mockReturnValue(profile.id);
    expect(final.report?.evidence.map(e=>e.source)).toEqual(args.sources);
    expect(final.workers?.[1]?.report?.answer).toBe("two");
    expect(final.workers?.[0]?.report?.answer).toBe("200 total, 2 selected");
    expect(final.workers?.[0]?.report?.basis).toBeUndefined();
    first = "A changed at the same path.";
    expect((await readings.get(owner,item.job)).status).toBe("unavailable");
    expect((await readings.get(owner,a!.job)).status).toBe("unavailable");
    const second = await start();
    expect(second.job).not.toBe(item.job);
    const remoteJob = second.workers![1]!.job;
    jobs.ack(remote.actor.id,[remoteJob],new Date());
    endpoints[0]!.fingerprint="b".repeat(64);
    expect((await invoke(remoteJob,remote.token)).ok).toBe(false);
    await readings.cancel(owner,{job:second.job});
    expect((await readings.get(owner,remoteJob)).status).toBe("cancelling");
    expect(jobs.get(second.workers![0]!.job).status).toBe("cancelled");
    expect((await start()).job).toBe(second.job);
    register(remote.actor.id,"lab",new Date(Date.now()-200000));
    expect(readings.available(owner).find(t=>t.runtime==="lab")?.unavailable).toBe("offline");
    endpoints.length=0;
    expect(readings.available(owner).some(t=>t.runtime==="lab")).toBe(false);
    expect(calls).toBe(2);
  } finally { await f.close(); }
});

test("background reading requires evidence from every authorized original", () => {
  const original = {id:publicRef.id,body:"An observed result."};
  const answer = JSON.stringify({answer:"Test",evidence:[{source:original.id,quote:original.body}]});
  expect(checkedReport(answer,[original]).answer).toBe("Test");
  expect(()=>checkedReport(answer,[{...original,body:"Not the same"}])).toThrow();
  expect(()=>checkedReport(answer,[original,{...original,id:missingRef.id}])).toThrow();
});

test("passage panels are negotiated and check the tool actor's access to each source", async () => {
  const passage = { id: publicRef.id, revision: "a".repeat(64), line: 2, count: 1 };
  let source = passage;
  const f = await fixture({ async complete(input) {
    return input.messages.at(-1)?.role === "tool" ? done : call(tool("ui.show", { panel: { kind: "passages", sources: [source] } }));
  } });
  try {
    const main = f.seed();
    expect(ui(await stream(await f.chat(main)))).toHaveLength(0);
    expect(ui(await stream(await f.chat(main, { workbench_passages: true })))[0]?.action)
      .toEqual({ action: "show", panel: { kind: "passages", sources: [passage] } });
    source = { ...passage, id: privateRef.id };
    expect(ui(await stream(await f.chat(main, { workbench_passages: true })))[0]?.action)
      .toEqual({action:"show",panel:{kind:"passages",sources:[source]}});
  } finally { await f.close(); }
});

test("browser presentation receipts distinguish missing, deferred and displayed actions and stay scoped to their conversation", async () => {
  const f = await fixture({ complete: async input => input.messages.at(-1)?.role === "tool" ? done : call(tool("ui.clear")) });
  try {
    const main = f.seed();
    const events = await stream(await f.chat(main, { workbench_receipts: true }));
    const event = ui(events)[0]!;
    const path = "/v2/assistant/conversations/" + main;
    const metrics = async () => AssistantEvaluation.parse(await (await f.api(path + "/evaluation?presentations=1")).json());
    expect((await metrics()).presentations).toEqual([{ turn: 1, tool: 1, action: "clear", outcome: null }]);
    expect(events.some(e => e.type === "tool" && e.tool.status === "succeeded" &&
      JSON.stringify(e.tool.result).includes("requested"))).toBe(true);
    const receipt = WorkbenchReceipt.parse({ tool: event.tool, turn: event.turn, client: randomUUID(), outcome: "deferred" });
    const post = (body: WorkbenchReceipt, token?: string) => f.api(path + "/presentations", body, token);
    expect((await post(receipt, f.credential("other").token)).ok).toBe(false);
    expect((await post(receipt, f.credential("reader", "agent").token)).status).toBe(403);
    expect((await post({ ...receipt, tool: newId("tool", new Date(), randomBytes) })).status).toBe(409);
    expect(WorkbenchReceipt.parse(await (await post(receipt)).json())).toEqual(receipt);
    expect((await post(receipt)).ok).toBe(true);
    expect((await post({ ...receipt, outcome: "presented" })).ok).toBe(true);
    const exportData = await metrics();
    expect(exportData.presentations?.map(row => row.outcome)).toEqual(["deferred", "presented"]);
    expect(JSON.stringify(exportData)).not.toContain(receipt.client);
    expect(AssistantEvaluation.parse(await (await f.api(path + "/evaluation")).json()).presentations).toBeUndefined();
  } finally { await f.close(); }
});

test.each([
  { action: tool("ui.clear"), delay: 0, outcome: "deferred" },
  { action: tool("ui.desk_place", { slot: "primary", target: publicRef }), delay: 500, outcome: "presented" },
] as const)("browser acknowledgment after $delay ms reaches the tool result before the assistant replies", async ({action, delay, outcome}) => {
  const f = await fixture({ complete: async input => input.messages.at(-1)?.role === "tool" ? done : call(action) });
  try {
    const main = f.seed(), client = randomUUID();
    const response = await f.chat(main, { workbench_receipts: true });
    expect(response.ok).toBe(true);
    let pending = "", result: unknown;
    for await (const part of response.body!.pipeThrough(new TextDecoderStream())) {
      const lines = (pending + part).split("\n");
      pending = lines.pop()!;
      for (const line of lines.filter(Boolean)) {
        const event = AssistantEvent.parse(JSON.parse(line));
        if (event.type === "ui") {
          if (delay) await Bun.sleep(delay);
          const receipt = await f.api("/v2/assistant/conversations/" + main + "/presentations", {
            tool: event.tool, turn: event.turn, client, outcome,
          });
          expect(receipt.ok).toBe(true);
        }
        if (event.type === "tool" && event.tool.status === "succeeded") result = event.tool.result;
      }
    }
    expect(result).toMatchObject({ requested: true, outcome });
  } finally { await f.close(); }
});

test("only the main chat receives workbench tools and an in-flight retry receives no UI events", async () => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let project: ResourceRef;
  const f = await fixture({ async complete(input) {
    const names = input.tools.map(spec => spec.name);
    if (input.messages.at(-1)?.content === "Ordinary") {
      expect(names).toEqual([...CAPABILITIES.map(capability => toolName(capability.name)), "web__search"]);
      return call(tool("ui.clear"));
    }
    if (input.messages.at(-1)?.role === "tool") {
      const data = JSON.parse(input.messages.at(-1)!.content);
      if (!data.tools) return done;
      expect(data.tools.map((t: {name:string}) => t.name).filter((n:string) => actionNames.includes(n))).toEqual(actionNames);
    } else {
      expect(names).toContain("tools__list");
      return call({ id: randomUUID(), name:"tools__list", args:{ domain:"ui_extra" } });
    }
    entered.resolve();
    await resume.promise;
    return call(tool("ui.navigate", { section: "work", target: { ...project, label: "Model supplied label" } }),
      tool("ui.highlight", { refs: [publicRef] }), tool("ui.show", { panel: { kind: "refs", refs: [publicRef] } }),
      tool("ui.show", { panel: { kind: "dependency_graph", project } }), tool("ui.clear"));
  } });
  try {
    const regular = f.seed(f.owner.actor, false), main = f.seed();
    const created = WorkCommandResult.parse(await (await f.api("/v2/work/commands", {
      request_id: randomUUID(), operation: { op: "work.project.create", args: { title: "Synthetic dependency project" } },
    })).json());
    if (created.kind !== "project") throw new Error("Expected a project");
    project = ResourceRef.parse({ module: "work", id: created.project.id });
    const request_id = randomUUID();
    const original = f.chat(main, { request_id }).then(stream);
    await entered.promise;
    const retryEvents: AssistantEvent[] = [];
    const inFlight = f.hub.modules.assistant.chat({
      request_id, conversation: main, message: "Display the requested workbench items.",
    }, f.owner.actor.id, { event: event => retryEvents.push(event) });
    resume.resolve();
    const first = await original;
    const retried = AssistantChatResult.parse(await inFlight);
    expect(first.at(-1)).toMatchObject({ type: "result", turn: retried.turn.id });
    expect(retryEvents).toEqual([]);
    const second = await stream(await f.chat(main, { request_id }));
    expect(ui(first).map(event => event.action)).toEqual([
      { action: "navigate", section: "work", target: project },
      { action: "highlight", refs: [publicRef] },
      { action: "show", panel: { kind: "refs", refs: [publicRef] } },
      { action: "show", panel: { kind: "dependency_graph", project } },
      { action: "clear" },
    ]);
    expect(ui(first).every(event => first.some(toolEvent => toolEvent.type === "tool"
      && toolEvent.turn === event.turn && toolEvent.tool.id === event.tool && toolEvent.tool.status === "succeeded"))).toBe(true);
    expect(ui(second)).toEqual([]);
    expect(second.at(-1)).toMatchObject({ type: "result", turn: first.at(-1)?.turn });
    expect(ui(await stream(await f.chat(regular, { message: "Ordinary" })))).toEqual([]);
    const agent = f.credential("agent", "agent");
    expect((await f.chat(main, {}, true, agent.token)).status).toBe(403);
    expect(() => f.hub.modules.assistantMain.bindMain(agent.actor.id, f.seed(agent.actor, false))).toThrow();
    const other = f.credential("other");
    expect(() => f.hub.modules.assistantMain.bindMain(other.actor.id, main)).toThrow();
    expect(() => f.hub.modules.assistantMain.bindMain(f.owner.actor.id, regular)).toThrow();
  } finally { resume.resolve(); await f.close(); }
});

test("invalid routes, missing notes and agent-denied references fail the entire action", async () => {
  let deniedProject: ResourceRef;
  const f = await fixture({ async complete(input) {
    return input.messages.at(-1)?.role === "tool" ? done : call(
      tool("ui.navigate", { section: "settings" }),
      tool("ui.navigate", { section: "execution", target: publicRef }),
      tool("ui.navigate", { section: "knowledge", target: publicRef, url: "https://example.test" }),
      tool("ui.clear", { action: "clear" }),
      tool("ui.highlight", { refs: [publicRef, missingRef] }),
      tool("ui.show", { panel: { kind: "refs", refs: [publicRef, missingRef] } }),
      tool("ui.show", { panel: { kind: "dependency_graph", project: deniedProject } }),
    );
  } }, {
    authorize: (actor, input) => actor?.role === "agent" && input.operation === "work.read"
      ? { result: "deny", reason: "synthetic denied work read" } : authorize(actor, input),
  });
  try {
    const main = f.seed();
    const result = WorkCommandResult.parse(await (await f.api("/v2/work/commands", {
      request_id: randomUUID(), operation: { op: "work.project.create", args: { title: "Synthetic restricted project" } },
    })).json());
    if (result.kind !== "project") throw new Error("Expected a project");
    deniedProject = ResourceRef.parse({ module: "work", id: result.project.id });
    expect(ResourceSummary.parse(await (await f.api(`/v2/resources/${privateRef.id}?include_private=true`)).json()).status).toBe("visible");
    const events = await stream(await f.chat(main));
    expect(ui(events)).toEqual([]);
    expect(failed(events)).toMatchObject([
      { code: "INVALID" }, { code: "INVALID" }, { code: "INVALID" }, { code: "INVALID" },
      { code: "FORBIDDEN" }, { code: "FORBIDDEN" }, { code: "FORBIDDEN" },
    ]);
    expect(events.at(-1)?.type).toBe("result");
  } finally { await f.close(); }
});

test("search cards require their exact tool result to have reached the model in the same turn", async () => {
  const card = WorkbenchSearchResult.parse({ title: "Synthetic result", url: "https://example.test/search", snippet: "Synthetic snippet" });
  const show = (result: WorkbenchSearchResult) => tool("ui.show", { panel: { kind: "search", results: [result] } });
  let step = 0;
  const f = await fixture({ async complete(input) {
    if (input.messages.at(-1)?.content === "Try a card from the preceding turn") return call(show(card));
    switch (step++) {
      case 0: return call(tool("fixture_search"), show(card));
      case 1: return call(show(card), show({ ...card, snippet: "Invented snippet" }), show({ ...card, url: "https://example.test/other" }));
      default: return done;
    }
  } }, { assistantTools: [{ spec: { name: "fixture_search", description: "Fixture search", input_schema: { type: "object" } },
    effect: "read", execute: async () => ({ results: [card] }) }] });
  try {
    const main = f.seed();
    const first = await stream(await f.chat(main));
    expect(ui(first).map(event => event.action)).toEqual([{ action: "show", panel: { kind: "search", results: [card] } }]);
    expect(failed(first)).toMatchObject([{ code: "FORBIDDEN" }, { code: "FORBIDDEN" }, { code: "FORBIDDEN" }]);
    const second = await stream(await f.chat(main, { message: "Try a card from the preceding turn" }));
    expect(ui(second)).toEqual([]);
    expect(failed(second)).toMatchObject([{ code: "FORBIDDEN" }]);
  } finally { await f.close(); }
});

test("a main chat with a JSON response cannot report a display action as successful", async () => {
  let toolResult: AssistantModelRequest["messages"][number] | undefined;
  const f = await fixture({ async complete(input) {
    if (input.messages.at(-1)?.role !== "tool") return call(tool("ui.clear"));
    toolResult = input.messages.at(-1);
    return done;
  } });
  try {
    const main = f.seed();
    const response = await f.chat(main, {}, false);
    expect(response.status).toBe(200);
    expect(AssistantChatResult.parse(await response.json()).turn.status).toBe("done");
    expect(JSON.parse(toolResult!.content)).toMatchObject({ code: "CONFLICT", reason: "The initiating chat stream is unavailable" });
  } finally { await f.close(); }
});

test("model reload and conversation deletion reach the main chat", async () => {
  const entered = Promise.withResolvers<void>();
  const f = await fixture();
  try {
    const main = f.seed();
    f.hub.modules.assistant.setModel({ complete(input, { signal }) {
      expect(input.tools.map(spec => spec.name)).toContain("tools__invoke");
      entered.resolve();
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    } });
    const chat = f.chat(main);
    await entered.promise;
    const deleted = await fetch(new URL(`/v2/assistant/conversations/${main}`, f.hub.server.url), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${f.owner.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: randomUUID() }),
    });
    expect(deleted.status).toBe(200);
    expect((await stream(await chat)).at(-1)?.type).toBe("error");
    expect(f.hub.modules.assistantMain.mainConversation(f.owner.actor.id)).toBeUndefined();
  } finally { await f.close(); }
});

test("a foreground execution segment hands off the existing main, its focus, tools and receipts without changing the API default", async () => {
  const seen: AssistantModelRequest[] = [];
  const f = await fixture({ async complete(input) { seen.push(input); return done; } });
  try {
    const owner = f.owner.actor.id;
    const conversation = f.seed();
    const api = await stream(await f.chat(conversation, { message: "Compare forget and retain." }));
    expect(api.at(-1)?.type).toBe("result");
    const runtime = f.credential("server", "runtime");
    f.hub.store.registerRuntime(runtime.actor.id, {
      protocol_version: 2, name: "server", engines: [{ name: "codex", version: "0.177.1", sandbox: "os" }], tags: [], max_concurrent: 1,
    }, new Date());
    const native = f.hub.modules.native;
    const tokens = new Map<string, string>();
    const send = (packet: unknown) => native.channelMessage(channel, JSON.stringify(NativeRuntimeMessage.parse(packet)));
    type Turn = Extract<NativeRuntimeCommand, { type: "turn" }>;
    let next = Promise.withResolvers<Turn>();
    const sequences = new Map<string, number>();
    const event = (session: string, event: object, turn?: string) => {
      const sequence = (sequences.get(session) ?? 0) + 1;
      sequences.set(session, sequence);
      send({ type: "event", session, sequence, event, turn });
    };
    const channel = {
      id: randomUUID(), data: { runtime: runtime.actor.id }, close() {}, terminate() {},
      send(raw: string) {
        const p = NativeRuntimeCommand.parse(JSON.parse(raw));
        if (p.type === "connection_auth") {
          const { command, connection, owner } = p;
          queueMicrotask(() => send({ type: "connection_auth", command, connection, owner, view: {
            state: "ready", binding: { account: "a".repeat(64), generation: 1 }, models: [],
          } }));
        }
        if (p.type === "open") {
          tokens.set(p.session.id, p.mcp_token);
          event(p.session.id, { type: "state", view: { state: "ready", default_model: "pilot", models: [{id:"pilot", efforts:[]}] } });
        }
        if (p.type === "turn") next.resolve(p);
      },
    };
    native.channelOpen(channel);
    const hello = { type: "hello", protocol: 1, instance: "synthetic", version: "1", isolation: "macos-seatbelt", connection_auth: true };
    send(hello);
    const connection = AIConnection.parse(await (await f.api("/v2/ai/connections", { name: "Mac", kind: "codex-account", host: "server" })).json());
    const profile = AIProfile.parse(await (await f.api("/v2/ai/profiles", { name: "Mac", connection: connection.id,
      engine: "codex", model: "default" })).json());
    const update = ForegroundUpdate.parse({ request_id: randomUUID(), profile: profile.id, expected_revision: 0 });
    await expect(native.setForeground(owner, update)).rejects.toThrow();
    send({ ...hello, foreground: true });
    const binding = ForegroundBinding.parse(await native.setForeground(owner, update));
    expect(await native.setForeground(owner, update)).toEqual(binding);
    expect(binding.state).toBe("ready");
    expect(f.hub.modules.assistantMain.mainConversation(owner)).toBe(conversation);
    expect(f.hub.modules.ai.defaultAssistantProfile(owner)).toBeUndefined();
    const id = binding.session!;
    const session = native.readingSession(owner)!;
    expect(session.id).toBe(id);
    const quota = f.hub.store.agentConcurrency;
    const release = quota.prioritize(session);
    expect(quota.nativeAvailable(session)).toBe(false);
    expect(quota.nativeAvailable(session,true)).toBe(true);
    release();
    expect(quota.nativeAvailable(session)).toBe(true);
    const scope = "account:codex:"+"a".repeat(64);
    const setLimit = (limit:number) => f.hub.store.db.query("INSERT OR REPLACE INTO agent_concurrency_limits VALUES(?,?)").run(scope,limit);
    setLimit(2);
    const background = new Jobs(f.hub.store).create({ runtime:runtime.actor.id,run:{kind:"agent",engine:"codex",prompt:"synthetic"},workdir:"~",timeout_seconds:30 },new Date());
    f.hub.store.db.query("INSERT INTO agent_concurrency_holds VALUES(?,?)").run(background.spec.id,scope);
    new Jobs(f.hub.store).ack(runtime.actor.id,[background.spec.id],new Date());
    expect(quota.nativeAvailable(session)).toBe(false);
    expect(quota.nativeAvailable(session,true)).toBe(true);
    setLimit(1);
    expect(quota.nativeAvailable(session,true)).toBe(false);
    quota.finish(background.spec.id);
    expect(quota.nativeAvailable(session)).toBe(true);
    const mcp = (tool: string, args: object, request_id = randomUUID()) =>
      f.api("/v2/native-mcp/" + id + "/call", { request_id, tool, args }, tokens.get(id)!);
    const first = f.chat(conversation, { message: "Look at this paper.", focus: { primary: publicRef, selected: [] }, workbench_receipts: true }).then(stream);
    const get = () => Promise.race([next.promise, first.then(events => { throw new Error(JSON.stringify(events.at(-1))); })]);
    const packet = await get();
    expect(packet.context).toContain(publicRef.id);
    expect(packet.message).toBe("Look at this paper.");
    expect(packet.context).not.toContain(packet.message);
    expect(packet.session).toBe(id);
    const specs = await (await f.api("/v2/native-mcp/" + id + "/tools", undefined, tokens.get(id)!)).json() as {tools:{name:string}[]};
    expect(specs.tools.map(t => t.name).sort()).toEqual(["history__recall","skill__load","tools__invoke","tools__list"]);
    const skill = await mcp("skill__load", { skill: "read" });
    expect(await skill.text()).toContain("capture__import_link");
    const recall = await mcp("history__recall", { query: "retain" });
    expect(await recall.text()).toContain("Compare forget");
    const req = randomUUID(), args = { name: toolName("ui.highlight"), args: { refs: [publicRef] } };
    const result = await (await mcp("tools__invoke", args, req)).text();
    expect(await (await mcp("tools__invoke", args, req)).text()).toBe(result);
    expect((await mcp("tools__invoke", {name:"personal__calendar",args:{}})).ok).toBe(false);
    const invoke = async (name:string,args:object) =>
      NativeMCPResult.parse(await (await mcp("tools__invoke",{name,args})).json()).result;
    const rank = spyOn(f.hub.modules.semantic,"search").mockImplementation(async (_owner,lexical) => ({
      ...lexical, total: lexical.total+1,
    }));
    const hits = await invoke("knowledge__note__search",{query:"English Index",type:"paper"});
    expect(hits).toMatchObject({total:2, hits:[{note:{id:publicRef.id}}]});
    expect(rank).toHaveBeenCalledTimes(1);
    expect(await invoke("knowledge__note__search",{query:"privateonly"})).toMatchObject({hits:[{note:{id:privateRef.id}}]});
    expect(await invoke("knowledge__note__show",{ref:"Private"})).toMatchObject({note:{id:privateRef.id}});
    expect(await invoke("knowledge__note__show",{ref:"MissingFixture"})).toMatchObject({error:"NOTE_NOT_FOUND"});
    expect(await invoke("knowledge__note__show",{ref:"MissingFixture"})).toMatchObject({hint:expect.stringContaining("Already checked")});
    expect(await invoke("knowledge__note__show",{ref:publicRef.id})).toMatchObject({note:{id:publicRef.id}});
    const stored = f.hub.modules.assistantStore.calls(packet.turn);
    expect(stored.some(c=>c.private_read)).toBe(true);
    expect(stored.filter(c=>c.status==="failed").map(c=>c.error)).toEqual(["NOTE_NOT_FOUND"]);
    expect(stored.filter(c=>c.private_read).map(c=>c.name)).toEqual(expect.arrayContaining(["knowledge__note__search","knowledge__note__show"]));
    expect(stored.filter(c=>c.private_read).every(c=>c.status==="succeeded")).toBe(true);
    rank.mockRestore();
    const link = "https://arxiv.org/pdf/2401.12345";
    event(id, { type:"complete", status:"done", text:"First native answer "+link }, packet.turn);
    const events = await first;
    expect(events.filter(e => e.type === "ui")).toHaveLength(1);
    expect((await mcp("skill__load", { skill: "read" })).ok).toBe(false);
    next = Promise.withResolvers<Turn>();
    const second = f.chat(conversation, { message: "Second lookup" }).then(stream);
    const packet2 = await next.promise;
    expect(packet2.session).toBe(id);
    expect(packet2.context).not.toBe(packet.context);
    expect(packet2.context).toContain(link);
    expect(await invoke("capture__import_link",{url:"https://arxiv.org/abs/2401.77777"}))
      .toMatchObject({error:"editing.paper_selection"});
    const time = new Date().toISOString();
    const enqueue = spyOn(f.hub.modules.inbox,"submitMaterial").mockResolvedValue({
      id:"cap_00000000000000000000000001",owner,channel:"web",kind:"paper",state:"queued",card:"none",
      attempt:1,revision:1,created:time,updated:time,
    });
    expect(await invoke("capture__import_link",{url:link})).toHaveProperty("capture");
    expect(enqueue).toHaveBeenCalledTimes(1);
    enqueue.mockRestore();
    event(id, {type:"complete",status:"done",text:"Second native answer"}, packet2.turn);
    await second;
    await native.setForeground(owner,{request_id:randomUUID(),expected_revision:1,profile:null});
    expect(native.readingSession(owner)).toBeUndefined();
    expect(native.readingSession(owner,id)?.id).toBe(id);
    expect(native.readingSession(runtime.actor.id,id)).toBeUndefined();
    await stream(await f.chat(conversation,{message:"What did we just decide?"}));
    expect(JSON.stringify(seen.at(-1))).toContain("Second native answer");
    const again = await native.setForeground(owner,{...update,request_id:randomUUID(),expected_revision:2});
    expect(again.session).not.toBe(id);
    expect(native.foreground(owner).revision).toBe(3);
    native.channelClose(channel);
    expect(native.foreground(owner).state).toBe("offline");
    expect((await stream(await f.chat(conversation))).at(-1)).toMatchObject({ type: "error",
      error: expect.stringMatching(/offline|离线|在线|Runtime|执行器/i) });
    expect(seen.length).toBe(2);
  } finally { await f.close(); }
});

test("native MCP exposes workbench tools only on a new main session and uses the active turn's stream", async () => {
  const f = await fixture();
  try {
    const runtime = f.credential("server", "runtime");
    f.hub.store.registerRuntime(runtime.actor.id, {
      protocol_version: 2, name: "server", engines: [{ name: "codex", version: "synthetic", sandbox: "os" }], tags: [], max_concurrent: 1,
    }, new Date());
    const native = f.hub.modules.native;
    const opens = new Map<string, string>();
    const turns = new Map<string, (turn: string) => void>();
    const channel = {
      id: randomUUID(), data: { runtime: runtime.actor.id }, close() {}, terminate() {},
      send(raw: string) {
        const packet = NativeRuntimeCommand.parse(JSON.parse(raw));
        if (packet.type === "open") opens.set(packet.session.id, packet.mcp_token);
        if (packet.type === "turn") turns.get(packet.session)?.(packet.turn);
      },
    };
    native.channelOpen(channel);
    const receive = (message: unknown) => native.channelMessage(channel, JSON.stringify(NativeRuntimeMessage.parse(message)));
    receive({ type: "hello", protocol: 1, instance: "synthetic", version: "synthetic", isolation: "macos-seatbelt" });
    const connection = AIConnection.parse(await (await f.api("/v2/ai/connections", { name: "Synthetic", kind: "codex-account", host: "server" })).json());
    const profile = AIProfile.parse(await (await f.api("/v2/ai/profiles", { name: "Synthetic", connection: connection.id,
      engine: "codex", model: "default" })).json());
    const ordinary = await native.create(f.owner.actor.id, { request_id: randomUUID(), profile: profile.id });
    const main = await native.create(f.owner.actor.id, { request_id: randomUUID(), profile: profile.id }, { main: true });
    const event = (session: string, sequence: number, event: object, turn?: string) =>
      receive({ type: "event", session, sequence, event, turn });
    const mcp = (session: string, endpoint: "tools" | "call", body?: unknown) =>
      f.api(`/v2/native-mcp/${session}/${endpoint}`, body, opens.get(session)!);
    const start = async (session: typeof main) => {
      event(session.id, 1, { type: "state", view: { state: "ready", models: [] } });
      const names = (await (await mcp(session.id, "tools")).json() as { tools: { name: string }[] }).tools.map(tool => tool.name);
      const start = Promise.withResolvers<string>();
      turns.set(session.id, start.resolve);
      const response = f.chat(session.conversation);
      const turn = await Promise.race([start.promise, response.then(result => {
        if (!result.ok) throw new Error(`Native turn did not start: ${result.status}`);
        return start.promise;
      })]);
      return { names, response, turn };
    };
    const first = await start(ordinary), second = await start(main);
    try {
      expect(first.names).toEqual(CAPABILITIES.map(capability => toolName(capability.name)));
      expect(second.names.filter(name => actionNames.includes(name))).toEqual(actionNames);
      const request = NativeMCPRequest.parse({ session: main.id, request_id: randomUUID(), tool: toolName("ui.highlight"), args: { refs: [publicRef] } });
      const rejected = await mcp(ordinary.id, "call", { ...request, session: ordinary.id });
      expect(rejected.status).toBe(403);
      expect(ApiError.parse(await rejected.json()).error.code).toBe("FORBIDDEN");
      const privateCall = await mcp(main.id, "call", { ...request, request_id: randomUUID(), args: { refs: [publicRef, privateRef] } });
      expect(privateCall.status).toBe(403);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await mcp(main.id, "call", request);
        expect(response.status).toBe(200);
        expect(NativeMCPResult.parse(await response.json()).result).toEqual({ displayed: true });
      }
    } finally {
      event(ordinary.id, 2, { type: "complete", status: "done", text: "Ordinary completed." }, first.turn);
      event(main.id, 2, { type: "complete", status: "done", text: "Main completed." }, second.turn);
    }
    expect(ui(await stream(await first.response))).toEqual([]);
    expect(ui(await stream(await second.response))).toEqual([
      { type: "ui", turn: second.turn, tool: expect.stringMatching(/^tool_/), action: { action: "highlight", refs: [publicRef] } },
    ]);
    const late = await mcp(main.id, "call", { request_id: randomUUID(), tool: toolName("ui.clear"), args: {} });
    expect(late.status).toBe(403);
  } finally { await f.close(); }
});
