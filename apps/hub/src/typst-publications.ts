import { PiHandoff, RevisionCommand, TypstEdition, TypstPublished } from "@lumio/schema";
import { readKnowledgeDocument, type VersionOrigin } from "@lumio/storage";
import { containsSensitiveText } from "./security-review.ts";
import type { HubConfig } from "./config.ts";
import type { HubStore } from "./store.ts";
import type { SharedModules } from "./shared-writing.ts";
import type { authorize } from "./authorize.ts";
import { deviceFiles } from "./device-files.ts";
import { retain } from "./library.ts";
import { publicInput, denied, conflict } from "./revisions.ts";
import { publishPair } from "./typst-delivery.ts";

type Source = { task: string; turn: string; title: string; conversation: string; round: number };

// Parse file identifiers only after a typed Typst handoff. Ambiguous results
// cannot determine a version. Do not interpret a worker's prose as authorization.
export function manifestName(report: string) {
  const names = new Set<string>();
  for (const match of report.matchAll(/(?:^|[\s`/])([\p{L}\p{N}_-]+)\.lumio\.json(?=$|[\s`|])/gu)) {
    if (TypstEdition.safeParse(match[1]).success) names.add(match[1] + ".lumio.json");
  }
  if (names.size === 1) return [...names][0];
}

export class TypstPublications {
  private active = new Map<string, Promise<TypstPublished>>();
  constructor(private hub: HubStore, private m: SharedModules & { signal: AbortSignal },
    private config: HubConfig, private decide: typeof authorize, private now: () => Date) {
    hub.db.exec(`CREATE TABLE IF NOT EXISTS typst_publications (
      job TEXT PRIMARY KEY REFERENCES assistant_work_jobs(job) ON DELETE CASCADE,
      owner TEXT NOT NULL, task TEXT NOT NULL, receipt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS typst_task ON typst_publications(owner,task);`);
  }

  private source(owner: string, job: string) {
    return this.hub.db.query<Source, [string,string]>(`
      SELECT w.task,w.turn,w.title,w.round,t.conversation FROM assistant_work_jobs w
      JOIN assistant_turns t ON t.id=w.turn JOIN assistant_conversations c ON c.id=t.conversation
      WHERE w.job=? AND c.owner=? AND NOT EXISTS (SELECT 1 FROM assistant_trash WHERE id=c.id)`).get(job,owner);
  }

  private saved(owner: string, job: string) {
    const row = this.hub.db.query<{receipt:string}, [string,string]>(
      "SELECT receipt FROM typst_publications WHERE owner=? AND job=?").get(owner,job);
    return row ? TypstPublished.parse(JSON.parse(row.receipt)) : undefined;
  }

  state(owner: string, job: string) {
    const source = this.source(owner,job);
    if (!source || !this.m.assistantMain.isMain(owner,source.conversation)) return;
    const saved = this.saved(owner,job);
    if (saved) return saved;
    const record = this.hub.executionStore.get(job);
    if (record?.status !== "done") return;
    const calls = this.m.assistantStore.calls(source.turn);
    if (calls.some(c => c.name === "writing__hold" && c.status === "succeeded")) return;
    const first = this.hub.db.query<{turn:string},[string,string]>(
      `SELECT w.turn FROM assistant_work_jobs w JOIN assistant_turns t ON t.id=w.turn
       WHERE w.task=? AND t.conversation=? ORDER BY w.round LIMIT 1`).get(source.task,source.conversation);
    if (!first) return;
    const typed = (first.turn === source.turn ? calls : this.m.assistantStore.calls(first.turn)).some(c =>
      c.name === "work__delegate" && c.status === "succeeded" && c.args.method === "typst" &&
      PiHandoff.safeParse(c.result).data?.task === source.task);
    if (typed && (source.round === 1 || manifestName(record.result?.report ?? ""))) return "pending" as const;
  }

  async save(owner: string, job: string) {
    const state = this.state(owner, job);
    if (!state) return denied();
    if (state !== "pending") return state;
    const source = this.source(owner,job) ?? denied();
    const key = owner + ":" + source.task;
    const prior = this.active.get(key);
    const run = (prior ? prior.catch(() => undefined) : Promise.resolve()).then(() =>
      this.saved(owner,job) ?? this.publish(owner,job,source));
    this.active.set(key,run);
    try { return await run; }
    finally { if (this.active.get(key) === run) this.active.delete(key); }
  }

  private async publish(owner: string, job: string, source: Source) {
    const { task, turn, title } = source;
    const { m, hub } = this;
    const human = hub.recoveryIdentity(owner);
    const agent = { actor:hub.assistantActor(), label:"assistant-tools" };
    const msg = m.resources.conversationSource(owner,turn)?.message ?? denied();
    const guard = async () => {
      const input = publicInput(m,owner,msg,true);
      if (!input || input.turn.id !== turn || input.draft || !this.source(owner,job) ||
        !m.assistantMain.isMain(owner,source.conversation) || human.actor.role !== "human" ||
        containsSensitiveText(title) || this.decide(agent.actor,{operation:"show"}).result !== "allow") denied();
      for (const operation of ["execution.read","inbox.read","knowledge.document","knowledge.update","knowledge.create"] as const)
        if (this.decide(human.actor,{operation}).result !== "allow") denied();
      for (const id of input.ids)
        if ((await m.resources.resolve(id,agent)).status !== "visible") denied();
      m.signal.throwIfAborted();
    };
    await guard();
    const record = hub.executionStore.get(job) ?? denied();
    const name = manifestName(record.result?.report ?? "") ?? conflict();
    const files = deviceFiles(hub);
    const found = await files.run(owner,{op:"search",query:name},record.spec.runtime,m.signal);
    const matches = found.files.filter(f=>f.name.split("/").at(-1) === name);
    const hit = matches[0];
    // DeviceFiles already groups content-verified copies by digest. Different
    // manifests with the same name still conflict. Both siblings are rehashed.
    if (!hit || matches.length !== 1 || found.truncated || hit.verification !== "content") return conflict();
    const file = await files.content(owner,hit.ref,m.signal) ?? conflict();
    if (file.hit.source !== hit.source || file.hit.name !== hit.name) return conflict();
    const { edition, pdf, zip } = await publishPair(files, owner, hit.ref, file,
      (name,bytes) => retain(m.artifacts,owner,name,bytes),m.signal);
    await guard();
    const request_id = "typst:" + job;
    const origin: VersionOrigin = { writer:"ai", actor:agent.actor.id, owner, source:msg, reason:"interpretation", citations:[] };
    const block = `[${edition}.pdf](lumio:${pdf}) · [${edition}.zip](lumio:${zip})\n\n\x60${hit.ref}\x60`;
    const prior = hub.db.query<{receipt:string},[string,string]>(
      "SELECT receipt FROM typst_publications WHERE owner=? AND task=? ORDER BY rowid DESC LIMIT 1").get(owner,task);
    // A trashed edition stays in trash. A permission failure is not a deletion.
    const previous = prior && TypstPublished.parse(JSON.parse(prior.receipt)).note;
    let note: string;
    if (!previous || hub.db.query("SELECT 1 FROM knowledge_trash WHERE id=?").get(previous)) {
      const created = await m.collectionAuthoring.create(human, {
        request_id, note:{kind:"idea", title, tags:[], derived_from:[msg]}, body:block,
      },this.now(),{origin,guard});
      note = created.id;
    } else {
      note = previous;
      if (!m.revisions || !this.config.vault || (await m.resources.resolve(note,agent)).status !== "visible") return denied();
      const {document,revision} = await readKnowledgeDocument(this.config.vault,note,{stateDir:this.config.stateDir});
      if (!document.body.includes(block)) {
        const changes = [{note, title:document.note.title, revision, body:block+"\n\n"+document.body}];
        await m.revisions.command(RevisionCommand.parse({op:"apply",request_id,changes}),human,this.now(),new Map([[note,origin]]));
      }
    }
    const receipt = TypstPublished.parse({note,pdf,zip});
    hub.db.query("INSERT INTO typst_publications(job,owner,task,receipt) VALUES(?,?,?,?)")
      .run(job,owner,task,JSON.stringify(receipt));
    return receipt;
  }
}
