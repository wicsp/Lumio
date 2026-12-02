import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GitHubAccountView, WorkCommandResult } from "@lumio/schema";
import { readConfig } from "../src/config.ts";
import { GitHubOwner } from "../src/github-owner.ts";
import { startHub } from "../src/server.ts";
import { HubStore } from "../src/store.ts";
import type { GitHubProjectApp } from "../src/github-project-app.ts";

test("one owner connection serves three projects, with per-project unlink, remote revocation and global disconnect", async () => {
  const dir = await mkdtemp(join(tmpdir(),"github-account-"));
  const store = await HubStore.open(dir), actor = store.createActor("owner","human");
  const token = store.replaceToken("browser",actor.name), other = store.replaceToken("another",actor.name);
  new GitHubOwner(store.db,()=>undefined).establish({ actor, label:"browser" });
  store.close();
  const origin = "https://hub.example.invalid", endpoint = "/v2/settings/github";
  let grants = 0;
  let repos = [1,2,3].map(id=>({id,name:"fixture/repo"+id}));
  const app: GitHubProjectApp = {
    installationUrl:"https://github.com/apps/fixture/installations/new",
    authorizationUrl:state=>"https://github.com/login/oauth/authorize?state="+state,
    async connect(){throw Error("unexpected project authorization");}, async credential(){throw Error("unexpected credential");},
    account:{ client:"test-app", async login(){return {id:42,login:"fixture"};}, async exchange(){grants++; return {access:"synthetic"};},
      async renew(){throw Error("unexpected refresh");}, async repositories(){return repos;},
      async bind(name){return {application:"test-app",repo:name,installation:4,repository_id:repos.find(repo=>repo.name===name)!.id,main:"main"};}}
  };
  const hub = await startHub({...readConfig({LUMIO_STATE_DIR:dir,LUMIO_PUBLIC_URL:origin}),port:0},{githubProjectApp:app,log(){}});
  const call = async (path:string,body?:unknown,bearer=token) => fetch(new URL(path,hub.server.url),{
    method:body?"POST":"GET",headers:{Origin:origin,Authorization:"Bearer "+bearer,"Content-Type":"application/json"},
    ...(body?{body:JSON.stringify(body)}:{})});
  const account = async (cmd?:unknown,bearer=token)=>GitHubAccountView.parse(await (await call(endpoint,cmd,bearer)).json());
  try {
    expect((await account(undefined,other)).status).toBe("owner-required");
    const invite = await account({action:"invite"});
    expect((await account({action:"join",ticket:invite.ticket},other)).status).toBe("disconnected");
    expect((await call(endpoint,{action:"join",ticket:invite.ticket},other)).ok).toBe(false);
    const start = await account({action:"connect"});
    const finish = {action:"finish",code:"fixture",state:new URL(start.authorize_url!).searchParams.get("state")};
    expect((await call(endpoint,finish,other)).ok).toBe(false);
    expect((await account(finish)).repositories).toEqual(repos);
    const projects = [];
    for (const repo of repos) {
      const made = WorkCommandResult.parse(await (await call("/v2/work/commands",{request_id:"fixture-new-project-"+repo.id,
        operation:{op:"work.project.create",args:{title:repo.name}}})).json());
      if (made.kind !== "project") throw Error("missing project");
      const path = "/v2/work/projects/"+made.project.id+"/github-repository";
      const selection = {expected_revision:made.project.revision,repository_id:repo.id};
      const result = WorkCommandResult.parse(await (await call(path,selection)).json());
      if (result.kind !== "project") throw Error("missing revision");
      expect(result.project.repo).toBe("https://github.com/"+repo.name);
      expect((await call(path,selection)).ok).toBe(false);
      projects.push({path,revision:result.project.revision});
    }
    const before = await account();
    expect(before.projects.length).toBe(3);
    expect(grants).toBe(1);
    repos = repos.filter(repo=>repo.id!==2);
    expect((await account()).repositories.length).toBe(2);
    const middle = projects[1]!;
    expect((await call(middle.path,{expected_revision:middle.revision,repository_id:2})).ok).toBe(false);
    expect((await call(middle.path,{expected_revision:middle.revision,repository_id:null})).ok).toBe(true);
    expect((await call(endpoint,{action:"disconnect",fingerprint:before.fingerprint})).ok).toBe(false);
    const current = await account();
    expect(current.projects.length).toBe(2);
    expect((await account({action:"disconnect",fingerprint:current.fingerprint})).status).toBe("disconnected");
    expect((await account()).projects).toEqual([]);
  } finally { await hub.stop(); await rm(dir,{recursive:true,force:true}); }
});
