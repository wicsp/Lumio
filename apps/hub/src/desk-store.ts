import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { newId } from "@lumio/foundation";
import {
  DESK_MAX_PRIMARY_PAPERS,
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
    `);
  }

  get(owner: string): DeskState {
    const row = this.db
      .query<{ state: string; updated: string }, [string]>("SELECT state, updated FROM desk_state WHERE owner = ?")
      .get(owner);
    if (!row) return { desks: {} };
    try {
      const parsed = DeskState.safeParse({ ...JSON.parse(row.state), updated: row.updated });
      if (parsed.success) return parsed.data;
    } catch { /* fall back to empty desk */ }
    return { desks: {} };
  }

  put(owner: string, update: DeskStateUpdate, now = new Date().toISOString()): DeskState {
    const valid = DeskStateUpdate.parse(update);
    const payload = JSON.stringify({
      ...(valid.active_desk ? { active_desk: valid.active_desk } : {}),
      desks: valid.desks,
    });
    this.db
      .query(
        `INSERT INTO desk_state (owner, state, updated) VALUES (?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET state = excluded.state, updated = excluded.updated`,
      )
      .run(owner, payload, now);
    return DeskState.parse({ ...valid, updated: now });
  }

  placePrimary(owner: string, deskId: string | undefined, paper: DeskPaperRef, now = new Date().toISOString()): DeskState {
    const current = this.get(owner);
    const targetDesk = deskId || current.active_desk || "free";
    const list = [...(current.desks[targetDesk] ?? [])];
    const key = `${paper.kind}:${paper.id}`;
    const exists = list.some(item => `${item.kind}:${item.id}` === key);
    if (!exists) {
      if (list.length >= DESK_MAX_PRIMARY_PAPERS) {
        // Respect the 4-paper cognitive cap by keeping the newest 3 + placed paper
        list.splice(0, list.length - (DESK_MAX_PRIMARY_PAPERS - 1));
      }
      list.push(paper);
    }
    return this.put(
      owner,
      {
        active_desk: targetDesk,
        desks: { ...current.desks, [targetDesk]: list },
      },
      now,
    );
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
}
