import { Jobs } from "../apps/hub/src/jobs.ts";
import { ResearchActions } from "../apps/hub/src/research-actions.ts";
import { steerNative } from "../apps/runtime/src/research-channel.ts";
import { NativeError } from "../apps/runtime/src/native/isolation.ts";
import { ResearchControlResult,ReadingWork } from "../packages/schema/src/index.ts";
import { homedir,tmpdir } from "node:os";
import { test, expect, spyOn } from "bun:test";
import { mkdtemp, rm, mkdir, readFile, copyFile, chmod, stat,realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startHub } from "../apps/hub/src/server.ts";
import { readConfig } from "../apps/hub/src/config.ts";
import { createClient } from "../packages/api-client/src/index.ts";
import { ApiError, NativeRuntimeCommand, NativeSession, WorkCommandResult, toolName, type NativeRuntimeMessage } from "../packages/schema/src/index.ts";
import { NativeManager } from "../apps/runtime/src/native/manager.ts";
import { NativeRpc } from "../apps/runtime/src/native/rpc.ts";
import { NativeLocalStore } from "../apps/runtime/src/native/store.ts";
import { ConnectionAuth } from "../apps/runtime/src/native/connection-auth.ts";
async function until<T>(get: () => Promise<T> | T, predicate: (v: T) => boolean, timeout = 10000) { const end = Date.now() + timeout; let last: T; while (Date.now() < end) {
    last = await get();
    if (predicate(last))
        return last;
    await Bun.sleep(20);
} throw new Error("Synthetic condition timed out"); }
async function fixture(options: {
    workspace?: boolean;
    official?: boolean;
    connectionAuth?: boolean;
    connectionUsage?: boolean;
    codexVersion?: string;
} = {}) {
    const root = await mkdtemp(join(await realpath(tmpdir()),"lumio-native-integration-"));
    const state = join(root, "hub"), local = join(root, "runtime");
    await mkdir(local);
    const config = readConfig({ LUMIO_STATE_DIR: state, LUMIO_HUB_LISTEN: "127.0.0.1:0" });
    const seed = options.workspace===undefined ? undefined : await (await import("../apps/hub/src/store.ts")).HubStore.open(state);
    const assigned = seed?.createActor("synthetic-human","human");
    seed?.close();
    if (assigned) config.assistantWorkOwner = assigned.id;
    const hub = await startHub(config, { log: () => { }, assistantHome: join(root, "home") });
    const owner = assigned ?? hub.store.createActor("synthetic-human", "human"), token = hub.store.createToken("synthetic-human", owner.name);
    const actor = hub.store.createActor("synthetic-runtime", "runtime"), runtimeToken = hub.store.createToken("synthetic-runtime", actor.name);
    const url = `http://127.0.0.1:${hub.server.port}`, client = createClient({ url, token });
    const codexVersion = options.codexVersion ?? "0.166.0";
    const registration = await fetch(`${url}/v1/runtime/register`, { method: "POST", headers: { Authorization: `Bearer ${runtimeToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ protocol_version: 2, name: "synthetic-runtime", engines: [{ name: "codex", version: codexVersion, sandbox: "os" }], tags: [], features: ["reading","reading_codex","reading_split"], max_concurrent: 2 }) });
    expect(registration.ok).toBe(true);
    const store = new NativeLocalStore(local);
    let channel: string | undefined, abort: AbortController | undefined, reading: Promise<void> | undefined, flushing = false, pendingFlush = false;
    const post = async (value: unknown) => { const r = await fetch(`${url}/v2/runtime/native/events`, { method: "POST", headers: { Authorization: `Bearer ${runtimeToken}`, "Content-Type": "application/json", "X-Lumio-Native-Channel": channel ?? "" }, body: JSON.stringify(value) }); if (!r.ok)
        throw new Error("Synthetic channel failed"); };
    const flush = () => { pendingFlush = true; if (flushing || !channel)
        return; flushing = true; void (async () => { try {
        do {
            pendingFlush = false;
            for (const e of store.events())
                await post(e);
        } while (pendingFlush && channel);
    }
    catch { }
    finally {
        flushing = false;
    } })(); };
    const fake = resolve("fixtures/native/fake-codex.ts");
    const accounts = options.connectionAuth ? new ConnectionAuth(local, {
        codex: fake, unsafeTestCommand: [process.execPath, fake, `--fixture-version=${codexVersion}`],
    }) : undefined;
    const manager = new NativeManager(store, local, flush, { runtimeName: "synthetic-runtime", ...(options.official ? { mcp: { command: process.execPath, args: [resolve("apps/runtime/src/main.ts"), "native-mcp"] } } : { codex: fake, unsafeTestCommand: [process.execPath, fake] }) }, accounts);
    const connect = async () => {
        abort = new AbortController();
        const response = await fetch(`${url}/v2/runtime/native`, { headers: { Authorization: `Bearer ${runtimeToken}` }, signal: abort.signal });
        channel = response.headers.get("x-lumio-native-channel")!;
        reading = (async () => { const reader = response.body!.getReader(), decoder = new TextDecoder(); let buffer = ""; try {
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done)
                    break;
                buffer += decoder.decode(chunk.value, { stream: true });
                let end: number;
                while ((end = buffer.indexOf("\n")) >= 0) {
                    const line = buffer.slice(0, end);
                    buffer = buffer.slice(end + 1);
                    if (line.trim()) {
                        const c = NativeRuntimeCommand.parse(JSON.parse(line));
                        if (c.type === "connection_auth") {
                            if (!accounts) throw new Error("Unexpected auth command");
                            await post({ type: "connection_auth", command: c.command, connection: c.connection, owner: c.owner, view: await accounts.request(c) });
                            continue;
                        }
                        if (c.type === "connection_usage") {
                            if (!accounts || !options.connectionUsage) throw new Error("Unexpected quota command");
                            await post({ type: "connection_usage", command: c.command, connection: c.connection,
                                result: await accounts.usage(c.connection, c.owner) });
                            continue;
                        }
                        if (c.type === "claude_usage" || c.type === "antigravity_usage") throw new Error("Unexpected quota command");
                        if (options.official && c.type === "open") {
                            const home = join(local, "native", c.session.id, "codex");
                            await mkdir(home, { recursive: true, mode: 0o700 });
                            const auth = join(home, "auth.json");
                            if (!await stat(auth).catch(() => undefined)) {
                                await copyFile(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"), auth);
                                await chmod(auth, 0o600);
                            }
                        }
                        if (c.type==="workspace") {
                            if (!options.workspace) throw Error("unnegotiated workspace");
                            const {runWorkspaceScript} = await import("../packages/platform/src/workspace.ts");
                            await post({type:"workspace_result",command:c.command,result:await runWorkspaceScript(c.program)});
                            continue;
                        }
                        if(c.type==="synthesize") throw Error("unnegotiated synthesis");
                        await manager.receive(c);
                    }
                }
            }
        }
        catch { }
        finally {
            await reader.cancel().catch(() => { });
            reader.releaseLock();
        } })();
        await post({ type: "hello", ...(options.workspace && response.headers.get("x-lumio-workspace")==="1" && {workspace:true}), protocol: 1, instance: "synthetic-runtime-instance", version: "1", isolation: "macos-seatbelt",
            ...(accounts ? { connection_auth: true, foreground: true } : {}), ...(options.connectionUsage ? { connection_usage: true } : {}) });
        await until(() => client.aiRuntimes(), r => r.some(v => v.online));
    };
    await connect();
    const connection = await client.saveAIConnection({ name: "Synthetic Codex", kind: "codex-account", host: "synthetic-runtime" }), profile = await client.saveAIProfile({ name: "Synthetic profile", connection: connection.id, engine: "codex", model: "default", thinking: "default" });
    const create = async () => { const s = NativeSession.parse(await client.createNativeSession({ request_id: `synthetic-create-${crypto.randomUUID()}`, profile: profile.id }).catch(e => { throw e; })); return until(() => client.nativeSession(s.id), v => v.view.state === "ready"); };
    const close = async () => { await manager.stop(); await accounts?.stop(); channel = undefined; abort?.abort(); await reading; await hub.stop(); store.close(); await rm(root, { recursive: true, force: true }); };
    return { actor, runtimeToken, root, local, hub, client, profile, connection, create, close, store, manager, accounts, url, owner, connect };
}
test("workspace computation requires the assigned owner and a negotiated Runtime", async () => {
  const {workspaceDigest} = await import("../packages/platform/src/workspace.ts");
  const content = "return input.length", digest = workspaceDigest(content);
  const program = {content,digest,input:"abc"};
  const legacy = await fixture({workspace:false});
  try {
    expect(await legacy.hub.modules.native.compute(legacy.owner.id,"synthetic-runtime",program)).toBeUndefined();
  } finally { await legacy.close(); }
  const f = await fixture({workspace:true});
  try {
    const compute = (owner:string,target:string)=>f.hub.modules.native.compute(owner,target,program);
    expect(await compute("other","synthetic-runtime")).toBeUndefined();
    expect(await compute(f.owner.id,"unknown")).toBeUndefined();
    expect(await compute(f.owner.id,"synthetic-runtime")).toEqual({ok:true,digest,json:"3"});
  } finally { await f.close(); }
});
test("native steering binds expected turn and distinguishes timeout, stale acknowledgement and rejection",async()=>{
  const run=(request:Parameters<typeof steerNative>[0]["request"])=>steerNative({request},"thread","native","extra");
  expect(await run(async(method,params)=>{
    expect(method).toBe("turn/steer");
    expect(params).toMatchObject({threadId:"thread",expectedTurnId:"native"});
    return {turnId:"native"};
  })).toBe("delivered");
  expect(await run(async()=>({turnId:"another"}))).toBe("unknown");
  expect(await run(async()=>{throw new NativeError("native.timeout")})).toBe("unknown");
  expect(await run(async()=>{throw new NativeError("native.rpc_failed")})).toBe("rejected");
});

test("foreground coordinates independent research only on demand and can steer multiple jobs", async () => {
  const f = await fixture({ connectionAuth:true, codexVersion:"0.177.1" });
  try {
    const {client,hub,owner}=f;
    const {ai}=hub.modules;
    await client.nativeConnectionAction(f.connection.id,{request_id:crypto.randomUUID(),action:"login"});
    await until(()=>client.nativeConnection(f.connection.id),v=>v.state==="ready");
    const connection=ai.connection(owner.id,{name:"Fast",kind:"openai-compatible",host:"hub",base_url:"https://fixture.example/v1"});
    const fast=ai.profile(owner.id,{name:"Fast",connection:connection.id,engine:"lumio",model:"fast"});
    const selected=ai.model(owner.id,fast.id);
    spyOn(ai,"model").mockReturnValue(selected);
    let calls=0;
    let routed: string[] = [];
    let operation="follow";
    let simple=false;
    let synthesis="";
    let interrupt=false;
    spyOn(selected.model,"complete").mockImplementation(async input => {
      if(input.messages[0]?.content.startsWith("You are Lumio, the user")) {
        if(JSON.parse(input.messages.at(-1)!.content).no_result) return {content:JSON.stringify({action:"silent"}),tool_calls:[]};
        synthesis=input.messages.at(-1)!.content;
        if(interrupt) {
          interrupt=false;
          await accept("new qualification");
          return {content:JSON.stringify({action:"say",content:"Obsolete proposal"}),tool_calls:[]};
        }
        return {content:JSON.stringify({action:"say",content:"Revised finding"}),tool_calls:[]};
      }
      if (input.messages.at(-1)?.role==="tool") return {content:routed.length?"":"fast-only response",tool_calls:[]};
      if (calls===3) {
        const request=JSON.parse(input.messages.at(-1)!.content);
        expect(request.research_result.answer).toBe("new evidence");
        expect(request.user_message).toBe("wait for this one");
      }
      if (calls===1) expect(input.messages.at(-1)?.content).toContain("response_role");
      if (calls===0) expect(input.messages.at(-1)?.content).not.toContain("response_role");
      calls++;
      if (!simple && input.tools.some(t=>t.name==="research__coordinate")) {
        if (routed.length) {
          const listed=JSON.parse(input.messages.at(-1)!.content).ongoing_research;
          expect(listed.map((item:{job:string})=>item.job)).toEqual(expect.arrayContaining(routed));
        }
        return {content:"",tool_calls:[{id:crypto.randomUUID(),name:"research__coordinate",
          args:routed.length?{op:operation,jobs:routed}:{op:"start"}}]};
      }
      return {content:"fast-only response",tool_calls:[]};
    });
    const {conversation}=await client.assistantMain(crypto.randomUUID());
    const bind=async(mode?:"observe"|"answer")=>client.setForeground({request_id:crypto.randomUUID(),
      expected_revision:(await client.foreground()).revision,profile:fast.id,
      ...(mode && {parallel:{profile:f.profile.id,mode}})});
    const accept=async(message:string,desk="free")=>{
      const data={request_id:crypto.randomUUID(),message,conversation,focus:{selected:[],scene:{desk,displayed:[],
        captured_at:new Date().toISOString(),revision:0,timezone:"UTC"}}};
      await client.mainInputs({...data,action:"accept",attachments:0,sent:new Date().toISOString()});
      return {...data,keep_running:true as const,workbench_receipts:true as const};
    };
    const updates=async()=> (await client.discussion({conversation,research_only:true})).updates!;
    const jobs=new Jobs(hub.store);
    const post=(path:string,data:object,interactive=false)=>fetch(f.url+path,{method:"POST",headers:{...(interactive&&{"X-Lumio-Research":"1"}),
      Authorization:"Bearer "+f.runtimeToken,"Content-Type":"application/json"},body:JSON.stringify(data)});
    async function claim(job:string,interactive=false) {
      expect(hub.store.readingReady!(jobs.get(job))).toBe(true);
      jobs.ack(f.actor.id,[job],new Date());
      const lease=jobs.get(job).spec.lease;
      const send=(output?:string)=>post("/v2/runtime/reading",{job,lease,output},interactive);
      const packet=ReadingWork.parse(await (await send()).json());
      expect((await send()).ok).toBe(false);
      return {packet,send,finish:()=>post("/v1/runtime/results",{job,lease,status:"done",finished:new Date().toISOString()})};
    }
    const old=await accept("before consent");
    const binding=await bind("observe");
    expect(binding.parallel?.mode).toBe("observe");
    await client.assistantChat(old);
    expect(await updates()).toHaveLength(0);
    const a=await accept("find a counterexample");
    await client.assistantChat(a);
    await client.assistantChat(a);
    const first=(await updates())[0]!;
    const worker=await claim(first.job,true);
    expect(worker.packet.system).toContain("For no useful contribution");
    const supplemental=async(kind:"research"|"after",message:string)=> (await client.mainInputs({
      request_id:crypto.randomUUID(),conversation,message,action:"accept",attachments:0,sent:new Date().toISOString(),
      reply_to:{request_id:a.request_id,role:"user"},route:{kind,job:first.job}
    })).items[0]!;
    const supplement=await supplemental("research","test the alternative");
    const dependency=await supplemental("after","wait for this one");
    expect(supplement.delivery).toBe("pending");
    expect(dependency.delivery).toBe("blocked");
    const control=(command:object,turn="native",lease=jobs.get(first.job).spec.lease)=>post("/v2/runtime/research",{
      thread:"thread",turn,job:first.job,lease,command
    });
    expect((await control({op:"poll"},"wrong","x".repeat(24))).ok).toBe(false);
    expect(ResearchControlResult.parse(await (await control({op:"poll"})).json()).input?.seq).toBe(supplement.seq);
    expect((await control({op:"poll"},"wrong")).ok).toBe(false);
    expect(ResearchControlResult.parse(await (await control({op:"poll"})).json()).input).toBeUndefined();
    expect((await control({op:"tool",name:"list",args:"{}",call:"call"})).ok).toBe(false);
    const ack={op:"ack",seq:supplement.seq,status:"delivered"};
    expect(ResearchControlResult.parse(await (await control(ack)).json()).ok).toBe(true);
    expect(ResearchControlResult.parse(await (await control(ack)).json()).ok).toBe(false);
    await supplemental("research","lost acknowledgement");
    await control({op:"poll"});
    const actions=new ResearchActions(hub.store,()=>[]);
    const tool={spec:{name:"writing__save"},effect:"write"} as Parameters<typeof actions.execute>[3];
    const turn=hub.modules.research.row(first.job)!.turn;
    let writes=0;
    const submit=(role:"fast"|"research",args:object)=>actions.execute(turn,role,crypto.randomUUID(),tool,{...args},async()=>++writes);
    await Promise.all([submit("fast",{a:1,b:2}),submit("research",{b:2,a:1})]);
    await submit("fast",{b:2,a:1});
    expect(writes).toBe(1);
    expect(actions.receipts(turn).map(r=>r.state)).toEqual(["done","shared","shared"]);
    const importer={...tool,spec:{...tool.spec,name:"capture__import_link"}};
    for(const url of ["https://arxiv.org/abs/2005.11401","https://arxiv.org/pdf/2005.11401.pdf"])
      await actions.execute(turn,"research",crypto.randomUUID(),importer,{url},async()=>++writes);
    expect(writes).toBe(2);
    const dispatch={...tool,spec:{...tool.spec,name:"work__task__dispatch"}};
    await expect(actions.execute(turn,"research","uncertain",dispatch,{task:"sample"},async()=>{throw Error("lost")})).rejects.toThrow("lost");
    await actions.execute(turn,"fast","other",dispatch,{task:"sample"},async()=>++writes);
    expect(writes).toBe(2);
    expect(actions.receipts(turn).slice(-2).map(a=>a.state)).toEqual(["unknown","shared"]);
    // A second role using a different task ID must not launch another job.
    await actions.execute(turn,"fast","duplicate",dispatch,{task:"other-id"},async()=>++writes);
    expect(writes).toBe(2);
    expect(worker.packet.route.method).toBe("codex");
    expect(worker.packet.input).toContain(a.message);
    expect((await updates())[0]?.preview).toBe(a.message);
    expect(worker.packet.input).not.toContain(old.message);
    expect(worker.packet.input).not.toContain("fast-only response");
    const b=await accept("what is running","desk_00000000000000000000000001");
    expect((await client.assistantChat(b)).turn.status).toBe("done");
    expect(calls).toBe(3);
    const otherTurn=hub.modules.research.row((await updates())[0]!.job)!.turn;
    const create={...tool,spec:{...tool.spec,name:"work__task__create"}};
    let work=0;
    await actions.execute(otherTurn,"research","new-task",create,{title:"work"},async()=>++work);
    await actions.execute(otherTurn,"fast","resume",dispatch,{task:"prior"},async()=>++work);
    await actions.execute(otherTurn,"research","start",dispatch,{task:"created"},async()=>++work);
    expect(work).toBe(2);
    expect(actions.receipts(otherTurn).slice(-3).map(a=>a.state)).toEqual(["done","shared","done"]);
    const saveDiscussion={...tool,spec:{...tool.spec,name:"knowledge__idea__save_discussion"}};
    let notes=0;
    await actions.execute(otherTurn,"research","new",tool,{title:"different request"},async()=>++notes);
    await actions.execute(otherTurn,"fast","legacy",saveDiscussion,{},async()=>++notes);
    expect(notes).toBe(1);
    expect(actions.receipts(otherTurn).map(a=>a.state)).toEqual(["done","shared","done","done","shared"]);
    expect((await updates())[1]!.state).toBe("running");
    const answer={answer:"new evidence",basis:"from the question",citations:[first.seq]};
    expect((await worker.send("not-json")).status).toBe(409);
    expect((await worker.send(JSON.stringify({...answer,citations:[99]}))).ok).toBe(false);
    expect((await worker.send(JSON.stringify({...answer,tool_calls:[{name:"topic__manage"}]}))).ok).toBe(false);
    expect((await worker.send(JSON.stringify(answer))).ok).toBe(true);
    expect((await worker.finish()).ok).toBe(true);
    const page=await client.discussion({conversation});
    expect(page.items[1]?.research?.output).toEqual(answer);
    expect(page.items[1]?.deliveries?.map(d=>d.state)).toEqual(["delivered","next","unknown"]);

    expect(page.items[1]?.answer?.content).toBe("fast-only response");
    const second=await claim((await updates())[0]!.job);
    expect(second.packet.input).not.toContain(a.message);
    const resumed=await client.assistantChat({conversation,request_id:dependency.request_id,keep_running:true,workbench_receipts:true,
      message:"wait for this one",reply_to:{role:"user",request_id:a.request_id}});
    expect(resumed.turn.status).toBe("done");
    const due=(await updates()).find(r=>r.request_id===dependency.request_id)!;
    const downstream=await claim(due.job);
    expect(JSON.parse(downstream.packet.input).dependency).toEqual({seq:first.seq,answer:"new evidence"});
    await client.cancelJob(due.job);
    await bind("answer");
    expect((await second.send(JSON.stringify(answer))).ok).toBe(false);
    const c=await accept("third");
    await client.assistantChat(c);
    const third=(await updates())[0]!;
    expect(third.mode).toBe("answer");
    const silent=await claim(third.job);
    expect(silent.packet.system).toContain("Return a nonempty answer");
    expect((await silent.send(JSON.stringify({answer:"",basis:"",citations:[]}))).ok).toBe(true);
    expect((await silent.finish()).ok).toBe(true);
    expect((await updates())[0]?.state).toBe("silent");
    for(let n=0;n<8;n++) await hub.modules.delivery.drain();
    const emptyReport=hub.modules.delivery.recent(owner.id,conversation);
    expect(emptyReport).toMatchObject([{job:third.job}]);
    expect(emptyReport[0]?.content).toMatch(/without a usable answer|没有返回可用/);
    simple=true;
    await client.assistantChat(await accept("simple question"));
    expect(await updates()).toHaveLength(4);
    simple=false;
    const follow=await accept("follow-up");
    await client.assistantChat(follow);
    const last=await claim((await updates())[0]!.job);
    expect(last.packet.input).toContain(c.message);
    expect(last.packet.input).not.toContain(a.message);
    expect(last.packet.input).toContain("simple question");
    expect(last.packet.input).toContain("fast-only response");
    await client.cancelJob(last.packet.job);
    expect((await last.send(JSON.stringify(answer))).ok).toBe(false);
    expect((await updates())[0]?.state).toBe("cancelled");
    const activeJobs=[];
    for(const title of ["evidence A","evidence B"]) {
      await client.assistantChat(await accept(title));
      activeJobs.push((await updates())[0]!.job);
    }
    routed=activeJobs;
    const clarification=await accept("Both need a control group");
    const round=await client.assistantChat(clarification);
    expect(round.turn.status).toBe("done");
    expect(round.messages.some(m=>m.role==="assistant" && m.content.trim())).toBe(false);
    expect(await updates()).toHaveLength(7);
    let effects=0;
    await actions.execute(round.turn.id,"fast","follow",tool,{text:"same revision"},async()=>++effects);
    for (const job of activeJobs) {
      await claim(job,true);
      const row=hub.modules.research.row(job)!;
      await actions.execute(row.turn,"research","follow",tool,{text:"same revision"},async()=>++effects);
      const deliveries=hub.modules.assistantStore.inputs.deliveries;
      expect(deliveries.list(row.turn,"research")[0]?.text).toBe(clarification.message);
      const steer=(command:object)=>post("/v2/runtime/research",{
        thread:"thread",turn:"native",job,lease:jobs.get(job).spec.lease,command
      });
      const sent=ResearchControlResult.parse(await (await steer({op:"poll"})).json()).input!;
      expect(sent.text).toContain(clarification.message);
      expect(sent.text).toContain("fast-only response");
      expect(hub.modules.research.question(job)).toMatchObject({version:sent.seq,covered:row.seq});
      expect((await steer({op:"ack",seq:sent.seq,status:"delivered"})).ok).toBe(true);
      expect(hub.modules.research.question(job)).toMatchObject({version:sent.seq,covered:sent.seq});
    }
    expect(effects).toBe(1);
    // A worker accepted after the follow-up might lack the interactive capability.
    // Resume this question once after the transport declines to take the addition.
    routed=[];
    await client.assistantChat(await accept("legacy worker"));
    const legacy=(await updates())[0]!;
    routed=[legacy.job];
    const add=await accept("narrow scope to two sources");
    await client.assistantChat(add);
    await claim(legacy.job,false);
    hub.modules.research.expire();
    hub.modules.research.expire();
    const resumedJob=(await updates()).find(r=>r.request_id===add.request_id)!;
    expect(hub.modules.research.question(resumedJob.job)).toMatchObject({id:legacy.job,covered:resumedJob.seq});
    expect(hub.modules.research.question(legacy.job)).toMatchObject({version:resumedJob.seq,covered:legacy.seq});
    const resumedWorker=await claim(resumedJob.job);
    expect(resumedWorker.packet.input).toContain("legacy worker");
    expect(resumedWorker.packet.input).toContain(add.message);
    interrupt=true;
    expect((await resumedWorker.send(JSON.stringify({answer:"private candidate",basis:"source",citations:[resumedJob.seq]}))).ok).toBe(true);
    expect((await resumedWorker.finish()).ok).toBe(true);
    for(let n=0;n<15 && !synthesis;n++) await hub.modules.delivery.drain();
    expect(synthesis).toContain("private candidate");
    expect(hub.modules.delivery.recent(owner.id,conversation)).toEqual(emptyReport);
    const extra=(await client.mainInputs({action:"list",conversation,pending:true,text:true})).items.find(r=>r.input?.message==="new qualification")!;
    simple=true;
    const extraInput=extra.input!;
    await client.assistantChat({conversation,request_id:extraInput.request_id,message:extraInput.message,focus:extraInput.focus,keep_running:true,workbench_receipts:true});
    hub.store.db.query("UPDATE assistant_findings SET due=0 WHERE job=?").run(resumedJob.job);
    await hub.modules.delivery.drain();
    const published=(await client.discussion({conversation,research_only:true})).utterances!;
    expect(synthesis).toContain("new qualification");
    expect(published).toMatchObject([...emptyReport,{content:"Revised finding",request_id:add.request_id}]);
    expect(JSON.stringify(published)).not.toContain("private candidate");
    simple=false;
    routed=[resumedJob.job];
    const lookup=hub.modules.delivery.tool(owner.id,conversation);
    const context={owner:owner.id,actor:hub.store.assistantActor().id,request:crypto.randomUUID()};
    expect(await lookup.execute({job:resumedJob.job},context)).toMatchObject({
      job:resumedJob.job,source_turn:hub.modules.research.row(resumedJob.job)!.turn,
      output:{answer:"private candidate"}});
    expect(await lookup.execute({job:resumedJob.job},{...context,owner:"other"})).toMatchObject({unavailable:true});
    operation="send";
    const late=await client.assistantChat(await accept("only send if still running"));
    expect(hub.modules.assistantStore.calls(late.turn.id).at(-1)?.result).toMatchObject({
      accepted:false,results:[{job:resumedJob.job,state:"ended"}]});
    hub.modules.research.expire();
    expect(hub.store.db.query("SELECT job FROM parallel_research WHERE turn=?").get(late.turn.id)).toBeNull();
    routed=[];
    await bind();
    await client.assistantChat(await accept("single"));
    expect(await updates()).toHaveLength(9);
    await bind("answer");
    await client.assistantChat(await accept("new inquiry"));
    routed=[(await updates())[0]!.job];
    const sendOnly=await client.assistantChat(await accept("do not restart"));
    await claim(routed[0]!,false);
    hub.modules.research.expire();
    expect(hub.store.db.query("SELECT job FROM parallel_research WHERE turn=?").get(sendOnly.turn.id)).toBeNull();
  } finally { await f.close(); }
});

test("foreground: confirmed stop discards the broken thread, retains the binding and never replays a turn", async () => {
    const f = await fixture({ connectionAuth: true, codexVersion: "0.177.1" });
    try {
        const main = await f.client.assistantMain(crypto.randomUUID());
        await f.client.nativeConnectionAction(f.connection.id, { request_id: crypto.randomUUID(), action: "login" });
        await until(() => f.client.nativeConnection(f.connection.id), v => v.state === "ready");
        const { revision } = await f.client.foreground();
        const { session } = await f.client.setForeground({ request_id: crypto.randomUUID(), expected_revision: revision, profile: f.profile.id });
        const chat = (message: string) => f.client.assistantChat({request_id:crypto.randomUUID(),conversation:main.conversation,message});
        const before = await f.client.nativeSession(session!);
        const result = await chat("MODEL_FAILURE");
        expect(result.turn).toMatchObject({status:"failed",error:"native.model_failed"});
        expect(await f.client.nativeSession(session!)).toMatchObject({quarantined:false,view:{state:"offline",stopped:true}});
        expect(f.store.get(session!)?.thread).toBeUndefined();
        expect((await chat("NEXT")).turn.status).toBe("done");
        expect((await f.client.nativeSession(session!)).view.instance).not.toBe(before.view.instance);
        const saved = JSON.parse(await readFile(join(f.local, "native", session!, "codex/fixture-state.json"), "utf8"));
        expect(saved.calls).toBe(2);
        const failed = await chat("TOOL_MODEL_FAILURE");
        expect(failed.turn).toMatchObject({ status:"failed", error:"native.interrupted" });
        expect(await f.client.nativeSession(session!)).toMatchObject({quarantined:false,view:{state:"offline",stopped:true}});
        expect(f.store.get(session!)?.thread).toBeUndefined();
        expect((await chat("NEXT_AFTER_TOOL")).turn.status).toBe("done");
        expect((await f.client.foreground()).session).toBe(session!);
        expect(JSON.parse(await readFile(join(f.local,"native",session!,"codex/fixture-state.json"),"utf8")).calls).toBe(4);
    } finally { await f.close(); }
}, 25000);

test("foreground: full Hub and Runtime channel delivers dynamic context twice and switches back without losing messages", async () => {
    const f = await fixture({ connectionAuth: true, codexVersion: "0.177.1" });
    try {
        const main = await f.client.assistantMain(crypto.randomUUID());
        await f.client.nativeConnectionAction(f.connection.id, { request_id: crypto.randomUUID(), action: "login" });
        await until(() => f.client.nativeConnection(f.connection.id), v => v.state === "ready");
        const current = await f.client.foreground();
        const binding = await f.client.setForeground({ request_id: crypto.randomUUID(), expected_revision: current.revision, profile: f.profile.id });
        expect(binding.state).toBe("ready");
        // Lose the preflight process before sending the first real message.
        await f.client.nativeAction(binding.session!, { action: "idle" });
        await until(() => f.client.nativeSession(binding.session!), s => s.view.state === "offline");
        const chat = (message: string) => f.client.assistantChat({request_id:crypto.randomUUID(),conversation:main.conversation,message});
        const first = await chat("REMEMBER FIRST_PAPER");
        expect(first.turn.status).toBe("done");
        expect(first.messages.at(-1)?.content).toBe("SYNTHETIC_OK");
        await f.client.nativeAction(binding.session!, { action: "idle" });
        await until(() => f.client.nativeSession(binding.session!), s => s.view.state === "offline");
        expect((await chat("RECALL")).messages.at(-1)?.content).toBe("FIRST_PAPER");
        const request_id = crypto.randomUUID();
        const pending = (async () => {
            const stream = f.client.assistantEvents({ request_id, conversation: main.conversation, message: "WAIT", keep_running: true }, undefined, true);
            for await (const event of stream) if (event.type === "error") return event.error;
            throw new Error("Missing cancellation event");
        })();
        await until(() => f.client.nativeSession(binding.session!), s => s.view.state === "running");
        await f.client.stopAssistantChat({ request_id, conversation: main.conversation });
        const notice = await pending;
        const { latest_turn } = await f.client.conversationMessages(main.conversation, { include_latest_turn: true });
        expect(latest_turn?.status).toBe("cancelled");
        expect(["Turn cancelled", "本轮已取消"]).toContain(notice);
        expect(latest_turn?.error).toBe(notice);
        expect((await f.client.nativeSession(binding.session!)).quarantined).toBe(false);
        const cleared = await f.client.setForeground({request_id:crypto.randomUUID(),expected_revision:binding.revision,profile:null});
        expect(cleared.state).toBe("default");
        expect((await f.client.assistantMain(crypto.randomUUID())).conversation).toBe(main.conversation);
    } finally { await f.close(); }
}, 25000);

test.each(["0.166.0", "0.169.0", "0.177.1"])("Codex %s quota is negotiated, read without a chat and cleared at logout", async codexVersion => {
    const f = await fixture({ connectionAuth: true, connectionUsage: true, codexVersion });
    try {
        const id = f.connection.id;
        expect((await f.client.refreshAIUsage(id)).status).toBe("credentials");
        const login = await f.client.nativeConnectionAction(id, { request_id: "fixture-usage-login", action: "login" });
        expect(login.state).toBe("authorizing");
        await until(() => f.client.nativeConnection(id), view => view.state === "ready");
        const view = await f.client.refreshAIUsage(id);
        expect(view.status).toBe("ready");
        expect(view.snapshot).toMatchObject({ source: "codex", windows: [
            { id: "codex:primary", used_percent: 20, minutes: 300 },
            { id: "codex:secondary", used_percent: 91, minutes: 10080 },
            { id: "other:primary", label: "Synthetic model limit", used_percent: 35 },
        ] });
        expect(await f.client.nativeSessions()).toEqual([]);
        await f.client.nativeConnectionAction(id, { request_id: "fixture-usage-logout", action: "logout" });
        expect((await f.client.aiUsage())[0]).toMatchObject({ status: "credentials" });
        expect((await f.client.aiUsage())[0]?.snapshot).toBeUndefined();
    } finally { await f.close(); }
}, 20_000);
test("Codex account login rejects an unverified CLI version", async () => {
    const f = await fixture({ connectionAuth: true, codexVersion: "0.170.0" });
    try {
        const view = await f.client.nativeConnectionAction(f.connection.id, { request_id: "fixture-unsupported-version", action: "login" });
        expect(view).toMatchObject({ state: "error", error: "native.version_unsupported" });
    } finally { await f.close(); }
}, 20_000);
test("native conversation keeps one official thread, dynamic model settings, idempotency and owner boundary", async () => {
    const f = await fixture();
    try {
        const s = await f.create();
        expect(s.view.models[0]?.efforts).toContain("medium");
        const input = { request_id: "synthetic-native-first-1234", conversation: s.conversation, message: "REMEMBER SYNTHETIC_CODE" };
        expect((await f.client.assistantChat(input)).turn.status).toBe("done");
        const repeated = await f.client.assistantChat(input);
        expect(repeated.turn.status).toBe("done");
        const result = await f.client.assistantChat({ request_id: "synthetic-native-second-1234", conversation: s.conversation, message: "RECALL", model: "gpt-6.1-terra", effort: "medium" });
        expect(result.messages.some(m => m.content === "SYNTHETIC_CODE")).toBe(true);
        const saved = JSON.parse(await readFile(join(f.local, "native", s.id, "codex/fixture-state.json"), "utf8"));
        expect(saved.calls).toBe(2);
        const foreign = f.hub.store.createActor("synthetic-other", "human"), token = f.hub.store.createToken("synthetic-other", foreign.name);
        const other = createClient({ url: f.url, token });
        await expect(other.nativeSession(s.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
        const events = await f.client.nativeEvents(s.id);
        expect(new Set(events.map(e => e.sequence)).size).toBe(events.length);
        expect(events.some(e => e.event.type === "reasoning")).toBe(true);
    }
    finally {
        await f.close();
    }
}, 20000);
test("native approvals bind to the original instance and are never permanent rules", async () => {
    const f = await fixture();
    try {
        const s = await f.create();
        const result = f.client.assistantChat({ request_id: "synthetic-approval-round-1234", conversation: s.conversation, message: "APPROVE" });
        const pending = await until(() => f.client.nativeSession(s.id), s => !!s.view.approval);
        const a = pending.view.approval!;
        await expect(f.client.nativeAction(s.id, { action: "approval", approval: a.id, instance: "wrong-instance", accept: true })).rejects.toMatchObject({ code: "CONFLICT" });
        await f.client.nativeAction(s.id, { action: "approval", approval: a.id, instance: a.instance, accept: true });
        expect((await result).turn.status).toBe("done");
        await expect(f.client.nativeAction(s.id, { action: "approval", approval: a.id, instance: a.instance, accept: true })).rejects.toMatchObject({ code: "CONFLICT" });
        const saved = JSON.parse(await readFile(join(f.local, "native", s.id, "codex/fixture-state.json"), "utf8"));
        expect(saved.approvals).toBe(1);
    }
    finally {
        await f.close();
    }
}, 20000);
test("lost turn acceptance becomes unknown, does not replay, and blocks replacement sessions", async () => {
    const f = await fixture();
    try {
        const s = await f.create();
        const result = await f.client.assistantChat({ request_id: "synthetic-lost-accept-1234", conversation: s.conversation, message: "NO_ACK" });
        expect(result.turn.status).toBe("unknown");
        const state = await until(() => f.client.nativeSession(s.id), v => v.quarantined);
        expect(state.view.state).toBe("unknown");
        await expect(f.client.assistantChat({ request_id: "synthetic-after-unknown-1234", conversation: s.conversation, message: "Do not repeat" })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(f.create()).rejects.toMatchObject({ code: "CONFLICT" });
        const saved = JSON.parse(await readFile(join(f.local, "native", s.id, "codex/fixture-state.json"), "utf8"));
        expect(saved.calls).toBe(1);
    }
    finally {
        await f.close();
    }
}, 20000);
test("native session credentials cannot authorize normal human or runtime endpoints", async () => {
    const f = await fixture();
    try {
        const s = await f.create(), token = f.store.get(s.id)!.token;
        const response = await fetch(`${f.url}/v2/work/tasks`, { headers: { Authorization: `Bearer ${token}` } });
        expect(response.status).toBe(401);
        const tools = await fetch(`${f.url}/v2/native-mcp/${s.id}/tools`, { headers: { Authorization: `Bearer ${token}` } });
        expect(tools.ok).toBe(true);
        const call = await fetch(`${f.url}/v2/native-mcp/${s.id}/call`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ request_id: "synthetic-unbound-tool-1234", tool: "work_task_list", args: {} }) });
        expect(call.status).toBe(403);
    }
    finally {
        await f.close();
    }
}, 20000);
test.skipIf(process.env.LUMIO_NATIVE_LIVE !== "1")("official Codex: protected environment, native history recovery, and real Lumio MCP", async () => {
    const f = await fixture({ official: true });
    try {
        const s = await f.create();
        expect(["codex-cli 0.166.0", "codex-cli 0.177.1"]).toContain(s.view.version ?? "");
        const first = await f.client.assistantChat({ request_id: "live-synthetic-native-first-1234", conversation: s.conversation, message: "Remember the synthetic codeword SYNTHETIC_NATIVE. Reply only ACK. Do not use tools." });
        expect(first.turn.status).toBe("done");
        await f.manager.disconnect();
        await until(() => f.client.nativeSession(s.id), s => s.view.state === "offline");
        await f.client.nativeAction(s.id, { action: "resume" });
        const resumed = await until(() => f.client.nativeSession(s.id), s => s.view.state === "ready");
        expect(resumed.view.thread).toBe(s.view.thread);
        const second = await f.client.assistantChat({ request_id: "live-synthetic-native-second-1234", conversation: s.conversation, message: "Reply only the synthetic codeword from before. Do not use tools." });
        expect(second.messages.some(m => m.role === "assistant" && m.content.includes("SYNTHETIC_NATIVE"))).toBe(true);
        let pending = true;
        const seen = new Set<string>();
        const approver = (async () => { while (pending) {
            const view = await f.client.nativeSession(s.id);
            const a = view.view.approval;
            if (a && !seen.has(a.id)) {
                seen.add(a.id);
                await f.client.nativeAction(s.id, { action: "approval", approval: a.id, instance: a.instance, accept: a.method === "mcp" });
            }
            await Bun.sleep(100);
        } })();
        try {
            const result = await f.client.assistantChat({ request_id: "live-synthetic-native-mcp-1234", conversation: s.conversation, message: "Use the Lumio work__task__list MCP tool with empty arguments once, then reply only SYNTHETIC_MCP_OK. Do not use shell, files, or any write tool." });
            expect(result.turn.status).toBe("done");
            expect(f.hub.modules.assistantStore.calls(result.turn.id).some(c => c.capability === "work.task.list" && c.status === "succeeded")).toBe(true);
        }
        finally {
            pending = false;
            await approver;
        }
    }
    finally {
        await f.close();
    }
}, 180000);
test("native MCP writes have durable receipts and retain ordinary agent permissions", async () => {
    const f = await fixture();
    try {
        const s = await f.create();
        const pending = f.client.assistantChat({ request_id: "synthetic-mcp-active-1234", conversation: s.conversation, message: "WAIT" });
        await until(() => f.client.nativeSession(s.id), s => s.view.state === "running");
        const token = f.store.get(s.id)!.token;
        const invoke = (request_id: string, tool: string, args: unknown) => fetch(`${f.url}/v2/native-mcp/${s.id}/call`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ request_id, tool, args }) });
        const request = "synthetic-mcp-once-1234", args = { title: "SYNTHETIC_NATIVE_TASK" };
        const first = await invoke(request, "work__task__create", args);
        expect(first.status).toBe(200);
        const result = WorkCommandResult.parse((await first.json() as {result:unknown}).result);
        if(result.kind!=="task")throw new Error("Synthetic task expected");
        const repeated = await invoke(request, "work__task__create", args);
        expect(await repeated.json()).toEqual({result});
        expect((await f.client.workTasks()).length).toBe(1);
        expect((await invoke(request, "work__task__create", { title: "Different" })).status).toBe(409);
        expect((await invoke("synthetic-denied-write-1234", "work__task__complete", { task: result.task.id })).status).toBe(403);
        await f.client.nativeAction(s.id, { action: "interrupt" });
        expect((await pending).turn.status).toBe("unknown");
        await until(()=>f.client.nativeSession(s.id),s=>s.view.stopped===true);
        await expect(f.client.nativeAction(s.id, { action: "resolve", resolution: "verified-complete", note: "Synthetic operator review", processes_stopped: true })).resolves.toMatchObject({ quarantined: false });
        expect((await f.client.nativeSession(s.id)).view.state).toBe("closed");
        expect((await f.create()).view.state).toBe("ready");
    }
    finally {
        await f.close();
    }
}, 20000);
test("native MCP discovers task proposals and applies them only after human approval", async () => {
    const f = await fixture();
    try {
        const created = await f.client.workCommand({ request_id: "synthetic-native-proposal-task",
            operation: { op: "work.task.create", args: { title: "Synthetic task for proposals" } } });
        if (created.kind !== "task") throw new Error("Synthetic task expected");
        const s = await f.create();
        const pending = f.client.assistantChat({ request_id: "synthetic-native-proposal-turn", conversation: s.conversation, message: "WAIT" });
        await until(() => f.client.nativeSession(s.id), session => session.view.state === "running");
        const base = f.url + "/v2/native-mcp/" + s.id;
        const headers = { Authorization: "Bearer " + f.store.get(s.id)!.token, "Content-Type": "application/json" };
        const tools = await fetch(base + "/tools", { headers });
        expect(tools.status).toBe(200);
        const catalog = await tools.json() as { tools: { name: string }[] };
        const planTool = toolName("work.task.plan.set"), dispatchTool = toolName("work.task.dispatch");
        expect(catalog.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([planTool, dispatchTool]));
        const invoke = (request_id: string, tool: string, args: unknown) => fetch(base + "/call", {
            method: "POST", headers, body: JSON.stringify({ request_id, tool, args }),
        });
        const propose = async (request: string, tool: string, args: unknown) => {
            const response = await invoke(request, tool, args);
            expect(response.status).toBe(200);
            const result = WorkCommandResult.parse((await response.json() as { result: unknown }).result);
            if (result.kind !== "proposal") throw new Error("Synthetic proposal expected");
            return result;
        };

        const task = created.task.id, target = "codex@synthetic-runtime";
        const planArgs = { task, expected_revision: created.task.revision, plan: {
            stages: [{ kind: "agent", id: "implement", agent: target, instruction: "Synthetic implementation" }],
        } };
        const plan = await propose("synthetic-native-plan", planTool, planArgs);
        expect(await propose("synthetic-native-plan", planTool, planArgs)).toEqual(plan);
        const initial = await f.client.workTask(task);
        expect(initial.task.plan).toBeUndefined();
        expect(initial.executions).toEqual([]);
        const accepted = await f.client.acceptProposal(plan.proposal);
        expect(accepted.status).toBe("accepted");
        expect(accepted.author).not.toBe(f.owner.id);
        const saved = await f.client.workTask(task);
        expect(saved.task).toMatchObject({ updated_by: accepted.author, plan: { stage: "implement", rounds: 0 } });
        expect(saved.executions).toEqual([]);

        const stale = await invoke("synthetic-native-stale-dispatch", dispatchTool, { task, to: target, expected_revision: created.task.revision });
        expect(stale.status).toBe(409);
        expect(ApiError.parse(await stale.json()).error).toMatchObject({ code: "CONFLICT", reason: "revision_conflict" });
        expect((await f.client.nativeSession(s.id)).quarantined).toBe(false);
        const delegation = await propose("synthetic-native-dispatch", dispatchTool, { task, to: target, expected_revision: saved.task.revision });
        expect((await f.client.workTask(task)).executions).toEqual([]);
        expect(await f.client.acceptProposal(delegation.proposal)).toMatchObject({ status: "accepted", author: accepted.author });
        expect((await f.client.workTask(task)).executions).toHaveLength(1);

        await f.client.nativeAction(s.id, { action: "interrupt" });
        await pending;
    } finally {
        await f.close();
    }
}, 20000);
test("native recovery refuses missing local state and changed connection configuration", async () => {
    const f = await fixture();
    try {
        const s = await f.create();
        await f.manager.disconnect();
        await until(() => f.client.nativeSession(s.id), s => s.view.state === "offline");
        f.store.db.query("DELETE FROM sessions WHERE id=?").run(s.id);
        await f.client.nativeAction(s.id, { action: "resume" });
        const failed = await until(() => f.client.nativeSession(s.id), s => s.view.state === "failed");
        expect(failed.view.error).toBe("native.state_lost");
        expect(f.store.get(s.id)?.thread).toBeUndefined();
        await f.client.saveAIConnection({ name: "Changed name", kind: "codex-account", host: "synthetic-runtime" }, f.connection.id);
        await expect(f.client.nativeAction(s.id, { action: "resume" })).rejects.toMatchObject({ code: "CONFLICT" });
    }
    finally {
        await f.close();
    }
}, 20000);

test("purging a closed native conversation clears Hub payloads and keeps late events harmless",async()=>{
 const f=await fixture();try{const s=await f.create();await f.client.assistantChat({request_id:"synthetic-purge-turn-1234",conversation:s.conversation,message:"SYNTHETIC_PURGE_CONTENT"});
 await f.client.deleteConversation(s.conversation,{request_id:"synthetic-delete-native-1234"});await until(()=>f.store.get(s.id),v=>v?.view.state==="closed");
 await f.client.purgeTrash(s.conversation,{request_id:"synthetic-purge-native-1234"});await expect(f.client.nativeSession(s.id)).rejects.toMatchObject({code:"NOT_FOUND"});
 expect(f.hub.modules.ai.store.events(s.id)).toEqual([]);expect(f.hub.modules.ai.store.deliveries(s.id)).toEqual([]);expect(f.hub.modules.ai.store.retired(s.id,s.runtime)).toBe(true);expect((await f.client.aiRuntimes())[0]?.online).toBe(true);
 }finally{await f.close();}
},20000);

test("connection sign-in authorizes two isolated chats, survives rename, and restores a cleanly cancelled chat", async () => {
    const f = await fixture({ connectionAuth: true });
    const auth = () => f.client.nativeConnection(f.connection.id);
    const action = (action: "login" | "logout", request_id = `fixture-auth-${crypto.randomUUID()}`) =>
        f.client.nativeConnectionAction(f.connection.id, { request_id, action });
    const chat = (conversation: string, message: string) => f.client.assistantChat({
        request_id: `fixture-turn-${crypto.randomUUID()}`, conversation, message,
    });
    try {
        expect((await auth()).state).toBe("signed_out");
        await expect(f.client.createNativeSession({ request_id: "fixture-native-unauthed", profile: f.profile.id })).rejects.toMatchObject({ code: "CONFLICT" });
        const loginId = "fixture-auth-idempotent";
        expect(await action("login", loginId)).toMatchObject({ state: "authorizing", login_code: "FIXTURE-ONLY" });
        const binding = (await until(auth, v => v.state === "ready")).binding!;
        expect((await action("login", loginId)).state).toBe("ready");
        const foreign = f.hub.store.createActor("unrelated-human", "human");
        const other = createClient({ url: f.url, token: f.hub.store.createToken("other", foreign.name) });
        await expect(other.nativeConnection(f.connection.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
        const access = (rejected?: string) => f.accounts!.access(f.connection.id, f.owner.id, binding, rejected);
        const first = await access();
        const rejected = new Bun.CryptoHasher("sha256").update(first.accessToken).digest("hex");
        const [refresh1, refresh2] = await Promise.all([access(rejected), access(rejected)]);
        expect(refresh1.accessToken).not.toBe(first.accessToken);
        expect(refresh2).toEqual(refresh1);
        const a = await f.create(), b = await f.create();
        expect(a.connection_auth).toEqual(binding);
        expect(b.connection_auth).toEqual(binding);
        expect((await chat(a.conversation, "REMEMBER FIXTURE_ONE")).turn.status).toBe("done");
        expect((await chat(b.conversation, "RECALL")).messages.at(-1)?.content).toBe("SYNTHETIC");
        for (const s of [a, b]) {
            expect(await stat(join(f.local, "native", s.id, "codex", "auth.json")).catch(() => null)).toBeNull();
        }
        const renamed = await f.client.saveAIConnection({ name: "Renamed", kind: "codex-account", host: "synthetic-runtime" }, f.connection.id);
        expect(renamed.revision).toBeGreaterThan(f.connection.revision);
        const pending = chat(a.conversation, "WAIT");
        await until(() => f.client.nativeSession(a.id), v => v.view.state === "running");
        await expect(action("logout")).rejects.toMatchObject({ code: "CONFLICT" });
        await f.client.nativeAction(a.id, { action: "interrupt" });
        expect((await pending).turn.status).toBe("cancelled");
        await f.client.nativeAction(a.id, { action: "idle" });
        await until(() => f.client.nativeSession(a.id), v => v.view.state === "offline");
        await f.client.nativeAction(a.id, { action: "resume" });
        await until(() => f.client.nativeSession(a.id), v => v.view.state === "ready");
        expect((await chat(a.conversation, "RECALL")).messages.at(-1)?.content).toBe("FIXTURE_ONE");
        expect((await action("logout")).state).toBe("signed_out");
        await expect(chat(a.conversation, "RECALL")).rejects.toMatchObject({ code: "CONFLICT" });
        expect((await action("login")).state).toBe("authorizing");
        expect((await until(auth, v => v.state === "ready")).binding).toMatchObject({ account: binding.account, generation: binding.generation + 1 });
        await f.client.nativeAction(a.id, { action: "resume" });
        await until(() => f.client.nativeSession(a.id), v => v.view.state === "ready");
        expect((await chat(a.conversation, "RECALL")).messages.at(-1)?.content).toBe("FIXTURE_ONE");
        const unsafe = chat(a.conversation, "WAIT UNCONFIRMED");
        await until(() => f.client.nativeEvents(a.id), events => events.some(e => e.event.type === "tool" && e.event.id === "unsafe-fixture"));
        await f.client.nativeAction(a.id, { action: "interrupt" });
        expect((await unsafe).turn.status).toBe("unknown");
        expect((await f.client.nativeSession(a.id)).quarantined).toBe(true);
    } finally { await f.close(); }
}, 25000);

test("a turn arriving during idle eviction resumes the same native thread", async () => {
    const f = await fixture({ connectionAuth: true });
    const release = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    const setTimer = globalThis.setTimeout;
    let expireIdle: (() => void) | undefined;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(setTimer, {
        apply(target, receiver, args) {
            const [callback, delay, ...callbackArgs] = args;
            if (delay === 5 * 60_000) expireIdle = () => callback(...callbackArgs);
            return Reflect.apply(target, receiver, args);
        },
    }));
    const stopRpc = NativeRpc.prototype.stop;
    const stop = spyOn(NativeRpc.prototype, "stop").mockImplementationOnce(async function (this: NativeRpc) {
        stopping.resolve();
        await release.promise;
        return stopRpc.call(this);
    });
    const receive = spyOn(f.manager, "receive");
    let pending: ReturnType<typeof f.client.assistantChat> | undefined;
    try {
        await f.client.nativeConnectionAction(f.connection.id, { action: "login", request_id: crypto.randomUUID() });
        await until(() => f.client.nativeConnection(f.connection.id), v => v.state === "ready");
        const session = await f.create();
        expect(expireIdle).toBeDefined();
        timers.mockRestore();
        expireIdle!();
        await stopping.promise;
        pending = f.client.assistantChat({
            request_id: crypto.randomUUID(),
            conversation: session.conversation,
            message: "RECALL",
        });
        await until(() => receive.mock.calls.some(([command]) => command.type === "turn"), Boolean);
        expect(f.store.get(session.id)?.view.state).toBe("ready");
        release.resolve();
        expect((await pending).turn.status).toBe("done");
        const resumed = await f.client.nativeSession(session.id);
        expect(resumed.view.state).toBe("ready");
        expect(resumed.view.thread).toBe(session.view.thread);
        expect(resumed.view.instance).not.toBe(session.view.instance);
        const saved = JSON.parse(await readFile(join(f.local, "native", session.id, "codex/fixture-state.json"), "utf8"));
        expect(saved.calls).toBe(1);
    } finally {
        release.resolve();
        await pending?.catch(() => {});
        timers.mockRestore();
        stop.mockRestore();
        receive.mockRestore();
        await f.close();
    }
}, 20_000);

test("runtime draining queues a native turn until admission resumes; open idle sessions do not count as busy", async () => {
    const f = await fixture();
    const receive = spyOn(f.manager, "receive");
    let pending: ReturnType<typeof f.client.assistantChat> | undefined;
    try {
        const session = await f.create();
        await until(() => f.manager.busy, value => !value);
        const runtime = f.hub.store.runtimes(new Date())[0]!;
        f.hub.store.runtimeVersion = "0.2.3";
        f.hub.store.registerRuntime(runtime.actor, { ...runtime.registration, features: ["self_update"], version: "0.2.2", platform: "darwin-arm64", install: "managed" }, new Date());
        const current = f.hub.store.runtimes(new Date())[0]!;
        f.hub.store.runtimeUpdates.report(current, { state: "draining", target: "0.2.3", since: new Date().toISOString() });
        receive.mockClear();
        pending = f.client.assistantChat({ request_id: crypto.randomUUID(), conversation: session.conversation, message: "RECALL" });
        await Bun.sleep(100);
        expect(receive.mock.calls.some(([command]) => command.type === "turn")).toBe(false);
        f.hub.store.runtimeUpdates.report(current, { state: "current", since: new Date().toISOString() });
        expect((await pending).turn.status).toBe("done");
        expect(receive.mock.calls.filter(([command]) => command.type === "turn")).toHaveLength(1);
        await until(() => f.manager.busy, value => !value);
    } finally {
        const runtime = f.hub.store.runtimes(new Date())[0];
        if (runtime) f.hub.store.runtimeUpdates.report(runtime, { state: "current", since: new Date().toISOString() });
        await pending?.catch(() => {}); receive.mockRestore(); await f.close();
    }
}, 20_000);

test("foreground MCP reports work conflicts, recovers a committed receipt and fences only the unresolved write", async () => {
    const f = await fixture({connectionAuth:true, codexVersion:"0.177.1"});
    try {
        const {conversation} = await f.client.assistantMain(crypto.randomUUID());
        await f.client.nativeConnectionAction(f.connection.id,{request_id:crypto.randomUUID(),action:"login"});
        await until(()=>f.client.nativeConnection(f.connection.id),v=>v.state==="ready");
        const {session} = await f.client.setForeground({request_id:crypto.randomUUID(),expected_revision:(await f.client.foreground()).revision,profile:f.profile.id});
        const request_id = crypto.randomUUID();
        const pending = f.client.assistantChat({conversation,request_id,message:"WAIT",keep_running:true});
        await until(()=>f.client.nativeSession(session!),s=>s.view.state==="running");
        const token = f.store.get(session!)!.token;
        const invoke = async (name:string, args:unknown) => {
          const r = await fetch(`${f.url}/v2/native-mcp/${session}/call`,{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
            body:JSON.stringify({request_id:crypto.randomUUID(),tool:"tools__invoke",args:{name,args}})});
          return await r.json() as {result?:unknown};
        };
        const create = (title:string)=>invoke("work__task__create",{title});
        const first = await create("Synthetic first");
        const created = WorkCommandResult.parse(first.result);
        if (created.kind!=="task") throw new Error("Missing task");
        expect(await invoke("work__task__hand",{task:created.task.id,expected_revision:99,to:"human"}))
          .toMatchObject({result:{error:"index.task_changed_reload_before_saving"}});
        const commands = f.hub.modules.workCommands;
        // Commit in a separate transaction, then simulate a lost response.
        const prepare = commands.topics.prepare.bind(commands.topics);
        const lost = spyOn(commands.topics,"prepare");
        try {
          lost.mockImplementationOnce(async (operation,identity,source) => {
            const check = await prepare(operation,identity,source);
            const call = f.hub.modules.assistantStore.calls(source!.turn).at(-1)!;
            commands.execute({request_id:call.id,operation},identity,undefined,source,check);
            throw new Error("lost reply");
          });
          expect(await create("Committed")).toMatchObject({result:{committed:true,recovered:true}});
        } finally {lost.mockRestore();}
        const mock = spyOn(commands,"execute");
        try {
          mock.mockImplementationOnce(() => {throw new Error("uncertain");});
          expect(await create("Unconfirmed")).toMatchObject({result:{error:"native.write_uncertain"}});
          expect(await create("Unconfirmed")).toMatchObject({result:{error:"native.write_uncertain"}});
          expect(mock).toHaveBeenCalledTimes(1);
          expect(await create("Other")).toMatchObject({result:{kind:"task"}});
        } finally {mock.mockRestore();}
        expect((await f.client.nativeSession(session!)).quarantined).toBe(false);
        await f.client.stopAssistantChat({request_id,conversation});
        await pending;
        expect((await f.client.assistantChat({conversation,request_id:crypto.randomUUID(),message:"NEXT"})).turn.status).toBe("done");
    } finally {await f.close();}
}, 25000);
