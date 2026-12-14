import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { newId } from "@lumio/foundation";
import {
  DESK_MAX_PRIMARY_PAPERS,
  DeskBrief,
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
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(desk_state)").all().some(col => col.name === "revision")) {
      this.db.exec("ALTER TABLE desk_state ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
    }
  }

  get(owner: string): DeskState {
    const row = this.db
      .query<{ state: string; revision: number; updated: string }, [string]>(
        "SELECT state, revision, updated FROM desk_state WHERE owner = ?",
      )
      .get(owner);
    if (!row) return { desks: {}, revision: 0 };
    try {
      const parsed = DeskState.safeParse({ ...JSON.parse(row.state), revision: row.revision, updated: row.updated });
      if (parsed.success) return parsed.data;
    } catch { /* fall back to empty desk */ }
    return { desks: {}, revision: 0 };
  }

  put(owner: string, update: DeskStateUpdate, now = new Date().toISOString()): { state: DeskState; conflict?: boolean } {
    const valid = DeskStateUpdate.parse(update);
    const current = this.get(owner);
    if (valid.expected_revision !== undefined && valid.expected_revision !== current.revision) {
      return { state: current, conflict: true };
    }
    const nextRevision = current.revision + 1;
    const payload = JSON.stringify({
      ...(valid.active_desk ? { active_desk: valid.active_desk } : {}),
      desks: valid.desks,
    });
    this.db
      .query(
        `INSERT INTO desk_state (owner, state, revision, updated) VALUES (?, ?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET state = excluded.state, revision = excluded.revision, updated = excluded.updated`,
      )
      .run(owner, payload, nextRevision, now);
    return {
      state: DeskState.parse({
        ...(valid.active_desk ? { active_desk: valid.active_desk } : {}),
        desks: valid.desks,
        revision: nextRevision,
        updated: now,
      }),
    };
  }

  placePrimary(
    owner: string,
    deskId: string | undefined,
    paper: DeskPaperRef,
    now = new Date().toISOString(),
  ): { state: DeskState; placed: boolean; full: boolean } {
    const current = this.get(owner);
    const targetDesk = deskId || current.active_desk || "free";
    const list = [...(current.desks[targetDesk] ?? [])];
    const key = `${paper.kind}:${paper.id}`;
    if (list.some(item => `${item.kind}:${item.id}` === key)) {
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
      >("SELECT id, owner, doc_id, author, kind, anchor, title, body, target_ref, created, updated FROM paper_annotations WHERE owner = ? AND doc_id = ? ORDER BY created ASC")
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
      } catch { /* skip malformed row */ }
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
    const res = this.db
      .query("DELETE FROM paper_annotations WHERE id = ? AND owner = ?")
      .run(id, owner);
    return res.changes > 0;
  }

  // Pre-fix rows may contain other projects. Only reuse summaries verified
  // against scoped inputs in this Hub process. No change to the on-disk schema.
  private readonly briefInputs = new Map<string, string>();

  getBrief(owner: string, deskId: string, fingerprint?: string): DeskBrief | undefined {
    const key = this.briefInputs.get(JSON.stringify([owner, deskId]));
    if (key === undefined || (fingerprint !== undefined && key !== fingerprint)) return undefined;
    const row = this.db
      .query<
        { desk_id: string; summary: string; recent_changes: string; suggested_next: string; evaluator: string; updated: string },
        [string, string]
      >("SELECT desk_id, summary, recent_changes, suggested_next, evaluator, updated FROM desk_brief WHERE owner = ? AND desk_id = ?")
      .get(owner, deskId);
    if (!row) return undefined;
    const parsed = DeskBrief.safeParse(row);
    return parsed.success ? parsed.data : undefined;
  }

  putBrief(owner: string, brief: DeskBrief, fingerprint = ""): DeskBrief {
    const valid = DeskBrief.parse(brief);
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
      .run(owner, valid.desk_id, valid.summary, valid.recent_changes, valid.suggested_next, valid.evaluator, valid.updated);
    this.briefInputs.set(JSON.stringify([owner, valid.desk_id]), fingerprint);
    return valid;
  }
}
