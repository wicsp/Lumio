import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { HubError } from "./errors.ts";
import { newId } from "@lumio/foundation";
import {
  DESK_MAX_PRIMARY_PAPERS,
  DeskBrief,
  DeskTopic,
  TopicCommand,
  DeskState,
  DeskStateUpdate,
  PaperAnnotation,
  PaperAnnotationCreate,
  type DeskPaperRef,
} from "@lumio/schema";

/**
 * Per-owner persisted Paper Desk state & TextQuote overlay annotations (ADR 0103, 0104).
 */
export class DeskStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS desk_state (
        owner TEXT PRIMARY KEY REFERENCES actors(id),
        state TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS open_topics (
        owner TEXT PRIMARY KEY REFERENCES actors(id), state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archived_desks (
        owner TEXT NOT NULL REFERENCES actors(id), desk TEXT NOT NULL, PRIMARY KEY(owner,desk)
      );
      CREATE TABLE IF NOT EXISTS topic_receipts (
        owner TEXT REFERENCES actors(id), request TEXT, digest TEXT, desk TEXT, PRIMARY KEY(owner,request)
      );
      CREATE TABLE IF NOT EXISTS paper_annotations (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL REFERENCES actors(id),
        doc_id TEXT NOT NULL,
        author TEXT NOT NULL,
        kind TEXT NOT NULL,
        anchor TEXT NOT NULL,
        title TEXT,
        body TEXT NOT NULL,
        target_ref TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS paper_annotations_owner_doc ON paper_annotations(owner, doc_id, created);
      CREATE TABLE IF NOT EXISTS desk_brief (
        owner TEXT NOT NULL REFERENCES actors(id),
        desk_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        recent_changes TEXT NOT NULL,
        suggested_next TEXT NOT NULL,
        evaluator TEXT NOT NULL,
        updated TEXT NOT NULL,
        PRIMARY KEY (owner, desk_id)
      );
    `);
    if (
      !this.db
        .query<{ name: string }, []>("PRAGMA table_info(desk_state)")
        .all()
        .some((col) => col.name === "revision")
    ) {
      this.db.exec("ALTER TABLE desk_state ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
    }
  }

  private legacy(owner: string): DeskState {
    const row = this.db
      .query<
        { state: string; revision: number; updated: string },
        [string]
      >("SELECT state, revision, updated FROM desk_state WHERE owner = ?")
      .get(owner);
    if (!row) return { desks: {}, revision: 0 };
    try {
      const parsed = DeskState.safeParse({ ...JSON.parse(row.state), revision: row.revision, updated: row.updated });
      if (parsed.success) return parsed.data;
    } catch {
      /* fall back to empty desk */
    }
    return { desks: {}, revision: 0 };
  }

  archivedDesks(owner: string) {
    return this.db.query<{ desk: string }, [string]>(
      "SELECT desk FROM archived_desks WHERE owner=? ORDER BY desk"
    ).all(owner).map(row => row.desk);
  }

  // Match the last successful topic opening in discussion(). Group calls
  // once, avoiding a full scan per turn. Shared pages are never archive keys.
  archivedTurns(owner: string) {
    if (!this.archivedDesks(owner).length) return new Set<string>();
    const rows = this.db.query<{ turn: string }, [string]>(`
      WITH opened AS (
        SELECT turn, max(rowid), json_extract(record,'$.result.id') AS desk
        FROM assistant_calls WHERE status='succeeded' AND json_extract(record,'$.name')='topic__manage'
          AND json_extract(record,'$.args.op')='open' GROUP BY turn
      )
      SELECT r.turn FROM assistant_requests r LEFT JOIN opened o ON o.turn=r.turn
        JOIN archived_desks a ON a.owner=r.owner
          AND a.desk=coalesce(o.desk, CASE WHEN json_valid(r.input) THEN json_extract(r.input,'$.focus.scene.desk') END)
      WHERE r.owner=?`).all(owner);
    return new Set(rows.map(row => row.turn));
  }

  get(owner: string, topics = true): DeskState {
    const old = this.legacy(owner);
    if (!topics) return old;
    const row = this.db.query<{ state: string }, [string]>("SELECT state FROM open_topics WHERE owner=?").get(owner);
    if (!row) return old;
    const active = DeskState.parse(JSON.parse(row.state));
    const archived = new Set(this.archivedDesks(owner));
    for (const topic of active.topics ?? []) if (archived.has(topic.id)) topic.archived = true;
    return {
      ...old,
      topics: active.topics,
      active_desk: active.active_desk ?? old.active_desk,
      desks: { ...old.desks, ...active.desks },
    };
  }

  private persist(owner: string, state: DeskState, now: string) {
    const next = DeskState.parse({ ...state, revision: state.revision + 1, updated: now });
    const topics = next.topics ?? [];
    const active = next.active_desk;
    const legacy = Object.fromEntries(Object.entries(next.desks).filter(([k]) => !k.startsWith("desk_")));
    const current = Object.fromEntries(topics.map((t) => [t.id, next.desks[t.id] ?? []]));
    const onTopic = topics.some((t) => t.id === active);
    this.db
      .query(
        "INSERT INTO desk_state(owner,state,revision,updated) VALUES (?,?,?,?) ON CONFLICT(owner) DO UPDATE SET state=excluded.state,revision=excluded.revision,updated=excluded.updated",
      )
      .run(owner, JSON.stringify({ desks: legacy, active_desk: onTopic ? "free" : active }), next.revision, now);
    if (topics.length) {
      this.db
        .query("INSERT OR REPLACE INTO open_topics VALUES (?,?)")
        .run(owner, JSON.stringify({ topics: topics.map(({ archived, ...topic }) => topic), desks: current, active_desk: onTopic ? active : undefined }));
    } else this.db.query("DELETE FROM open_topics WHERE owner=?").run(owner);
    return this.get(owner);
  }

  put(
    owner: string,
    update: DeskStateUpdate,
    now = new Date().toISOString(),
    withTopics = false,
  ): { state: DeskState; conflict?: boolean } {
    const valid = DeskStateUpdate.parse(update);
    return this.db
      .transaction(() => {
        const current = this.get(owner);
        const ids = new Set(current.topics?.map((t) => t.id));
        const invalid = (id: string) => id.startsWith("desk_") && (!withTopics || !ids.has(id));
        if (
          (valid.expected_revision !== undefined && valid.expected_revision !== current.revision) ||
          (withTopics && valid.expected_revision === undefined) ||
          invalid(valid.active_desk ?? "") || current.topics?.some(t => t.archived && t.id === valid.active_desk) ||
          Object.keys(valid.desks).some(invalid)
        )
          return { state: this.get(owner, withTopics), conflict: true };
        const desks = { ...valid.desks };
        for (const id of ids) if (!desks[id]) desks[id] = current.desks[id] ?? [];
        for (const t of current.topics ?? []) if (t.archived) desks[t.id] = current.desks[t.id] ?? [];
        const active_desk = !withTopics && ids.has(current.active_desk ?? "") ? current.active_desk : valid.active_desk;
        this.persist(owner, { ...current, desks, active_desk }, now);
        return { state: this.get(owner, withTopics) };
      })
      .immediate();
  }

  private readonly topicBriefs = new Map<string, { fingerprint: string; brief: DeskBrief }>();

  replay(owner: string, command: TopicCommand) {
    const row = this.db
      .query<
        { digest: string; desk: string },
        [string, string]
      >("SELECT digest,desk FROM topic_receipts WHERE owner=? AND request=?")
      .get(owner, command.request_id);
    if (!row) return;
    if (row.digest !== digest(command)) throw conflict();
    return { id: row.desk, state: this.get(owner) };
  }

  topic(owner: string, command: TopicCommand, createdHome?: string, now = new Date()) {
    return this.db
      .transaction(() => {
        const prior = this.replay(owner, command);
        if (prior) return prior;
        const state = this.get(owner);
        if (state.revision !== command.expected_revision) throw conflict();
        const topics = (state.topics ??= []);
        const action = command.action;
        const id = action.op === "open" ? "desk_" + newId("idea", now, randomBytes).slice(5) : action.id;
        if (action.op === "open") {
          const home = action.home ?? createdHome;
          if (!home) throw conflict();
          topics.push(
            DeskTopic.parse({ id, home, title: action.title, scope: action.scope ?? "", watching: [], excluded: [] }),
          );
          state.active_desk = id;
          state.desks[id] = [{ kind: "note", id: home }];
        } else {
          const topic = topics.find((t) => t.id === id);
          if (!topic) throw conflict();
          if (topic.archived && action.op !== "archive") throw conflict();
          if (action.op === "archive") {
            if (action.archived) {
              this.db.query("INSERT OR IGNORE INTO archived_desks VALUES(?,?)").run(owner, id);
              if (state.active_desk === id) state.active_desk = "free";
            } else {
              this.db.query("DELETE FROM archived_desks WHERE owner=? AND desk=?").run(owner, id);
              state.active_desk = id;
            }
          } else if (action.op === "close") {
            state.topics = topics.filter((t) => t.id !== id);
            delete state.desks[id];
            if (state.active_desk === id) state.active_desk = "free";
            this.db.query("DELETE FROM desk_brief WHERE owner=? AND desk_id=?").run(owner, id);
          } else if (action.op === "scope") topic.scope = action.scope;
          else if (action.op === "home") {
            const rest = (state.desks[id] ?? []).filter((p) => p.id !== action.home && p.id !== topic.home);
            if (rest.length >= DESK_MAX_PRIMARY_PAPERS) throw conflict();
            topic.home = action.home;
            state.desks[id] = [{ kind: "note", id: action.home }, ...rest];
          } else {
            topic.watching = topic.watching.filter((t) => t !== action.task);
            topic.excluded = topic.excluded.filter((t) => t !== action.task);
            if (action.mode === "watch") topic.watching.push(action.task);
            if (action.mode === "exclude") topic.excluded.push(action.task);
            if (!DeskTopic.safeParse(topic).success) throw conflict();
          }
          this.topicBriefs.delete(JSON.stringify([owner, id]));
        }
        const next = this.persist(owner, state, now.toISOString());
        this.db
          .query("INSERT INTO topic_receipts VALUES (?,?,?,?)")
          .run(owner, command.request_id, digest(command), id);
        return { state: next, id };
      })
      .immediate();
  }

  placePrimary(
    owner: string,
    deskId: string | undefined,
    paper: DeskPaperRef,
    now = new Date().toISOString(),
  ): { state: DeskState; placed: boolean; full: boolean } {
    const current = this.get(owner);
    const targetDesk = deskId || current.active_desk || "free";
    if (targetDesk.startsWith("desk_") && !current.topics?.some((t) => t.id === targetDesk && !t.archived)) throw conflict();
    const list = [...(current.desks[targetDesk] ?? [])];
    const key = `${paper.kind}:${paper.id}`;
    if (list.some((item) => `${item.kind}:${item.id}` === key)) {
      return { state: current, placed: true, full: false };
    }
    // Never silently evict the human's existing primary papers when the 4-paper cap is reached.
    if (list.length >= DESK_MAX_PRIMARY_PAPERS) {
      return { state: current, placed: false, full: true };
    }
    list.push(paper);
    const saved = this.put(
      owner,
      {
        active_desk: targetDesk,
        desks: { ...current.desks, [targetDesk]: list },
        expected_revision: current.revision,
      },
      now,
      true,
    );
    return { state: saved.state, placed: !saved.conflict, full: false };
  }

  listAnnotations(owner: string, docId: string): PaperAnnotation[] {
    const rows = this.db
      .query<
        {
          id: string;
          owner: string;
          doc_id: string;
          author: string;
          kind: string;
          anchor: string;
          title: string | null;
          body: string;
          target_ref: string | null;
          created: string;
          updated: string;
        },
        [string, string]
      >(
        "SELECT id, owner, doc_id, author, kind, anchor, title, body, target_ref, created, updated FROM paper_annotations WHERE owner = ? AND doc_id = ? ORDER BY created ASC",
      )
      .all(owner, docId);
    const out: PaperAnnotation[] = [];
    for (const row of rows) {
      try {
        const parsed = PaperAnnotation.safeParse({
          id: row.id,
          owner: row.owner,
          doc_id: row.doc_id,
          author: row.author,
          kind: row.kind,
          anchor: JSON.parse(row.anchor),
          ...(row.title ? { title: row.title } : {}),
          body: row.body,
          ...(row.target_ref ? { target_ref: JSON.parse(row.target_ref) } : {}),
          created: row.created,
          updated: row.updated,
        });
        if (parsed.success) out.push(parsed.data);
      } catch {
        /* skip malformed row */
      }
    }
    return out;
  }

  createAnnotation(owner: string, input: PaperAnnotationCreate, now = new Date()): PaperAnnotation {
    const valid = PaperAnnotationCreate.parse(input);
    const ts = now.toISOString();
    const id = newId("ann", now, randomBytes);
    const record = PaperAnnotation.parse({
      id,
      owner,
      doc_id: valid.doc_id,
      author: valid.author,
      kind: valid.kind,
      anchor: valid.anchor,
      ...(valid.title ? { title: valid.title } : {}),
      body: valid.body,
      ...(valid.target_ref ? { target_ref: valid.target_ref } : {}),
      created: ts,
      updated: ts,
    });
    this.db
      .query(
        `INSERT INTO paper_annotations (id, owner, doc_id, author, kind, anchor, title, body, target_ref, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.owner,
        record.doc_id,
        record.author,
        record.kind,
        JSON.stringify(record.anchor),
        record.title ?? null,
        record.body,
        record.target_ref ? JSON.stringify(record.target_ref) : null,
        record.created,
        record.updated,
      );
    return record;
  }

  deleteAnnotation(owner: string, id: string): boolean {
    const res = this.db.query("DELETE FROM paper_annotations WHERE id = ? AND owner = ?").run(id, owner);
    return res.changes > 0;
  }

  // Pre-fix rows may contain other projects. Only reuse summaries verified
  // against scoped inputs in this Hub process. No change to the on-disk schema.
  private readonly briefInputs = new Map<string, string>();

  getBrief(owner: string, deskId: string, fingerprint?: string): DeskBrief | undefined {
    if (deskId.startsWith("desk_")) {
      const cached = this.topicBriefs.get(JSON.stringify([owner, deskId]));
      return cached && cached.fingerprint === fingerprint ? cached.brief : undefined;
    }
    const key = this.briefInputs.get(JSON.stringify([owner, deskId]));
    if (key === undefined || (fingerprint !== undefined && key !== fingerprint)) return undefined;
    const row = this.db
      .query<
        {
          desk_id: string;
          summary: string;
          recent_changes: string;
          suggested_next: string;
          evaluator: string;
          updated: string;
        },
        [string, string]
      >("SELECT desk_id, summary, recent_changes, suggested_next, evaluator, updated FROM desk_brief WHERE owner = ? AND desk_id = ?")
      .get(owner, deskId);
    if (!row) return undefined;
    const parsed = DeskBrief.safeParse(row);
    return parsed.success ? parsed.data : undefined;
  }

  putBrief(owner: string, brief: DeskBrief, fingerprint = ""): DeskBrief {
    const valid = DeskBrief.parse(brief);
    if (valid.desk_id.startsWith("desk_")) {
      if (this.get(owner).topics?.some((t) => t.id === valid.desk_id))
        this.topicBriefs.set(JSON.stringify([owner, valid.desk_id]), { fingerprint, brief: valid });
      return valid;
    }
    this.db
      .query(
        `INSERT INTO desk_brief (owner, desk_id, summary, recent_changes, suggested_next, evaluator, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, desk_id) DO UPDATE SET
           summary = excluded.summary,
           recent_changes = excluded.recent_changes,
           suggested_next = excluded.suggested_next,
           evaluator = excluded.evaluator,
           updated = excluded.updated`,
      )
      .run(
        owner,
        valid.desk_id,
        valid.summary,
        valid.recent_changes,
        valid.suggested_next,
        valid.evaluator,
        valid.updated,
      );
    this.briefInputs.set(JSON.stringify([owner, valid.desk_id]), fingerprint);
    return valid;
  }
}

function digest(command: TopicCommand) {
  return createHash("sha256").update(JSON.stringify(command.action)).digest("hex");
}
function conflict() {
  return new HubError("CONFLICT", { key: "editing.revision_conflict", args: [] });
}
