import { deviceFiles } from "./device-files.ts";
import { bindPlanFiles } from "./file-citations.ts";
import { applyMaintenance, organize, validatePlan, type MaintenanceDraft } from "./maintenance.ts";
import {
  LinksResult,
  FinalJobStatus,
  type KnowledgeDocument,
  AssistantModelResponse,
  Id,
  MemoryCatalog,
  MemoryPolicy,
  MemorySetting,
  type FocusSnapshot,
} from "@lumio/schema";
import { readKnowledgeDocument, revisionHash } from "@lumio/storage";
interface MemoryModules extends RevisionModules {
  deskStore: import("./desk-store.ts").DeskStore;
  capabilities: import("./capabilities.ts").Capabilities;
  semantic: import("./semantic-search.ts").SemanticSearch;
  collectionAuthoring: import("./knowledge-authoring.ts").KnowledgeAuthoring;
  revisions?: import("./revisions.ts").Revisions;
  assistantMain: import("./assistant-main.ts").AssistantMainConversations;
  aiNotes?: import("./ai-notes.ts").AiNotes;
}
import type { HubStore, Identity } from "./store.ts";
import type { HubConfig } from "./config.ts";
import { publicInput, conflict, denied, type RevisionModules, type SelectModel } from "./revisions.ts";
import { authorize } from "./authorize.ts";
import { containsSensitiveText } from "./security-review.ts";
import { assertNoteVisible } from "./trash.ts";

type Rule = MemorySetting & { writer: "human" | "ai"; sources: string[] };
type Job = { owner: string; scope: string; watermark: string; messages: string; attempts: number; plan: string | null };
type Draft = { title: string; body: string; policy: MemoryPolicy; note?: string; revision?: string; model: string };
type EventRow = { seq: number; message: string; job: string | null; event: string; summary: string | null; at: number };

export class NoteMemory {
  private worker?: Promise<void>;
  private get root() {
    return this.modules.revisions!.journal.root;
  }
  private get db() {
    return this.hub.db;
  }
  private get enabled() {
    return process.env.LUMIO_NOTE_MEMORY !== "0";
  }
  private get organizing() {
    return (process.env.LUMIO_NOTE_ORGANIZE ?? process.env.LUMIO_NOTE_MEMORY) !== "0";
  }
  constructor(
    private config: HubConfig,
    private hub: HubStore,
    private modules: MemoryModules,
    private select: SelectModel,
    private now: () => Date,
    private decide: typeof authorize,
  ) {
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS note_memory_rules(root TEXT,owner TEXT,note TEXT,record TEXT NOT NULL,PRIMARY KEY(root,owner,note));
      CREATE TABLE IF NOT EXISTS note_memory_jobs(root TEXT,owner TEXT,scope TEXT,watermark TEXT,messages TEXT,
        completed TEXT,due INTEGER,attempts INTEGER,plan TEXT,PRIMARY KEY(root,owner,scope));
      CREATE TABLE IF NOT EXISTS note_maintenance_events(
        seq INTEGER PRIMARY KEY,root TEXT,owner TEXT,scope TEXT,conversation TEXT,event TEXT,message TEXT,
        job TEXT,summary TEXT,at INTEGER,batch TEXT,state TEXT DEFAULT 'pending', UNIQUE(root,owner,event));
      CREATE INDEX IF NOT EXISTS note_events_ready ON note_maintenance_events(root,owner,scope,batch,seq);`);
  }
  private rules(owner: string): Rule[] {
    return this.db
      .query<{ record: string }, [string, string]>("SELECT record FROM note_memory_rules WHERE root=? AND owner=?")
      .all(this.root, owner)
      .map((row) => JSON.parse(row.record));
  }
  private put(owner: string, rule: Rule) {
    this.db
      .query("INSERT OR REPLACE INTO note_memory_rules VALUES(?,?,?,?)")
      .run(this.root, owner, rule.note, JSON.stringify(rule));
  }
  private suspended(owner: string, rule: Rule) {
    if (!this.organizing || rule.writer !== "ai") return false;
    const pending = this.db
      .query<{ pending: number }, [string, string, string]>(
        `SELECT 1 AS pending FROM note_memory_jobs WHERE root=? AND owner=? AND scope=? AND completed IS NOT watermark AND attempts<3
        UNION ALL SELECT 1 FROM note_maintenance_events WHERE root=?1 AND owner=?2 AND scope=?3 AND batch IS NULL AND event NOT LIKE 'review:%' LIMIT 1`,
      )
      .get(this.root, owner, rule.resources[0] ?? "free");
    return !!pending;
  }
  private async doc(note: string) {
    assertNoteVisible(this.db, note);
    return readKnowledgeDocument(this.config.vault, note, { stateDir: this.config.stateDir });
  }
  async set(identity: Identity, value: MemorySetting) {
    const owner = identity.actor.id,
      rule = MemorySetting.parse(value);
    if (
      identity.actor.role !== "human" ||
      (await this.modules.resources.resolve(rule.note, identity)).status !== "visible"
    )
      denied();
    if ((await this.doc(rule.note)).revision !== rule.revision) conflict();
    const previous = this.rules(owner).find((r) => r.note === rule.note);
    this.put(owner, {
      ...rule,
      writer: "human",
      locked: rule.mode === "off" || rule.locked,
      sources: previous?.sources ?? [],
    });
    return this.catalog(identity);
  }
  private async allowed(owner: string, identity: Identity, ids: string[]) {
    const conversation = this.modules.assistantMain.mainConversation(owner);
    if (!conversation) return false;
    for (const id of new Set(ids)) {
      const ref = await this.modules.resources.resolve(id, identity, { conversation: { owner, conversation } });
      if (ref.status !== "visible") return false;
      if (id.startsWith("amsg_")) {
        const input = publicInput(this.modules, owner, id);
        if (!input || input.message.conversation !== conversation) return false;
        for (const subject of input.ids)
          if (
            (await this.modules.resources.resolve(subject, identity, { conversation: { owner, conversation } }))
              .status !== "visible"
          )
            return false;
      }
    }
    return true;
  }
  async catalog(identity: Identity) {
    const rules: MemoryCatalog["rules"] = [];
    for (const { sources, ...rule } of this.rules(identity.actor.id)) {
      try {
        if ((await this.modules.resources.resolve(rule.note, identity)).status !== "visible") continue;
        const doc = await this.doc(rule.note);
        rules.push({
          ...rule,
          title: doc.document.note.title,
          stale: doc.revision !== rule.revision,
          revision: doc.revision,
        });
      } catch {
        /* Never enumerate unavailable notes. */
      }
    }
    return MemoryCatalog.parse({ enabled: this.enabled, rules });
  }
  private async accessible(owner: string, identity: Identity, rule: Rule) {
    if (!(await this.allowed(owner, identity, [rule.note, ...rule.resources, ...rule.sources]))) return;
    const doc = await this.doc(rule.note);
    const derived = doc.document.frontmatter.derived_from;
    if (
      Array.isArray(derived) &&
      !(await this.allowed(
        owner,
        identity,
        derived.filter((id) => Id.safeParse(id).success),
      ))
    )
      return;
    return doc;
  }
  async load(owner: string, identity: Identity, ids: string[]) {
    if (!this.enabled) return [];
    const human = this.hub.actors().find((a) => a.id === owner && a.role === "human");
    if (!human || this.decide(human, { operation: "assistant.memory.read" }).result !== "allow") return [];
    const results: { note: string; title: string; revision: string; reason: string; body?: string }[] = [];
    let remaining = 1800,
      pinned = 0;
    const candidates = this.rules(owner)
      .filter((r) => r.mode !== "off" && (!r.until || Date.parse(r.until) > this.now().getTime()))
      .sort((a, b) => Number(b.writer === "human") - Number(a.writer === "human") || b.priority - a.priority);
    for (const rule of candidates) {
      if (results.length >= 8) break;
      if (this.suspended(owner, rule)) continue;
      const resource = rule.resources.some((id) => ids.includes(id));
      if (!resource && (rule.resources.length || rule.mode !== "always")) continue;
      try {
        const doc = await this.accessible(owner, identity, rule);
        if (!doc) continue;
        const overflow = rule.writer === "ai" && rule.mode === "always" && ++pinned > 2;
        const body =
          overflow || rule.mode === "index" || remaining <= 0
            ? undefined
            : doc.document.body.slice(0, Math.min(remaining, 600));
        remaining -= body?.length ?? 0;
        results.push({
          note: rule.note,
          title: doc.document.note.title.slice(0, 100),
          revision: doc.revision,
          body,
          reason: overflow
            ? "pin_limit"
            : doc.revision !== rule.revision
              ? "edited"
              : resource
                ? "resource"
                : rule.mode,
        });
      } catch {
        /* Recheck unavailable sources next step. */
      }
    }
    return results;
  }
  enqueue(owner: string, message: string, focus?: FocusSnapshot) {
    this.schedule(owner, message, focus);
  }
  enqueueFinding(owner: string, message: string, job: string, summary: string) {
    if (!Id.safeParse(job).success || !job.startsWith("job_") || !summary.trim() || containsSensitiveText(summary))
      return;
    this.schedule(owner, message, undefined, job, summary.slice(0, 4000));
  }
  private schedule(owner: string, message: string, focus?: FocusSnapshot, job?: string, summary?: string) {
    if (!this.organizing) return;
    const input = publicInput(this.modules, owner, message);
    if (
      !input ||
      input.draft ||
      containsSensitiveText(input.message.content) ||
      (!job && input.turn.status !== "done") ||
      !this.modules.assistantMain.isMain(owner, input.message.conversation)
    )
      return;
    // The foreground model signals a discussion-only input through a persisted
    // tool receipt. Apply it also when a late job returns after restart.
    if (this.modules.assistantStore.calls(input.turn.id)
      .some(call => call.status === "succeeded" && (call.name === "writing__hold" ||
        (!job && call.name === "work__delegate" && call.args.method === "typst")))) return;
    const desk = focus?.scene?.desk ?? input.desk;
    // Keep the stable home ID even if the temporary desk closes while a job runs.
    const original = this.db
      .query<
        { scope: string },
        [string, string, string]
      >("SELECT scope FROM note_maintenance_events WHERE root=? AND owner=? AND event=?")
      .get(this.root, owner, message);
    const scope =
      original?.scope ??
      (desk && this.modules.deskStore.get(owner).topics?.find((t) => t.id === desk)?.home) ??
      focus?.primary?.id ??
      input.page ??
      "free";
    if (
      this.db
        .query("SELECT 1 FROM note_maintenance_events WHERE root=? AND owner=? AND event=?")
        .get(this.root, owner, job ?? message)
    )
      return;
    // An applied foreground version is the receipt for this input, not a second writing request.
    const written = !job && this.modules.revisions!.journal.linked(message,owner)
      .some(row => {
        const origin = JSON.parse(row.origin);
        return origin.source === message && origin.writer === "ai" && !origin.maintenance;
      });
    // New work supersedes a delayed idle review. Never put future review
    // rows in the same batch as live statements, or delay a new statement.
    this.db
      .query(
        "DELETE FROM note_maintenance_events WHERE root=? AND owner=? AND scope=? AND event LIKE 'review:%' AND batch IS NULL",
      )
      .run(this.root, owner, scope);
    this.db
      .query(
        `INSERT OR IGNORE INTO note_maintenance_events(root,owner,scope,conversation,event,message,job,summary,at,state,batch)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        this.root,
        owner,
        scope,
        input.message.conversation,
        job ?? message,
        message,
        job ?? null,
        summary ?? null,
        this.now().getTime(),
        written ? "foreground" : "pending",
        written ? message : null,
      );
  }

  // One active lease per scope. Further input is appended, never integrated by
  // mutating an in-flight plan. Failed batches remain inspectable without
  // blocking the next one. No replay of pre-upgrade conversation history.
  private collect(now: number) {
    // Only the single worker collects. A failed idle review without a saved
    // plan has no side effects and must never hold a newer correction hostage.
    this.db.query(`UPDATE note_memory_jobs AS j SET completed=watermark,messages='[]'
      WHERE j.root=? AND j.watermark LIKE 'review:%' AND j.completed IS NOT j.watermark AND j.plan IS NULL
        AND EXISTS (SELECT 1 FROM note_maintenance_events e WHERE e.root=j.root AND e.owner=j.owner
          AND e.scope=j.scope AND e.batch IS NULL AND e.event NOT LIKE 'review:%')
      RETURNING owner,scope,watermark`).all(this.root).forEach(row => {
      const { owner, scope, watermark } = row as Pick<Job, "owner" | "scope" | "watermark">;
      this.db.query("UPDATE note_maintenance_events SET state='superseded' WHERE root=? AND owner=? AND scope=? AND batch=?")
        .run(this.root, owner, scope, watermark);
    });
    // Recover unplanned batches stranded by the earlier collector. Never replay
    // a journalled write, a saved draft, or an already retried recovery.
    this.db.query(`UPDATE note_maintenance_events AS e SET batch=NULL,state='recovered'
      WHERE e.root=? AND e.state='pending' AND e.batch IS NOT NULL AND e.at<=?
        AND NOT EXISTS (SELECT 1 FROM note_memory_jobs j WHERE j.root=e.root AND j.owner=e.owner AND j.scope=e.scope
          AND j.watermark=e.batch AND (j.plan IS NOT NULL OR j.attempts<3 OR j.due>? OR j.completed IS j.watermark))
        AND NOT EXISTS (SELECT 1 FROM note_version_sources s WHERE s.source=e.message)`)
      .run(this.root, now - 90000, now);
    const scope = this.db
      .query<{ owner: string; scope: string }, [string, number, number, number]>(
        `SELECT e.owner,e.scope FROM note_maintenance_events e
       WHERE e.root=? AND e.batch IS NULL AND e.at<=?2 AND NOT EXISTS (
         SELECT 1 FROM note_memory_jobs j WHERE j.root=e.root AND j.owner=e.owner AND j.scope=e.scope
          AND j.completed IS NOT j.watermark AND j.attempts<3)
       GROUP BY e.owner,e.scope HAVING max(e.at)<=?3 OR min(e.at)<=?4 OR count(*)>=12
       ORDER BY min(e.event LIKE 'review:%'),min(e.at) LIMIT 1`,
      )
      .get(this.root, now, now - 5000, now - 30000);
    if (!scope) return;
    const key = [this.root, scope.owner, scope.scope] as const;
    const rows = this.db
      .query<
        EventRow,
        [string, string, string, number]
      >("SELECT * FROM note_maintenance_events WHERE root=? AND owner=? AND scope=? AND batch IS NULL AND at<=? ORDER BY seq LIMIT 12")
      .all(...key, now);
    const mark = rows.at(-1)!.event;
    this.db
      .query(
        "UPDATE note_maintenance_events SET batch=? WHERE root=? AND owner=? AND scope=? AND batch IS NULL AND at<=? AND seq<=?",
      )
      .run(mark, ...key, now, rows.at(-1)!.seq);
    this.db
      .query("INSERT OR REPLACE INTO note_memory_jobs VALUES(?,?,?,?,?,NULL,?,0,NULL)")
      .run(...key, mark, JSON.stringify([...new Set(rows.map((r) => r.message))]), now);
  }

  private async ordinary(owner: string, agent: Identity, id: string) {
    if (!(id.startsWith("idea_") || id.startsWith("ast_")) || this.rules(owner).some((r) => r.note === id && r.locked)) return;
    const human = this.hub.recoveryIdentity(owner);
    if (!(await this.allowed(owner, agent, [id])) || !(await this.allowed(owner, human, [id]))) return;
    const doc = await this.doc(id);
    if (
      doc.document.note.id !== id ||
      !["idea","asset"].includes(doc.document.note.type) ||
      containsSensitiveText(doc.document.note.title) ||
      containsSensitiveText(doc.document.body)
    )
      return;
    const derived = doc.document.frontmatter.derived_from;
    if (
      Array.isArray(derived) &&
      !(await this.allowed(
        owner,
        agent,
        derived.filter((v): v is string => typeof v === "string"),
      ))
    )
      return;
    return doc;
  }

  private async related(owner: string, agent: Identity, scope: string, ids: string[], query: string) {
    const refs = new Set([scope, ...ids]);
    const direct = [...refs].filter((id) => /^(idea|pap|src|exp|ast)_/.test(id)).slice(0, 4);
    for (const id of direct) {
      if (!(await this.allowed(owner, agent, [id]))) continue;
      const graph = await this.modules.capabilities
        .execute("knowledge.note.links", { ref: id }, agent)
        .then((r) => LinksResult.parse(r.result))
        .catch(() => undefined);
      if (graph)
        for (const link of [...graph.outgoing, ...graph.incoming].slice(0, 24))
          if (link.note?.id) refs.add(link.note.id);
    }
    const hits = await this.modules.semantic.hits(owner, query, "idea", 6).catch(() => []);
    for (const h of hits) if (h.note.id) refs.add(h.note.id);
    for (const id of ids) for (const row of this.modules.revisions!.journal.linked(id, owner)) refs.add(row.note);
    const docs: KnowledgeDocument[] = [];
    let budget = 32000;
    for (const note of refs) {
      if (docs.length >= 8 || budget <= 0) break;
      const doc = await this.ordinary(owner, agent, note).catch(() => undefined);
      if (doc) {
        docs.push(doc);
        budget -= Math.min(10000, doc.document.body.length);
      }
    }
    return docs;
  }
  drain() {
    if (this.worker || !this.organizing || this.modules.signal.aborted) return this.worker;
    this.worker = this.process().finally(() => {
      this.worker = undefined;
    });
    return this.worker;
  }
  forgetConversation(conversation: string) {
    const owner = this.modules.assistantStore.conversation(conversation)?.owner;
    if (!owner) return;
    this.db
      .query(
        "DELETE FROM note_memory_jobs WHERE owner=? AND watermark IN (SELECT batch FROM note_maintenance_events WHERE conversation=?)",
      )
      .run(owner, conversation);
    this.db.query("DELETE FROM note_maintenance_events WHERE conversation=?").run(conversation);
    this.db
      .query("DELETE FROM note_memory_jobs WHERE owner=? AND watermark IN (SELECT value FROM json_each(?))")
      .run(owner, JSON.stringify(this.modules.assistantStore.anchorIds(conversation)));
  }
  async stop() {
    await this.worker?.catch(() => {});
  }
  private async exchanges(ids: string[], owner: string, conversation: string, identity: Identity) {
    return await Promise.all(
      ids.map(async (id) => {
        const { message, turn } = publicInput(this.modules, owner, id) ?? denied();
        const answer = this.modules.assistantStore.answerForTurn(conversation, turn.id)?.content;
        const supplements = [];
        for (const d of this.modules.assistantStore.inputs.deliveries.list(turn.id)) {
          if (d.state !== "delivered" || containsSensitiveText(d.text)) continue;
          const original = this.modules.assistantStore.inputs.command(
            owner,
            { action: "list", conversation, request_id: d.request_id, text: true },
            this.now().toISOString(),
          ).items[0];
          if (
            !original?.input ||
            original.attachments ||
            original.input.focus?.scene?.draft ||
            original.input.message !== d.text
          )
            continue;
          const f = original.input.focus;
          const refs = [f?.primary, f?.scene?.right, ...(f?.selected ?? [])].flatMap((ref) => (ref ? [ref.id] : []));
          if (await this.allowed(owner, identity, refs)) supplements.push({ seq: d.seq, text: d.text.slice(0, 1000) });
        }
        return {
          id,
          created: message.created,
          user: message.content.slice(0, 3200),
          answer: answer && !containsSensitiveText(answer) ? answer.slice(0, 1800) : undefined,
          supplements,
        };
      }),
    );
  }
  private async process() {
    const now = this.now().getTime();
    this.db.transaction(() => this.collect(now)).immediate();
    const job = this.db
      .query<Job, [string, number]>(
        `SELECT * FROM note_memory_jobs WHERE root=? AND completed IS NOT watermark
      AND attempts<3 AND due<=? ORDER BY due LIMIT 1`,
      )
      .get(this.root, now);
    if (!job) return;
    const { owner, scope, watermark } = job,
      key = [this.root, owner, scope, watermark] as const;
    const actor = this.hub.actors().find((a) => a.id === owner && a.role === "human");
    const conversation = this.modules.assistantMain.mainConversation(owner);
    const ai = this.modules.aiNotes,
      selected = this.select(owner);
    if (
      !actor ||
      this.decide(actor, { operation: "assistant.memory.command" }).result !== "allow" ||
      !conversation ||
      !selected ||
      !ai ||
      this.decide(this.hub.assistantActor(), { operation: "show" }).result !== "allow"
    ) {
      this.db
        .query("UPDATE note_memory_jobs SET due=? WHERE root=? AND owner=? AND scope=? AND watermark=?")
        .run(now + 60000, ...key);
      return;
    }
    const identity = { actor: this.hub.assistantActor(), label: "assistant-tools" };
    const where = " WHERE root=? AND owner=? AND scope=? AND watermark=?";
    const rows = this.db
      .query<
        EventRow,
        [string, string, string, string]
      >("SELECT * FROM note_maintenance_events WHERE root=? AND owner=? AND scope=? AND batch=? ORDER BY seq")
      .all(...key);
    const done = (state = "done") =>
      this.db.transaction(() => {
        this.db.query("UPDATE note_memory_jobs SET completed=watermark,messages='[]',plan=NULL" + where).run(...key);
        this.db
          .query(
            "UPDATE note_maintenance_events SET summary=NULL,state=? WHERE root=? AND owner=? AND scope=? AND batch=?",
          )
          .run(state, ...key);
      })();
    const current = () =>
      this.organizing &&
      !this.modules.signal.aborted &&
      this.modules.assistantMain.isMain(owner, conversation) &&
      !!this.db.query("SELECT 1 FROM note_memory_jobs" + where).get(...key);
    const inputs=this.modules.assistantStore.inputs;
    const accepted=inputs.highWater(conversation);
    const active = () => this.modules.assistantStore.latestTurn(conversation)?.status === "running" ||
      inputs.command(owner,{action:"list",conversation,pending:true},this.now().toISOString()).items.some(i=>i.status==="waiting");
    if(active()){
      this.db.query("UPDATE note_memory_jobs SET due=?"+where).run(now+2500,...key);
      return;
    }
    const head = () => this.db.query<{seq:number;message:string;state:string},[string,string,string]>(
      "SELECT seq,message,state FROM note_maintenance_events WHERE root=? AND owner=? AND scope=? AND event=message ORDER BY seq DESC LIMIT 1"
    ).get(this.root,owner,scope);
    const newer=head();
    const decision=newer?.seq??0;
    const currentDecision=()=>(head()?.seq??0)===decision && inputs.highWater(conversation)===accepted && !active();
    // A prepared group is recovered through its version journal. An unpublished
    // plan is disposable and must be rebuilt after another decision.
    const reset = () => this.db.transaction(()=>{
      this.db.query("UPDATE note_maintenance_events SET batch=NULL,state='pending' WHERE root=? AND owner=? AND scope=? AND batch=? AND state!='foreground'").run(...key);
      this.db.query("DELETE FROM note_memory_jobs"+where).run(...key);
    })();
    const saved = job.plan ? JSON.parse(job.plan) : undefined;
    const partial = saved?.group && this.modules.revisions!.journal.maintenanceGroup(owner,saved.group).length;
    if(saved && !partial && saved.decision!==decision){reset();return;}
    if(!partial && newer?.state==="foreground" && rows.every(r=>r.seq<newer.seq)){
      done("superseded");return;
    }
    const ids: string[] = [];
    for (const id of JSON.parse(job.messages) as string[]) if (await this.allowed(owner, identity, [id])) ids.push(id);
    if (!ids.length) {
      done("unavailable");
      return;
    }
    const review = rows.find((r) => r.event.startsWith("review:"));
    if (review) {
      // Reopening a stale review after a manual correction or group undo
      // must never reconstruct the superseded draft.
      const journal = this.modules.revisions!.journal;
      const prior = journal.maintenanceGroup(owner, review.event.slice("review:".length));
      if (
        !prior.length ||
        rows.length > 1 ||
        !(
          await Promise.all(
            prior.map(async (r) => {
              const doc = await this.ordinary(owner, identity, r.note).catch(() => undefined);
              return doc?.revision === revisionHash(r.target);
            }),
          )
        ).every(Boolean)
      ) {
        done("superseded");
        return;
      }
    }
    const findings = [];
    for (const row of rows)
      if (ids.includes(row.message) && row.job && row.summary && (await this.allowed(owner, identity, [row.job]))) {
        // Results for superseded inputs remain available in the delivery record.
        const source=this.db.query<{seq:number},[string,string,string]>(
          "SELECT seq FROM note_maintenance_events WHERE root=? AND owner=? AND event=?"
        ).get(this.root,owner,row.message);
        if(newer && source && source.seq<newer.seq && !ids.includes(newer.message)) continue;
        const job = this.hub.executionStore.get(row.job);
        if (!job || !FinalJobStatus.safeParse(job.status).success || job.status === "cancelled") continue;
        const task = job.spec.source?.task;
        if (task && !(await this.allowed(owner, identity, [task]))) continue;
        findings.push({ job: row.job, status: job.status, task, summary: row.summary });
      }
    if (rows.length && rows.every((r) => r.job) && !findings.length) {
      done("unavailable");
      return;
    }
    if (
      !this.db
        .query("UPDATE note_memory_jobs SET attempts=attempts+1,due=?" + where + " AND due<=?")
        .run(now + 90000, ...key, now).changes
    )
      return;
    // Persist only a bounded stage name. Never log text, model output, or provider errors.
    const stage = (name: string) => {
      this.db.query("UPDATE note_maintenance_events SET state=? WHERE root=? AND owner=? AND scope=? AND batch=?")
        .run((job.attempts >= 2 ? "last:" : "retry:") + name, ...key);
    };
    stage("evidence");
    const exchanges = await this.exchanges(ids, owner, conversation, identity);
    const candidates = [];
    for (const r of this.rules(owner).sort((a, b) => b.priority - a.priority)) {
      if (candidates.length >= 5) break;
      if (
        r.writer !== "ai" ||
        r.locked ||
        r.mode === "off" ||
        (r.until && Date.parse(r.until) <= now) ||
        (r.resources.length ? !r.resources.includes(scope) : scope !== "free")
      )
        continue;
      const doc = await this.accessible(owner, identity, r).catch(() => undefined);
      if (r.sources.length + ids.length <= 100 && doc?.revision === r.revision && doc.document.body.length <= 2000)
        candidates.push({
          note: r.note,
          revision: r.revision,
          title: doc.document.note.title,
          body: doc.document.body,
        });
    }
    const human = this.hub.recoveryIdentity(owner);
    const shared = () =>
      process.env.LUMIO_SHARED_WRITING !== "0" &&
      process.env.LUMIO_VERSION_WRITES !== "0" &&
      this.decide(actor, { operation: "knowledge.document" }).result === "allow";
    stage("candidates");
    const available =
      shared() && !job.plan
        ? await this.related(
            owner,
            identity,
            scope,
            ids.flatMap((id) => [id, ...(publicInput(this.modules, owner, id)?.ids ?? [])]),
            exchanges.map((e) => e.user).join("\n"),
          )
        : [];
    const ordinary = available.map(({ document }, index) => ({
      index,
      title: document.note.title,
      body: document.body.slice(0, 10000),
      partial: document.body.length > 10000,
      home: document.note.id === scope,
    }));
    const pending = () =>
      this.db
        .query<
          EventRow,
          [string, string, string]
        >("SELECT * FROM note_maintenance_events WHERE root=? AND owner=? AND scope=? AND batch IS NULL ORDER BY seq DESC LIMIT 4")
        .all(this.root, owner, scope);
    stage("corrections");
    const ahead = pending();
    const laterCorrections = [];
    for (const event of ahead.slice().reverse()) {
      const later = publicInput(this.modules, owner, event.message);
      if (later && (await this.allowed(owner, identity, [event.message])))
        laterCorrections.push(later.message.content.slice(0, 1000));
    }
    let draft: Draft | MaintenanceDraft;
    if (job.plan) draft = JSON.parse(job.plan);
    else {
      // Scan text that can contain secrets. A server-generated SHA-256 revision
      // can contain a valid Luhn substring and suppress every later update.
      if (
        exchanges.some((e) => containsSensitiveText(e.user) || containsSensitiveText(e.answer ?? "")) ||
        candidates.some((c) => containsSensitiveText(c.title) || containsSensitiveText(c.body))
      ) {
        done();
        return;
      }
      const receipts = deviceFiles(this.hub).citations;
      const turns = ids.map(id => (publicInput(this.modules, owner, id) ?? denied()).turn.id);
      for (const turn of turns) receipts.recover(this.db, owner, turn, this.modules.assistantStore.calls(turn));
      const files = receipts.list(owner, turns);
      stage("model");
      const response = AssistantModelResponse.parse(
        await selected.model.complete(
          {
            ...selected.settings,
            tools: [],
            messages: [
              { role: "system", content: organize },
              {
                role: "user",
                content: JSON.stringify({
                  exchanges,
                  ...(files.length && { fileSources: files.map(({ source, name, read }, index) => ({ index, source, name, read })) }),
                  findings,
                  ordinary,
                  memories: candidates,
                  review: !!review,
                  ...(job.attempts && { retry: "Use a minimal valid plan. Copy unique exact passages from the current body, including punctuation. Omit optional fields when absent. Return null if nothing to change." }),
                  laterCorrections,
                }),
              },
            ],
          },
          { signal: AbortSignal.any([this.modules.signal, AbortSignal.timeout(45000)]), token() {} },
        ),
      );
      stage("response");
      if(!currentDecision()){
        if(review) done("superseded"); else reset();
        return;
      }
      if (!current() || response.tool_calls.length || response.content.length > 25000) return;
      if (pending()[0]?.seq !== ahead[0]?.seq && rows.length >= 12 && job.attempts === 0) {
        // Re-evaluate a full batch once with fresher correction context.
        this.db.query("UPDATE note_memory_jobs SET due=?" + where).run(now + 5000, ...key);
        return;
      }
      if (pending()[0]?.seq !== ahead[0]?.seq && rows.length < 12) {
        if (review) {
          done("superseded");
          return;
        }
        // A correction arrived while the model was drafting. Reassemble the
        // batch before writing. Full batches keep draining under sustained load.
        this.db.transaction(() => {
          this.db
            .query("UPDATE note_maintenance_events SET batch=NULL WHERE root=? AND owner=? AND scope=? AND batch=?")
            .run(...key);
          this.db.query("DELETE FROM note_memory_jobs" + where).run(...key);
        })();
        return;
      }
      const result = JSON.parse(response.content.trim().replace(/^\x60{3}(?:json)?\s*|\x60{3}$/g, ""));
      if (result === null || containsSensitiveText(response.content) ||
          (Array.isArray(result?.edits) && !result.edits.length && result.create == null)) {
        done();
        return;
      }
      stage("plan");
      if ("edits" in result || "create" in result) {
        let plan;
        try {
          plan = validatePlan(result, available);
          bindPlanFiles(plan, files);
        } catch (error) {
          // No effect has been attempted. Re-read candidates before trying a smaller edit.
          stage(error instanceof Error && error.name === "ZodError" ? "shape" : "selection");
          this.db.query("UPDATE note_memory_jobs SET due=?" + where).run(this.now().getTime() + 5000, ...key);
          throw error;
        }
        if (review && plan.create) {
          done("superseded");
          return;
        }
        const sources = [...ids, ...new Set(findings.flatMap((f) => (f.task ? [f.job, f.task] : [f.job])))];
        const refs = available.map((d) => ({ note: d.document.note.id!, revision: d.revision }));
        draft = {
          type: "maintenance",
          plan,
          sources,
          model: selected.settings.model,
          candidates: refs,
          group: "maintain:" + revisionHash(JSON.stringify([key, refs])),
        };
      } else {
        if (
          typeof result.title !== "string" ||
          !result.title.trim() ||
          result.title.length > 180 ||
          typeof result.body !== "string" ||
          !result.body.trim() ||
          result.body.length > 2000 ||
          (result.note && !candidates.some((c) => c.note === result.note))
        )
          return;
        const candidate = candidates.find((c) => c.note === result.note);
        const policy = MemoryPolicy.parse({
          mode: result.mode,
          topics: result.topics,
          resources: Id.safeParse(scope).success ? [scope] : [],
          priority: 40,
          locked: false,
        });
        if (policy.mode === "off" || (policy.mode !== "always" && !policy.resources.length && !policy.topics.length))
          return;
        draft = {
          policy,
          title: result.title,
          body: result.body,
          note: candidate?.note,
          revision: candidate?.revision,
          model: selected.settings.model,
        };
      }
      if (!this.db.query("UPDATE note_memory_jobs SET plan=?" + where).run(JSON.stringify({...draft,decision}), ...key).changes)
        return;
    }
    if(!partial && !currentDecision()){reset();return;}
    stage("commit");
    if ("type" in draft) {
      const { sources, group, plan } = draft;
      const journal = this.modules.revisions!.journal;
      const prepared = journal.batch(owner, group);
      const guard = async () => {
        if (
          !currentDecision() ||
          !shared() ||
          !current() ||
          this.decide(actor, { operation: "assistant.memory.command" }).result !== "allow" ||
          this.decide(identity.actor, { operation: "show" }).result !== "allow" ||
          (plan.create && this.decide(actor, { operation: "knowledge.create" }).result !== "allow") ||
          (plan.edits.length && this.decide(actor, { operation: "knowledge.update" }).result !== "allow") ||
          !(await this.allowed(owner, identity, sources)) ||
          !(await this.allowed(owner, human, sources))
        )
          denied();
      };
      await guard();
      const docs: KnowledgeDocument[] = [];
      if (!prepared.length)
        for (const { note, revision } of draft.candidates) {
          const fresh = await this.ordinary(owner, identity, note).catch(() => undefined);
          if (!fresh || fresh.revision !== revision) {
            // Replan only if no phase of this draft has committed.
            if (!journal.maintenanceGroup(owner, group).length)
              this.db.query("UPDATE note_memory_jobs SET plan=NULL,due=?" + where).run(now + 5000, ...key);
            conflict();
          }
          docs.push(fresh);
        }
      stage("write");
      await applyMaintenance(
        draft,
        docs,
        human,
        identity.actor.id,
        this.modules.revisions!,
        this.modules.collectionAuthoring,
        this.now(),
        guard,
      );
      done("applied");
      if (!review && scope.startsWith("idea_") && !pending().length && journal.maintenanceGroup(owner, group).length) {
        // One quiet pass per change group. This pass cannot recursively schedule itself.
        this.db
          .query(
            "INSERT OR IGNORE INTO note_maintenance_events(root,owner,scope,conversation,event,message,at) VALUES(?,?,?,?,?,?,?)",
          )
          .run(this.root, owner, scope, conversation, "review:" + group, ids.at(-1)!, now + 120000);
      }
      return;
    }
    const previous = this.rules(owner).find((r) => r.note === draft.note);
    if (
      draft.note &&
      (!previous || previous.locked || previous.writer !== "ai" || previous.revision !== draft.revision)
    ) {
      done();
      return;
    }
    const sources = [...new Set([...(previous?.sources ?? []), ...ids])];
    // A rewrite must not silently sever old evidence to make room for new IDs.
    if (sources.length > 100) {
      done();
      return;
    }
    const args = { title: draft.title, body: draft.body, derived_from: sources };
    const operation = draft.note
      ? {
          op: "knowledge.ainote.update" as const,
          args: { ...args, note: draft.note, expected_revision: draft.revision! },
        }
      : { op: "knowledge.ainote.create" as const, args: { ...args, model: draft.model } };
    if (this.decide(identity.actor, { operation: "knowledge.ai-note", command: operation.op }).result !== "allow")
      denied();
    const guard = async () => {
      if (
        this.decide(identity.actor, { operation: "knowledge.ai-note", command: operation.op }).result !== "allow" ||
        this.decide(actor, { operation: "assistant.memory.command" }).result !== "allow" ||
        !currentDecision() ||
        !(await this.allowed(owner, identity, [...sources, ...draft.policy.resources])) ||
        !current() ||
        (draft.note &&
          JSON.stringify(this.rules(owner).find((r) => r.note === draft.note)) !== JSON.stringify(previous))
      )
        conflict();
    };
    await guard();
    const result = await ai.execute(
      { operation, request_id: "organize:" + revisionHash(JSON.stringify(key)) },
      identity,
      { owner, conversation, message: ids.at(-1)! },
      guard,
    );
    if (current() && result.note.id)
      this.db.transaction(() => {
        if (!this.rules(owner).find((r) => r.note === result.note.id)?.locked)
          this.put(owner, { ...draft.policy, note: result.note.id!, revision: result.revision, writer: "ai", sources });
        done();
      })();
  }
}
