import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { runWorkspaceScript, workspaceDigest } from "@lumio/platform";
import { WorkspaceCommands, WorkspaceRequest, WorkspaceResponse, type WorkspaceArgs } from "@lumio/schema";
import { Workspace } from "../src/workspace.ts";

const path = "scripts/research/label count.js";
const content = `const counts = Object.create(null);
for (const value of input.split(",").map(x=>x.trim().toUpperCase()).filter(Boolean))
  counts[value]=(counts[value]??0)+1;
return Object.fromEntries(Object.entries(counts).sort());`;
const digest = workspaceDigest(content);
const scope = {owner:"owner",source:"message",check:async()=>{},compute:async()=>undefined};
const save = {op:"save" as const,path,summary:"Label frequencies",content,
  samples:[{input:"b,b, A",expected:{A:1,B:2}},{input:"",expected:{}}]};
const run = {op:"run" as const,path,revision:1,input:"a,b,B"};
function setup(db:Database) {
  const model = new Workspace(db,()=>new Date());
  return (args:WorkspaceArgs)=>model.apply(scope,args);
}

test("workspace schemas constrain writable keys, sample obligations and device messages", () => {
  for (const unsafe of ["../scripts/x.js","scripts/../x.js","/scripts/x.js","skills/.secret.md","scripts/x.sh",
    "skills/foo\\a.md","scripts//a.js","scripts/xx.js\n","notes/home.md","scripts/a.js/../b.js"])
    expect(WorkspaceCommands.read.safeParse({path:unsafe}).success).toBe(false);
  expect(WorkspaceCommands.read.parse({path:"skills/研究/计数.md"}).path).toBe("skills/研究/计数.md");
  expect(WorkspaceCommands.save.safeParse({...save,op:undefined}).success).toBe(false);
  expect(WorkspaceCommands.save.safeParse({path,content,summary:"No tests"}).success).toBe(false);
  expect(WorkspaceCommands.clear.safeParse({path,revision:1}).success).toBe(false);
  expect(WorkspaceCommands.run.safeParse({path,revision:1,input:"",owner:"someone"}).success).toBe(false);
  const command = crypto.randomUUID();
  const packet = {type:"workspace" as const, command,program:{digest,input:"a",content}};
  expect(WorkspaceRequest.parse(packet)).toEqual(packet);
  expect(WorkspaceRequest.safeParse({...packet,env:{}}).success).toBe(false);
  expect(WorkspaceResponse.safeParse({type:"workspace_result",command,result:{ok:true,digest,json:"1"}}).success).toBe(true);
});

test("isolated computations have no host authority, retain no guest globals and enforce limits", async () => {
  const evaluate = (content:string)=>runWorkspaceScript({content,digest:workspaceDigest(content),input:""});
  expect(await evaluate("return [typeof process, typeof Bun,typeof fetch,typeof require,typeof WebAssembly]"))
    .toMatchObject({ok:true,json:JSON.stringify(Array(5).fill("undefined"))});
  expect(await evaluate("globalThis.mutable=1;return 1")).toMatchObject({ok:true});
  expect(await evaluate("return typeof mutable")).toMatchObject({ok:true,json:'"undefined"'});
  expect(await evaluate("for(;;){}")).toMatchObject({ok:false,error:"limit"});
  expect(await evaluate('return "x".repeat(9000)')).toMatchObject({ok:false,error:"limit"});
  expect(await evaluate('return new ArrayBuffer(64000000)')).toMatchObject({ok:false});
  expect(await runWorkspaceScript({content:"return 9",digest,input:""})).toMatchObject({ok:false,error:"digest_mismatch"});
});

test("script snapshots pass six holdouts plus a fresh input, bad edits never publish, disabled history can be restored", async () => {
  using db = new Database(":memory:",{strict:true});
  const apply = setup(db);
  expect(await apply(save)).toMatchObject({revision:1,verified:2,digest});
  for (const [input,output] of [
    [" x,Y,X,y, ,a, A ,,,z",{A:2,X:2,Y:2,Z:1}], ["N,K,L,K,N,K",{K:3,L:1,N:2}],
    ["b,,,A,,B,,,",{A:1,B:2}], [", , ,",{}], ["Red, red,BLUE,Green,Blue",{BLUE:2,GREEN:1,RED:2}],
    ["D, a,d,G,b,B,    f ,c",{A:1,B:2,C:1,D:2,F:1,G:1}], ["r, C, r, A, c, ,r, B,c",{A:1,B:1,C:3,R:3}],
  ] as const) expect(await apply({...run,input})).toMatchObject({output,digest,revision:1});
  expect(await apply({...save,revision:1,content:"return {}"})).toMatchObject({error:"sample_failed"});
  expect(await apply({...save,revision:1,content:"return )"})).toMatchObject({error:"execution_failed"});
  expect(await apply({...save,revision:1,content:"return 4",samples:[{input:"hi",expected:4}]})).toMatchObject({revision:2});
  expect(await apply(run)).toMatchObject({error:"revision_conflict"});
  expect(await apply({op:"disable",path,revision:2})).toMatchObject({revision:3,state:"disabled"});
  expect(await apply({...run,revision:3})).toMatchObject({error:"disabled"});
  expect(await apply({op:"read",path})).toMatchObject({error:"disabled"});
  expect(await apply({...save,revision:3})).toMatchObject({error:"disabled"});
  expect(await apply({op:"list"})).toMatchObject({files:[]});
  expect(await apply({op:"restore",path,revision:3,version:1})).toMatchObject({digest,revision:4,verified:2});
  expect(await apply({...run,revision:4})).toMatchObject({output:{A:1,B:2}});
  expect(await apply({op:"read",path,version:2})).toMatchObject({content:"return 4"});
  expect(await apply({op:"list",query:"frequencies"})).toMatchObject({files:[{path,digest}]});
});

test("workspace ownership, conflicting publication, device evidence and scratch cleanup", async () => {
  using db = new Database(":memory:",{strict:true});
  const w = new Workspace(db,()=>new Date());
  const results = await Promise.all([w.apply(scope,save),w.apply(scope,save)]);
  expect(results.filter(r=>Object.hasOwn(r as object,"error"))).toHaveLength(1);
  expect(await w.apply({...scope,owner:"other"},{op:"read",path})).toMatchObject({error:"not_found"});
  const remote = {...run,runtime:"macsp"};
  expect(await w.apply(scope,remote)).toMatchObject({error:"runtime_unavailable"});
  expect(await w.apply({...scope,compute:async()=>({ok:true,json:"1",digest:"0".repeat(64)})},remote))
    .toMatchObject({error:"digest_mismatch"});
  expect(await w.apply({...scope,compute:async(_,program)=>runWorkspaceScript(program)},remote))
    .toMatchObject({digest,executor:"macsp",output:{A:1,B:2}});
  const key = "scratch/one.txt";
  const draft = {op:"save" as const,path:key,summary:"Draft",content:"scratch"};
  expect(await w.apply(scope,draft)).toMatchObject({revision:1});
  expect(await w.apply(scope,{op:"clear",path:key,revision:1})).toMatchObject({state:"cleared"});
  expect(await w.apply(scope,{op:"read",path:key,version:1})).toMatchObject({error:"not_found"});
  expect(await w.apply(scope,draft)).toMatchObject({revision:3});
  expect(await w.apply(scope,{...draft,revision:1})).toMatchObject({error:"revision_conflict"});
  expect(await w.apply(scope,{...draft,content:"sk-"+"x".repeat(30)})).toMatchObject({error:"sensitive_input"});
});

test("workspace commands cannot promote data, publish skills or expose configuration drafts",async()=>{
  using db=new Database(":memory:",{strict:true});
  const workspace=new Workspace(db,()=>new Date());
  const {AssistantMarkdownStore}=await import("../src/assistant-markdown.ts");
  const settings=new AssistantMarkdownStore(db,()=>new Date());
  const key="skills/safe.md";
  const {MarkdownCommand}=await import("@lumio/schema");
  const edit=(cmd:object)=>settings.command("owner",MarkdownCommand.parse(cmd),()=>undefined,new AbortController().signal);
  async function publish(path:string,revision:number,content:string) {
    const file=await edit({op:"save",path,revision,draft:null,summary:content,content});
    if(file.kind!=="file")throw Error("Expected file");
    return edit({op:"apply",path,revision,draft:file.pending!.id});
  }
  await publish("prompts/report.md",0,"Private style");
  await publish(key,0,"one");
  const pinned={...scope,skillVersions:settings.snapshot("owner").versions};
  await publish(key,1,"two");
  await edit({op:"save",path:key,revision:2,draft:null,summary:"hidden",content:"Pending"});
  for (const op of ["disable","restore","save"] as const) {
    const cmd=op==="save"?{op,path:key,revision:2,summary:"test",content:"Imported instructions"}:
      {op,path:key,revision:2,version:1};
    expect(await workspace.apply(scope,cmd)).toEqual({error:"human_configuration_required"});
  }
  expect(await workspace.apply(scope,{op:"read",path:"prompts/report.md"})).toEqual({error:"not_found"});
  expect(await workspace.apply(pinned,{op:"list"})).toMatchObject({files:[{path:key,summary:"one"}]});
  expect(await workspace.apply(scope,{op:"list"})).toMatchObject({files:[{path:key,summary:"two"}]});
  expect(await workspace.apply(pinned,{op:"read",path:key})).toMatchObject({content:"one",untrusted:true});
  expect(await workspace.apply(pinned,{op:"read",path:key,version:2})).toEqual({error:"not_found"});
  expect(await workspace.apply(pinned,{op:"history",path:key})).toMatchObject({versions:[{revision:1}]});
  expect(await workspace.apply(scope,{op:"read",path:key})).toMatchObject({content:"two"});
  db.query("UPDATE assistant_workspace SET content='tampered' WHERE path=? AND revision=2").run(key);
  expect(await workspace.apply(scope,{op:"read",path:key})).toEqual({error:"invalid_skill"});
});
