import type { Database } from "bun:sqlite";
import { DESK_MAX_PRIMARY_PAPERS, DeskState, DeskStateUpdate, type DeskPaperRef } from "@lumio/schema";

/**
 * Per-owner persisted Paper Desk state (ADR 0103).
 * Stored in hub.sqlite so multiple devices share the same desk and the built-in Assistant
 * can place papers onto a user's desk via `ui.desk_place`.
 */
export class DeskStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS desk_state (
        owner TEXT PRIMARY KEY REFERENCES actors(id),
        state TEXT NOT NULL,
        updated TEXT NOT NULL
      );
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
}
