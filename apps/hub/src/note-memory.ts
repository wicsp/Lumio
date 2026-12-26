import { attribution, attributedPlan, type Destination } from "./maintenance-attribution.ts";
import { deviceFiles } from "./device-files.ts";
import { bindPlanFiles } from "./file-citations.ts";
import { applyMaintenance, organize, memoryOption, validatePlan, type MaintenanceDraft } from "./maintenance.ts";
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
  workStore: import("@lumio/storage").SqliteWorkStore;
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
    // Retire unscheduled legacy reviews without touching prepared journals.
    this.db.query("UPDATE note_maintenance_events SET batch=event,state='superseded' WHERE root=? AND batch IS NULL AND event LIKE 'review:%'").run(this.root);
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
  // A check belongs to one identity and one load. Each message still needs
  // its own archival and provenance checks even when its page is shared.
  private visibility(owner: string, identity: Identity) {
    const conversation = this.modules.assistantMain.mainConversation(owner);
    const archived = this.modules.deskStore.archivedTurns(owner);
    const visible = new Set<string>(), verified = new Set<string>();
    const check = async (id: string) => {
      if (!conversation) return false;
      if (visible.has(id)) return true;
      const ref = await this.modules.resources.resolve(id, identity, { conversation: { owner, conversation } });
      if (ref.status === "visible") visible.add(id);
      return visible.has(id);
    };
    return async (ids: string[]) => {
      for (const id of ids) {
        if (verified.has(id)) continue;
        if (!await check(id)) return false;
        if (id.startsWith("amsg_")) {
          const input = publicInput(this.modules, owner, id);
          if (!input || input.message.conversation !== conversation || archived.has(input.turn.id)) return false;
          for (const subject of input.ids) if (!await check(subject)) return false;
        }
        verified.add(id);
      }
      return true;
    };
  }
  private allowed(owner: string, identity: Identity, ids: string[]) {
    return this.visibility(owner, identity)(ids);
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
  private async accessible(rule: Rule, allowed: (ids: string[]) => Promise<boolean>) {
    if (!(await allowed([rule.note, ...rule.resources, ...rule.sources]))) return;
    const doc = await this.doc(rule.note);
    const derived = doc.document.frontmatter.derived_from;
    if (Array.isArray(derived) && !(await allowed(derived.filter(id => Id.safeParse(id).success)))) return;
    return doc;
  }
  async load(owner: string, identity: Identity, ids: string[]) {
    if (!this.enabled) return [];
    const human = this.hub.actors().find((a) => a.id === owner && a.role === "human");
    if (!human || this.decide(human, { operation: "assistant.memory.read" }).result !== "allow") return [];
    const results: { note: string; title: string; revision: string; reason: string; body?: string }[] = [];
    let remaining = 1800,
      pinned = 0;
    const allowed = this.visibility(owner, identity);
    const candidates = this.rules(owner)
      .filter((r) => r.mode !== "off" && (!r.until || Date.parse(r.until) > this.now().getTime()))
      .sort((a, b) => Number(b.writer === "human") - Number(a.writer === "human") || b.priority - a.priority);
    for (const rule of candidates) {
      if (results.length >= 8) break;
      const resource = rule.resources.some((id) => ids.includes(id));
      if (!resource && (rule.resources.length || rule.mode !== "always")) continue;
      try {
        const doc = await this.accessible(rule, allowed);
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
      input.draft || this.modules.deskStore.archivedTurns(owner).has(input.turn.id) ||
      containsSensitiveText(input.message.content) ||
      (!job && input.turn.status !== "done") ||
      !this.modules.assistantMain.isMain(owner, input.message.conversation)
    )
      return;
    // The foreground model signals a discussion-only input through a persisted
    // tool receipt. Apply it also when a late job returns after restart.
    const calls = this.modules.assistantStore.calls(input.turn.id);
    if (calls.some(call => call.status === "succeeded" && (call.name === "writing__hold" ||
        (!job && call.name === "work__delegate" && call.args.method === "typst")))) return;
    const desk = input.desk ?? focus?.scene?.desk;
    const topics = this.modules.deskStore.get(owner).topics ?? [];
    const route = attribution(calls, topics,
      this.modules.workStore, desk, job ? this.hub.executionStore.get(job)?.spec.source?.task : undefined);
    // Keep the stable home ID even if the temporary desk closes while a job runs.
    const original = this.db
      .query<
        { scope: string },
        [string, string, string]
      >("SELECT scope FROM note_maintenance_events WHERE root=? AND owner=? AND event=?")
      .get(this.root, owner, message);
    const scope =
      (route.blocked ? "unassigned:" + message : route.home) ??
      original?.scope ??
      (desk && topics.find(t => t.id === desk)?.home) ??
      input.page ??
      focus?.primary?.id ??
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
       ORDER BY min(e.at) LIMIT 1`,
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
        const { message, turn, page, right, reply, ids: refs } = publicInput(this.modules, owner, id) ?? denied();
        const store = this.modules.assistantStore;
        const answer = store.answerForTurn(conversation, turn.id)?.content;
        // A reply identifies an earlier statement, never a destination. Do
        // not pull historical text or previously excluded turns into a batch.
        const quoted = reply && ids.find(source =>
          publicInput(this.modules, owner, source)?.turn.request_id === reply.request_id);
        const mentioned = refs.filter(ref => message.content.includes(ref));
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
          displayed: page,
          right,
          references: refs.filter(ref => ref !== page && ref !== right && !mentioned.includes(ref)),
          mentioned,
          replyTo: reply && { role: reply.role, message: quoted },
          user: message.content.slice(0, 3200),
          answer: answer && !containsSensitiveText(answer) ? answer.slice(0, 1800) : undefined,
          supplements,
        };
      }),
    );
  }
  private routing(owner: string, rows: EventRow[]) {
    const topics = this.modules.deskStore.get(owner).topics ?? [];
    const routes = rows.map(row => {
      const input = publicInput(this.modules, owner, row.message);
      if (!input) return;
      const task = row.job ? this.hub.executionStore.get(row.job)?.spec.source?.task : undefined;
      return attribution(this.modules.assistantStore.calls(input.turn.id), topics,
        this.modules.workStore, input.desk, task);
    });
    const stamp = (notes: Set<string>) => revisionHash(JSON.stringify([
      routes,
      topics.filter(t => notes.has(t.home)).map(t => [t.id, t.home, t.title, t.scope, t.archived]),
    ]));
    return { topics, routes, stamp };
  }

  // Recovery can reach the version journal without going through process().
  // Only the still-current, validated draft may publish a pending replacement.
  canPublish(owner: string, group: string, note: string) {
    const job = this.db.query<Job, [string, string, string]>(
      "SELECT * FROM note_memory_jobs WHERE root=? AND owner=? AND json_extract(plan,'$.group')=?",
    ).get(this.root, owner, group);
    if (!job?.plan) return false;
    const draft: MaintenanceDraft & { ownership?: string; archives?: string } = JSON.parse(job.plan);
    if (!draft.plan.edits.some(edit => draft.candidates[edit.index]?.note === note) ||
        draft.archives !== JSON.stringify(this.modules.deskStore.archivedDesks(owner))) return false;
    const rows = this.events(owner, job.scope, job.watermark);
    const relevant = new Set([job.scope, ...draft.candidates.map(c => c.note)]);
    return draft.ownership === this.routing(owner, rows).stamp(relevant);
  }

  private events(owner: string, scope: string, watermark: string) {
    return this.db.query<EventRow, [string, string, string, string]>(
      "SELECT * FROM note_maintenance_events WHERE root=? AND owner=? AND scope=? AND batch=? ORDER BY seq",
    ).all(this.root, owner, scope, watermark);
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
    const rows = this.events(owner, scope, watermark);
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
    // A different, known home can progress independently. Unknown focus waits.
    const sameScope = (desk?: string, page?: string) => {
      const home = desk && this.modules.deskStore.get(owner).topics?.find(t => t.id === desk)?.home;
      return !(home || page) || (home || page) === scope;
    };
    const active = () => {
      const store = this.modules.assistantStore;
      const running = store.latestTurn(conversation);
      if (running?.status === "running") {
        const message = store.userMessage(conversation, running.id);
        const input = message && publicInput(this.modules, owner, message.id);
        if (sameScope(input?.desk, input?.page)) return true;
      }
      return inputs.command(owner, {action:"list", conversation, pending:true, text:true}, this.now().toISOString())
        .items.some(i => i.status === "waiting" && now - Date.parse(i.accepted) < 30000 && sameScope(i.input?.focus?.scene?.desk, i.input?.focus?.primary?.id));
    };
    if(active()){
      this.db.query("UPDATE note_memory_jobs SET due=?"+where).run(now+2500,...key);
      return;
    }
    const head = () => this.db.query<{seq:number},[string,string,string]>(
      "SELECT seq FROM note_maintenance_events WHERE root=? AND owner=? AND scope=? AND event=message ORDER BY seq DESC LIMIT 1"
    ).get(this.root,owner,scope)?.seq ?? 0;
    const decision = head();
    // A later correction may belong to a different desk sharing this page.
    // Discard an uncommitted plan if the archive changed during generation.
    const archiveState = () => JSON.stringify(this.modules.deskStore.archivedDesks(owner));
    const archives = archiveState();
    // Re-read ownership, including on replay. Changing the active desk is
    // immaterial. Moving the task or replacing its home invalidates the draft.
    const saved = job.plan ? JSON.parse(job.plan) : undefined;
    const routingState = this.routing(owner, rows);
    const relevant = new Set<string>([scope]);
    for (const ref of saved?.candidates ?? []) relevant.add(ref.note);
    const currentDecision = () => head() === decision && !active() && archives === archiveState() &&
      routingState.stamp(relevant) === this.routing(owner, rows).stamp(relevant);
    // A prepared group is recovered through its version journal. An unpublished
    // plan is disposable and must be rebuilt after another decision.
    const reset = () => this.db.transaction(()=>{
      this.db.query("UPDATE note_maintenance_events SET batch=NULL,state='pending' WHERE root=? AND owner=? AND scope=? AND batch=? AND state!='foreground'").run(...key);
      this.db.query("DELETE FROM note_memory_jobs"+where).run(...key);
    })();
    const partial = saved?.group && this.modules.revisions!.journal.maintenanceGroup(owner,saved.group).length;
    if (saved?.type === "maintenance" && saved.ownership !== routingState.stamp(relevant)) {
      if (partial) return done("superseded");
      return reset();
    }
    if (saved && !partial && (saved.decision!==decision || archives !== (saved.archives ?? "[]"))) return reset();
    // Only already journalled work from the retired idle reviewer can resume.
    if (!partial && watermark.startsWith("review:")) return done("superseded");
    const ids: string[] = [];
    for (const id of JSON.parse(job.messages) as string[]) {
      const input = publicInput(this.modules, owner, id);
      if (input && !containsSensitiveText(input.message.content) && await this.allowed(owner, identity, [id])) ids.push(id);
    }
    if (!ids.length) {
      done("unavailable");
      return;
    }
    const findings = [];
    for (const row of rows)
      if (ids.includes(row.message) && row.job && row.summary && (await this.allowed(owner, identity, [row.job]))) {
        const job = this.hub.executionStore.get(row.job);
        if (!job || !FinalJobStatus.safeParse(job.status).success || job.status === "cancelled") continue;
        const task = job.spec.source?.task;
        if (task && !(await this.allowed(owner, identity, [task]))) continue;
        findings.push({ message: row.message, job: row.job, status: job.status, task, summary: row.summary });
      }
    if (rows.length && rows.every((r) => r.job) && !findings.length) {
      done("unavailable");
      return;
    }
    const verifiedJobs = new Set(findings.map(f => f.job));
    const routes = routingState.routes.flatMap((route, i) => {
      const { message, job } = rows[i]!;
      if (!route || !ids.includes(message) || (job && !verifiedJobs.has(job))) return [];
      return [{ ...route, message }];
    });
    const tasks = [...new Set(routes.flatMap(route => route.tasks))];
    const human = this.hub.recoveryIdentity(owner);
    if (routes.some(route => route.blocked || (route.home && route.home !== scope)) ||
        new Set(routes.map(route => route.topic).filter(Boolean)).size > 1 ||
        !(await this.allowed(owner, identity, tasks)) ||
        !(await this.allowed(owner, human, tasks))) return done("unassigned");
    if (
      !this.db
        .query("UPDATE note_memory_jobs SET attempts=attempts+1,due=?" + where + " AND due<=?")
        .run(now + 90000, ...key, now).changes
    )
      return;
    // Persist only a bounded stage name. Never log text, model output, or provider errors.
    const stage = (name: string) => {
      this.db.query("UPDATE note_maintenance_events SET state=? WHERE root=? AND owner=? AND scope=? AND batch=?")
        .run((job.attempts >= 2 ? "failed:" : "retry:") + name, ...key);
    };
    stage("evidence");
    const exchanges = await this.exchanges(ids, owner, conversation, identity);
    const shared = () =>
      process.env.LUMIO_SHARED_WRITING !== "0" &&
      process.env.LUMIO_VERSION_WRITES !== "0" &&
      this.decide(actor, { operation: "knowledge.document" }).result === "allow";
    // Keep reusable personal preferences in free conversation. A shared
    // document has one write path and never creates a parallel memory note.
    const documentsOnly = shared() && (scope !== "free" || findings.length > 0);
    const candidates = [];
    for (const r of documentsOnly || job.plan ? [] : this.rules(owner).sort((a, b) => b.priority - a.priority)) {
      if (candidates.length >= 5) break;
      if (
        r.writer !== "ai" ||
        r.locked ||
        r.mode === "off" ||
        (r.until && Date.parse(r.until) <= now) ||
        (r.resources.length ? !r.resources.includes(scope) : scope !== "free")
      )
        continue;
      const doc = await this.accessible(r, this.visibility(owner, identity)).catch(() => undefined);
      if (r.sources.length + ids.length <= 100 && doc?.revision === r.revision && doc.document.body.length <= 2000 &&
          !containsSensitiveText(doc.document.note.title) && !containsSensitiveText(doc.document.body))
        candidates.push({
          note: r.note,
          revision: r.revision,
          title: doc.document.note.title,
          body: doc.document.body,
        });
    }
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
    for (const doc of available) relevant.add(doc.document.note.id!);
    const owned = routes.length > 0 && routes.every(route => route.confirmed && route.home === scope);
    const inputsByMessage = ids.map(id => publicInput(this.modules, owner, id) ?? denied());
    const desks = new Set(inputsByMessage.map(input => input.desk).filter(id => id?.startsWith("desk_")));
    const homeTopic = routes.find(route => route.topic)?.topic;
    const ordinary = available.map(({ document }, index) => {
      const note = document.note.id!;
      const topic = routingState.topics.find(t => t.home === note && !t.archived &&
        (homeTopic ? t.id === homeTopic : desks.has(t.id)));
      const displayed = inputsByMessage.some(input => input.page === note);
      const right = inputsByMessage.some(input => input.right === note);
      const home = owned && note === scope;
      let destination: Destination = "ordinary";
      if (home) destination = "owned";
      else if (note === scope && desks.size)
        destination = topic && desks.size === 1 && desks.has(topic.id) ? "subject" : "reference";
      else if (routingState.topics.some(t => t.home === note) ||
               right || (displayed && (tasks.length || inputsByMessage.some(input => input.desk || input.reply))))
        destination = "reference";
      return {
        index, home, destination,
        displayed, right,
        scope: topic && !containsSensitiveText(topic.scope) ? topic.scope : undefined,
        topic: topic && !containsSensitiveText(topic.title) ? topic.title : undefined,
        title: document.note.title,
        body: document.body.slice(0, 10000),
        partial: document.body.length > 10000,
      };
    });
    let draft: Draft | MaintenanceDraft;
    if (job.plan) draft = JSON.parse(job.plan);
    else {
      // A late job refers to the original statement, not its arrival time.
      // Include subsequent decisions even when already written or processed.
      const corrections = this.db.query<{message:string}, [string,string,string,string]>(
        `SELECT message FROM note_maintenance_events
          WHERE root=?1 AND owner=?2 AND scope=?3 AND event=message
          AND seq > (SELECT min(seq) FROM note_maintenance_events WHERE root=?1 AND owner=?2
            AND event IN (SELECT value FROM json_each(?4)))
          AND message NOT IN (SELECT value FROM json_each(?4)) ORDER BY seq DESC LIMIT 6`
      ).all(this.root, owner, scope, JSON.stringify(ids));
      const laterCorrections = [];
      for (const { message } of corrections.reverse()) {
        const later = publicInput(this.modules, owner, message);
        if (later && !containsSensitiveText(later.message.content) && await this.allowed(owner, identity, [message]))
          laterCorrections.push(later.message.content.slice(0, 1000));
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
              { role: "system", content: documentsOnly ? organize : organize + memoryOption },
              {
                role: "user",
                content: JSON.stringify({
                  exchanges,
                  ...(tasks.length && { tasks: tasks.map(id => {
                    const title = this.modules.workStore.task(id)?.title;
                    return {
                      id, title: title && !containsSensitiveText(title) ? title : undefined,
                      messages: [...new Set(routes.filter(r => r.tasks.includes(id)).map(r => r.message))],
                    };
                  }) }),
                  ...(files.length && { fileSources: files.map(({ source, name, read }, index) => ({ index, source, name, read })) }),
                  findings,
                  ordinary,
                  ...(!documentsOnly && { memories: candidates }),
                  ...(job.attempts && { retry: "Use a minimal valid plan. Copy unique exact passages from the current body, including punctuation. Omit optional fields when absent. Return null if nothing to change." }),
                  laterCorrections,
                }),
              },
            ],
          },
          { signal: AbortSignal.any([this.modules.signal, AbortSignal.timeout(45000)]), token() {} },
        ),
      );
      if (!current()) return;
      if (!currentDecision()) return reset();
      stage("invalid_response");
      if (response.tool_calls.length || response.content.length > 25000) {
        this.db.query("UPDATE note_memory_jobs SET due=?" + where).run(now + 5000, ...key);
        return;
      }
      stage("parse");
      const result = JSON.parse(response.content.trim().replace(/^\x60{3}(?:json)?\s*|\x60{3}$/g, ""));
      if (containsSensitiveText(response.content)) return done("sensitive");
      if (result === null ||
          (Array.isArray(result?.edits) && !result.edits.length && result.create == null)) {
        done();
        return;
      }
      stage("plan");
      if ("edits" in result || "create" in result) {
        let plan;
        try {
          const attributed = attributedPlan(result, ordinary, exchanges.map(e => e.user));
          if (!attributed) return done("unassigned");
          plan = validatePlan(attributed, available);
          bindPlanFiles(plan, files);
        } catch (error) {
          // No effect has been attempted. Re-read candidates before trying a smaller edit.
          stage(error instanceof Error && error.name === "ZodError" ? "shape" : "selection");
          this.db.query("UPDATE note_memory_jobs SET due=?" + where).run(this.now().getTime() + 5000, ...key);
          throw error;
        }
        const sources = [...ids, ...new Set([...findings.map(f => f.job), ...tasks])];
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
          documentsOnly || typeof result.title !== "string" ||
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
      if (!this.db.query("UPDATE note_memory_jobs SET plan=?" + where).run(JSON.stringify({...draft,decision,archives,ownership:routingState.stamp(relevant)}), ...key).changes)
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
