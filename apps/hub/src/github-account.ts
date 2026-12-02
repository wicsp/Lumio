import { createHash, randomBytes, randomUUID } from "node:crypto";
import { GitHubAccountCommand, GitHubAccountView, GitHubProjectSelection } from "@lumio/schema";
import type { WorkService } from "@lumio/work";
import type { HubStore, Identity } from "./store.ts";
import { GitHubLoginExpired, type GitHubProjectApp, type UserGrant, setupError } from "./github-project-app.ts";
import type { GitHubOwner } from "./github-owner.ts";

type GitHubUser = {id:number; login:string};
type Saved = { userId: number; login: string; grant: UserGrant; client: string; generation: string };
const nonce = () => randomBytes(32).toString("base64url");
const digest = (s: string) => createHash("sha256").update(s).digest("base64url");

export class GitHubAccount {
  private attempt?: { ref: string; state: string; verifier: string; expires: number; client: string };
  private renewing?: { generation: string; promise: Promise<Saved> };
  constructor(private store: HubStore, private work: WorkService, private app: () => GitHubProjectApp | undefined,
    private owner: GitHubOwner, private origin?: string) {
    store.db.exec("CREATE TABLE IF NOT EXISTS github_account(singleton INTEGER PRIMARY KEY CHECK(singleton=1), value TEXT NOT NULL)");
  }
  private saved(): Saved | undefined {
    const row = this.store.db.query<{value:string}, []>("SELECT value FROM github_account").get();
    if (row) return JSON.parse(row.value);
  }
  private storeGrant(value: Saved) {
    this.store.db.query("INSERT OR REPLACE INTO github_account VALUES(1,?)").run(JSON.stringify(value));
  }
  private provider() {
    const provider = this.app()?.account;
    if (!provider) throw setupError("unavailable");
    return provider;
  }
  private async current(now: Date) {
    const saved = this.saved(), provider = this.provider();
    if (!saved || saved.client !== provider.client) throw setupError("changed");
    if (!saved.grant.expires || saved.grant.expires > +now + 30_000) return saved;
    if (!saved.grant.refresh) throw new GitHubLoginExpired();
    if (this.renewing?.generation === saved.generation) return this.renewing.promise;
    const promise = provider.renew(saved.grant.refresh).then(grant => {
      if (this.saved()?.generation !== saved.generation) throw setupError("changed");
      const value = { ...saved, grant };
      this.storeGrant(value);
      return value;
    });
    this.renewing = { generation: saved.generation, promise };
    try { return await promise; } finally { if (this.renewing?.promise === promise) this.renewing = undefined; }
  }
  adopt(user: GitHubUser, grant: UserGrant, client: string) {
    if (this.saved()) throw setupError("changed");
    this.storeGrant({login:user.login,userId:user.id,grant,client,generation:nonce()});
  }
  usesInstanceAuthorization() { return !!this.owner.actor(); }
  private affected() {
    const bound = new Set(this.store.db.query<{project:string},[string,string]>(
      "SELECT project FROM project_delivery_setup WHERE owner=? AND json_extract(binding,'$.application')=?"
    ).all(this.owner.actor()!,this.saved()?.client ?? this.provider().client).map(row=>row.project));
    return this.work.projects().filter(project=>bound.has(project.id)).map(({id,title})=>({id,title})).sort((a,b)=>a.id.localeCompare(b.id));
  }
  async view(who: Identity, now: Date, list = true): Promise<GitHubAccountView> {
    const empty = { projects: [], repositories: [] };
    if (!this.origin?.startsWith("https://") || !this.owner.manages(who)) return { status:"owner-required", ...empty };
    const app = this.app();
    if (!app) return { status:"setup", ...empty };
    const saved = this.saved(), projects = this.affected();
    const fingerprint = digest(JSON.stringify([saved?.generation, projects]));
    if (!saved) return { ...empty, projects, fingerprint, status:"disconnected", install_url: app.installationUrl };
    const base = { ...empty, projects, fingerprint, login:saved.login, install_url:app.installationUrl };
    try {
      const repositories = list ? await this.provider().repositories((await this.current(now)).grant.access) : [];
      if (this.saved()?.generation !== saved.generation) throw setupError("changed");
      return { ...base, status:"connected", repositories };
    } catch (error) { return { ...base, status:error instanceof GitHubLoginExpired ? "reconnect" : "unavailable" }; }
  }
  async command(who: Identity, origin: string|null, raw: unknown, now: Date) {
    if (!this.origin?.startsWith("https://") || origin !== this.origin) throw setupError("changed");
    const input = GitHubAccountCommand.parse(raw);
    if (input.action === "join") this.owner.join(who,input.ticket,now);
    if (!this.owner.manages(who)) throw setupError("changed");
    if (input.action === "invite") return { ...await this.view(who,now,false), ticket:this.owner.invite(who,now) };
    if (input.action === "disconnect") {
      const snapshot = await this.view(who,now,false);
      this.store.db.transaction(()=>{
        if (input.fingerprint !== digest(JSON.stringify([this.saved()?.generation, this.affected()])) || input.fingerprint !== snapshot.fingerprint) throw setupError("changed");
        this.attempt = undefined;
        const owner = this.owner.actor()!, client = this.saved()?.client ?? this.provider().client;
        this.store.db.query("DELETE FROM project_delivery_oauth WHERE json_extract(payload,'$.owner')=?").run(owner);
        this.store.db.query("DELETE FROM project_delivery_setup WHERE owner=? AND json_extract(binding,'$.application')=?").run(owner,client);
        this.store.db.exec("DELETE FROM github_account");
      }).immediate();
    }
    if (input.action === "connect") {
      const app = this.app(), client = this.provider().client;
      if (!app) throw setupError("unavailable");
      const ref = this.owner.reference(who)!, state = nonce(), verifier = nonce();
      const view = await this.view(who,now,false);
      this.attempt = { ref,state,verifier,expires:+now+600000,client };
      return { ...view, authorize_url:app.authorizationUrl(state,digest(verifier)) };
    }
    if (input.action === "finish") {
      const flow = this.attempt, provider = this.provider();
      if (!flow || flow.state !== input.state || flow.ref !== this.owner.reference(who) || flow.expires <= +now || provider.client !== flow.client) throw setupError("changed");
      flow.state = "";
      const grant = await provider.exchange(input.code,flow.verifier);
      const user = await provider.login(grant.access);
      const previous = this.saved();
      if (this.attempt !== flow || !this.owner.manages(who) || this.provider().client !== flow.client
        || (previous && previous.userId !== user.id)) throw setupError("changed");
      this.storeGrant({ grant, login:user.login, userId:user.id, generation:nonce(), client:provider.client });
      this.attempt = undefined;
    }
    return this.view(who,now);
  }
  async select(project: string, who: Identity, origin: string|null, raw: unknown, now: Date) {
    if (!this.owner.manages(who) || !this.origin?.startsWith("https://") || origin !== this.origin) throw setupError("changed");
    const selection = GitHubProjectSelection.parse(raw);
    const saved = this.saved();
    let binding;
    if (selection.repository_id !== null) {
      const { grant } = await this.current(now), provider = this.provider();
      const repo = (await provider.repositories(grant.access)).find(item=>item.id===selection.repository_id);
      if (!repo) throw setupError("github");
      binding = await provider.bind(repo.name,grant.access,now);
      if (binding.repository_id !== repo.id) throw setupError("changed");
    }
    const verified = binding;
    return this.store.db.transaction(()=>{
      if (saved?.generation !== this.saved()?.generation || !this.owner.manages(who)) throw setupError("changed");
      const previous = this.store.db.query<{owner:string;binding:string},[string]>("SELECT owner,binding FROM project_delivery_setup WHERE project=?").get(project);
      if (previous && previous.owner !== who.actor.id) throw setupError("changed");
      const result = this.work.command({ request_id:randomUUID(),operation:{op:"work.project.update",args:{ project, expected_revision:selection.expected_revision,
        patch:{repo:verified ? "https://github.com/" + verified.repo : null} }}},who.actor.id);
      this.store.db.query("DELETE FROM project_delivery_oauth WHERE json_extract(payload,'$.project')=?").run(project);
      if (!verified) this.store.db.query("DELETE FROM project_delivery_setup WHERE project=?").run(project);
      else if (previous?.binding !== JSON.stringify(verified)) this.store.db.query("INSERT OR REPLACE INTO project_delivery_setup VALUES(?,?,?,NULL,NULL,0)").run(project,who.actor.id,JSON.stringify(verified));
      return result;
    }).immediate();
  }
}
