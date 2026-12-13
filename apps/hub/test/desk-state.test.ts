import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DeskState } from "@lumio/schema";
import { DeskStore } from "../src/desk-store.ts";

function setupDb() {
  const db = new Database(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE actors (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL, created TEXT NOT NULL);
    INSERT INTO actors VALUES ('act_01J00000000000000000000001', 'alice', 'human', '2026-12-13T00:00:00.000Z');
    INSERT INTO actors VALUES ('act_01J00000000000000000000002', 'bob', 'human', '2026-12-13T00:00:00.000Z');
  `);
  return db;
}

test("DeskStore persists per-owner desk state and enforces the 4-paper cap on placePrimary", () => {
  const db = setupDb();
  const store = new DeskStore(db);
  const alice = "act_01J00000000000000000000001";
  const bob = "act_01J00000000000000000000002";

  expect(store.get(alice)).toEqual({ desks: {} });

  const saved = store.put(
    alice,
    {
      active_desk: "free",
      desks: {
        free: [
          { kind: "note", id: "n1", title: "Note 1" },
          { kind: "note", id: "n2", title: "Note 2" },
        ],
      },
    },
    "2026-12-13T10:00:00.000Z",
  );
  expect(DeskState.parse(saved).desks.free).toHaveLength(2);
  expect(store.get(bob)).toEqual({ desks: {} });

  // Deduplicates existing paper
  const dup = store.placePrimary(alice, "free", { kind: "note", id: "n1" }, "2026-12-13T10:01:00.000Z");
  expect(dup.desks.free).toHaveLength(2);

  // Appends up to 4 and evicts oldest when placing a 5th
  store.placePrimary(alice, "free", { kind: "note", id: "n3" }, "2026-12-13T10:02:00.000Z");
  store.placePrimary(alice, "free", { kind: "note", id: "n4" }, "2026-12-13T10:03:00.000Z");
  const capped = store.placePrimary(alice, "free", { kind: "task", id: "t5" }, "2026-12-13T10:04:00.000Z");
  expect(capped.desks.free?.map(p => p.id)).toEqual(["n2", "n3", "n4", "t5"]);

  db.close();
});
