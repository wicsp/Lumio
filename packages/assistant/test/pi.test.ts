import { test, expect } from "bun:test";
import { capability, PiInputs, WritingSave } from "@lumio/schema";
import { piCatalog, piSpecs } from "../src/pi.ts";
import type { AssistantTool } from "../src/index.ts";

const task = "task_00000000000000000000000001";
const ctx = { actor: "agent", owner: "human", request: "request" };
function work(name: string, execute: AssistantTool["execute"]): AssistantTool {
  const c = capability(name)!;
  return {
    capability: name, effect: c.kind === "write" ? "write" : "read",
    spec: { name: name.replaceAll(".", "__"), description: name, input_schema: c.args.toJSONSchema({io:"input"}) },
    execute,
  };
}

test("Pi exposes only five entry points, preserves JSON and resolves authorized CLI aliases before dispatch", async () => {
  expect(piSpecs.map(s => s.name)).toEqual(["read","search","write","edit","exec"]);
  let writes = 0, reads = 0;
  const save: AssistantTool["execute"] = async args => { writes++; return args; };
  const catalog = piCatalog([
    work("knowledge.ainote.update", save), work("work.task.create", save), work("work.task.dispatch", save),
    work("work.task.show", async () => { reads++; return { task: { revision: 7 } }; }),
  ]);
  const exec = async (command: string, args: Record<string,unknown> = {}) => {
    const call = catalog.resolve("exec", {command, args});
    return catalog.tools.find(t => t.spec.name === call.name)!.execute(call.args, ctx);
  };
  expect(await exec("help")).toMatchObject({ commands: ["task new","task show","task continue"] });
  expect(await exec("help", { command: "task dispatch" })).toHaveProperty("args");
  expect(await exec("help", { command: "task cancel" })).toHaveProperty("error");
  expect(catalog.resolve("work__task__create", {} ).name).toBe("command__invalid");
  expect(catalog.resolve("exec",{command:"task new", extra:true}).name).toBe("command__invalid");
  for (const command of ["task new","task create","task cancel","ai-note update","task new ; ls","constructor"])
    await expect(exec(command, {title:"x", extra:true})).rejects.toThrow();
  expect(writes).toBe(0);
  const title = 'a = 3 "b c"\n--flag=x';
  expect(await exec("task create", {title})).toEqual({title});
  expect(await exec("task dispatch", {task, to:"codex@mac"})).toMatchObject({expected_revision:7});
  expect(await exec("task continue", {task, to:"codex@mac",expected_revision:2})).toMatchObject({expected_revision:2});
  expect([reads,writes]).toEqual([1,3]);
});

test("Pi reads only authorized documents, reports missing bodies and preserves job identity", async () => {
  let state = "queued";
  const note = "idea_00000000000000000000000004";
  const read = (name:string,execute:AssistantTool["execute"]):AssistantTool => ({
    spec:{name,description:name,input_schema:{}}, effect:"read", execute,
  });
  const c = piCatalog([
    read("writing__hold", async () => ({})),
    read("capture__status", async () => ({state,note})),
    read("writing__read", async args => { if (state === "ready" && args.note===note) return {body:"evidence"}; throw Error(); }),
    read("result__read", async args => args), read("writing__save", async args => args),
  ]);
  expect(c.resolve("exec",{command:"notes hold",args:{}})).toEqual({name:"writing__hold",args:{}});
  const receipt = c.resolve("read",{ref:"cap_00000000000000000000000001"});
  const tool = c.tools.find(t => t.spec.name === receipt.name)!;
  expect(tool.transient).toBe(true);
  expect(await tool.execute(receipt.args,ctx)).toMatchObject({unavailable:"queued"});
  state = "ready";
  expect(await tool.execute(receipt.args,ctx)).toMatchObject({document:{body:"evidence"}});
  const job = "job_00000000000000000000000001";
  expect(c.resolve("read",{ref:job})).toEqual({name:"result__read",args:{job}});
  expect(c.resolve("read",{ref:task}).name).toBe("command__invalid");
  expect(PiInputs.edit.safeParse({changes:[{note,kind:"decision",text:"No revision"}]}).success).toBe(false);
  const args = {kind:"decision",text:"a = b", title:"one two"} as const;
  expect(WritingSave.parse(c.resolve("write",args).args)).toEqual({op:"create",...args});
});

test("workspace paths are distinct from notes and command discovery stays scoped to this turn", async () => {
  const entries = ["list","save","read","run"].map(op => ({
    spec:{name:"workspace__"+op,description:op,input_schema:{}},
    effect:op==="save" ? "write" as const : "read" as const,execute:async()=>({}),
  }));
  const c = piCatalog(entries);
  const path = "skills/lab/method.md";
  const args = {path,summary:"Steps",content:"Use the current revision."};
  expect(c.resolve("read",{ref:"skills/lab/"})).toEqual({name:"workspace__list",args:{prefix:"skills/lab/"}});
  expect(c.resolve("read",{ref:path})).toEqual({name:"workspace__read",args:{path}});
  expect(c.resolve("search",{scope:"workspace",query:"method"})).toEqual({name:"workspace__list",args:{query:"method"}});
  expect(c.resolve("write",args)).toEqual({name:"workspace__save",args});
  expect(c.resolve("write",{...args,title:"Ambiguous"}).name).toBe("command__invalid");
  expect(c.resolve("exec",{command:"workspace disable"}).name).toBe("command__invalid");
  expect(piCatalog([]).resolve("read",{ref:path}).name).toBe("command__invalid");
  const help = c.tools.find(t=>t.spec.name==="command__help")!;
  expect(await help.execute({command:"workspace"},ctx)).toMatchObject({
    commands:["workspace list","workspace read","workspace save","workspace run"],
  });
});

test("one Pi surface distinguishes file views, unified search and device-only search", () => {
  const c = piCatalog(["files__read","files__search","knowledge__note__search"].map(name=>({
    effect:"read" as const,spec:{name,description:name,input_schema:{}},execute:async()=>({})
  })));
  for(const ref of ["files:inventory","attachment:"+"a".repeat(64),"art_00000000000000000000000001"])
    expect(c.resolve("read",{ref})).toEqual({name:"files__read",args:{ref}});
  expect(c.resolve("read",{ref:"https://example.com",view:"file"}).name).toBe("files__read");
  const schema = piSpecs.find(s=>s.name==="search")!.input_schema;
  expect(Object.keys(schema.properties as object).sort()).toEqual(["query","scope"]);
  expect(schema.required).toEqual(["query"]);
  expect(c.resolve("search",{query:"开题",scope:"files",limit:3})).toEqual({name:"files__search",args:{query:"开题",limit:3}});
  for (const extra of [{limit:101},{scope:"other"},{scope:"files",type:"note"},{unknown:true}])
    expect(c.resolve("search",{query:"开题",...extra}).name).toBe("command__invalid");
  const bad = c.resolve("search",{query:"开题",scope:"files",unexpected:"secret"});
  expect(bad.args).toMatchObject({problem:{expected:expect.stringContaining('"scope":"files"')}});
  expect(JSON.stringify(bad.args)).not.toContain("secret");
  expect(c.resolve("search",{query:"开题"}).name).toBe("knowledge__note__search");
  expect(c.resolve("search",{scope:"files",query:"开题"}).name).toBe("files__search");
});

test("Pi write accepts exact file versions but no paths or incomplete file refs",()=>{
  const ref = "file:act_00000000000000000000000001:"+"b".repeat(64)+":"+"a".repeat(64);
  const args = {title:"Result",text:"West Lake",kind:"interpretation",sources:[ref]};
  expect(PiInputs.write.parse(args)).toMatchObject({sources:[ref]});
  for (const source of [ref.slice(0,-1),"/tmp/file","file:../../private"])
    expect(PiInputs.write.safeParse({...args,sources:[source]}).success).toBe(false);
});

test("task pause resolves only when the current foreground supplies the tool", () => {
  const args = { job: "job_00000000000000000000000001" };
  const input = { command: "task pause", args };
  expect(piCatalog([]).resolve("exec", input).name).toBe("command__invalid");
  const pause: AssistantTool = {
    spec: { name: "work__pause", description: "pause", input_schema: {type:"object"} },
    effect: "write", execute: async () => ({}),
  };
  expect(piCatalog([pause]).resolve("exec", input)).toMatchObject({name:"work__pause",args});
});
