import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Id, type NoteVersion } from "@lumio/schema";
import { CoreError, newId } from "@lumio/foundation";
import { editableMetadata, parseFrontmatter } from "@lumio/knowledge";
import { vaultFileAt } from "./vault.ts";
import { originalBytes, parseOriginal } from "./originals.ts";
import { writeFileAtomic } from "./write.ts";
import { withIndex, type IndexOptions } from "./index/store.ts";

export const revisionHash = (raw: string | Buffer) => createHash("sha256").update(raw).digest("hex");
const conflict = (): never => {
  throw new CoreError("REVISION_CONFLICT", { key: "write.file_changed_during_processing_run_again", args: [] });
};
export interface VersionOrigin {
  owner?: string;
  actor?: string;
  writer: NoteVersion["writer"];
  reason: string;
  source?: string;
  maintenance?: { group: string; sources: string[] };
  citations?: { id: string; revision: string }[];
  model?: string;
}
export interface VersionRow {
  seq: number;
  root: string;
  note: string;
  path: string;
  original: number;
  batch: string;
  owner: string | null;
  base: string | null;
  target: string;
  at: string;
  origin: string;
  state: string;
  fingerprint: string;
}
export function versionImage(raw: string) {
  const { data, body } = parseFrontmatter(raw);
  return { title: String(data.title ?? data.of ?? ""), body: body.toString("utf8"), revision: revisionHash(raw) };
}
/** Preserve a complete changed range. An empty after is a deletion, never a new claim.
 * Include both sides of moves and the surrounding lines for short corrections. */
export function contribution(row: VersionRow) {
  const origin: VersionOrigin = JSON.parse(row.origin);
  if (row.original || !["human", "external"].includes(origin.writer) || ["restore", "undo"].includes(origin.reason))
    return;
  const a = row.base === null ? { body: "", title: "" } : versionImage(row.base),
    b = versionImage(row.target);
  if (a.body === b.body && a.title === b.title) return;
  const before = a.body.split("\n"),
    after = b.body.split("\n");
  let start = 0,
    left = before.length,
    right = after.length;
  while (start < left && start < right && before[start] === after[start]) start++;
  while (left > start && right > start && before[left - 1] === after[right - 1]) {
    left--;
    right--;
  }
  return {
    line: start + 1,
    before: before.slice(start, left).join("\n"),
    after: after.slice(start, right).join("\n"),
    prefix: before[start - 1] ?? "",
    suffix: before[left] ?? "",
    title_before: a.title,
    title_after: b.title,
  };
}

export function versionEvidence(row: VersionRow) {
  const origin: VersionOrigin = JSON.parse(row.origin);
  const refs = new Map<string, string | undefined>();
  if (origin.source && Id.safeParse(origin.source).success) refs.set(origin.source, undefined);
  for (const id of origin.maintenance?.sources ?? []) refs.set(id, undefined);
  for (const citation of origin.citations ?? []) refs.set(citation.id, citation.revision);
  for (const raw of [row.base, row.target]) {
    if (!raw) continue;
    const { data } = parseFrontmatter(raw);
    if (Array.isArray(data.derived_from))
      for (const id of data.derived_from)
        if (Id.safeParse(id).success && id !== row.note && !refs.has(id)) refs.set(id, undefined);
    if (Array.isArray(data.evidence))
      for (const claim of data.evidence)
        if (Array.isArray(claim?.sources))
          for (const s of claim.sources)
            if (Id.safeParse(s?.id).success && /^[a-f0-9]{64}$/.test(s.revision)) refs.set(s.id, s.revision);
  }
  return [...refs].map(([id, revision]) => ({ id, revision }));
}

/** The same journal indexes single writes and acts as the write-ahead plan for groups.
 * Writes and watcher observations run under the Hub's vault coordinator. */
export class VersionStore {
  constructor(
    private db: Database,
    private vault: string,
    private options: IndexOptions = {},
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS note_versions(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT NOT NULL, note TEXT NOT NULL, path TEXT NOT NULL,
      original INTEGER NOT NULL, batch TEXT NOT NULL, owner TEXT, origin TEXT NOT NULL, at TEXT NOT NULL,
      base TEXT, target TEXT NOT NULL, state TEXT NOT NULL, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS note_version_sources(source TEXT,seq INTEGER REFERENCES note_versions(seq) ON DELETE CASCADE,PRIMARY KEY(source,seq));
      CREATE INDEX IF NOT EXISTS versions_by_note ON note_versions(root,note,original,seq);
      CREATE INDEX IF NOT EXISTS versions_by_batch ON note_versions(root,batch,owner);
      CREATE INDEX IF NOT EXISTS versions_by_maintenance ON note_versions(root,owner,json_extract(origin,'$.maintenance.group'));`);
  }
  get root() {
    return realpathSync(this.vault);
  }
  atomic<T>(fn: () => T) {
    return this.db.transaction(fn).immediate();
  }
  static purge(db: Database, root: string, note: string) {
    for (const table of ["knowledge_edits", "knowledge_creations", "note_memory_rules", "note_versions"]) {
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      if (table === "knowledge_edits" && !db.query("SELECT 1 FROM sqlite_master WHERE name='note_versions'").get())
        continue;
      if (table === "knowledge_creations")
        db.query(
          "DELETE FROM knowledge_creations WHERE vault=? AND (json_extract(result,'$.id')=? OR json_extract(result,'$.note.id')=?)",
        ).run(root, note, note);
      else if (table === "knowledge_edits")
        db.query(
          "DELETE FROM knowledge_edits WHERE json_extract(result,'$.document.note.id')=? AND path IN (SELECT path FROM note_versions WHERE root=? AND note=?)",
        ).run(note, root, note);
      else db.query("DELETE FROM " + table + " WHERE root=? AND note=?").run(root, note);
    }
  }
  get(seq: number) {
    return this.db
      .query<VersionRow, [string, number]>("SELECT * FROM note_versions WHERE root=? AND seq=?")
      .get(this.root, seq);
  }
  // Byte counts measure logical images. Identical adjacent images are an
  // upper bound for deduplication, not permission to remove a journal row.
  inventory(owner: string) {
    return this.db
      .query<
        { versions: number; bytes: number; originals: number; human: number; links: number; duplicate_bytes: number },
        [string, string]
      >(
        `WITH images AS (
       SELECT *, lag(target) OVER(PARTITION BY note,original ORDER BY seq) previous
       FROM note_versions WHERE root=? AND owner=? AND state='applied')
       SELECT count(*) versions,coalesce(sum(length(cast(target AS BLOB))+coalesce(length(cast(base AS BLOB)),0)),0) bytes,
       coalesce(sum(original),0) originals,coalesce(sum(json_extract(origin,'$.writer')='human'),0) human,
       coalesce(sum((SELECT count(*) FROM note_version_sources s WHERE s.seq=images.seq)),0) links,
       coalesce(sum(CASE WHEN base=previous THEN length(cast(base AS BLOB)) ELSE 0 END),0) duplicate_bytes FROM images`,
      )
      .get(this.root, owner)!;
  }
  evidenceRows(note: string, owner: string) {
    return this.db
      .query<VersionRow, [string, string, string]>(
        `SELECT * FROM note_versions WHERE root=? AND note=? AND owner=? AND state='applied'
      AND original=0 AND (json_extract(origin,'$.writer')='human' OR json_extract(origin,'$.source') IS NOT NULL)
      ORDER BY seq DESC LIMIT 24`,
      )
      .all(this.root, note, owner);
  }
  protectOriginal(note: string, path: string, raw: string, owner: string) {
    if (this.last(note, true)?.target !== raw)
      this.record(note, path, null, raw, { writer: "external", reason: "pre-extraction", owner }, new Date(), true);
  }
  list(note: string, older = Number.MAX_SAFE_INTEGER) {
    return this.db
      .query<
        VersionRow,
        [string, string, number]
      >("SELECT * FROM note_versions WHERE root=? AND note=? AND seq<? AND state!='baseline' ORDER BY seq DESC LIMIT 11")
      .all(this.root, note, older);
  }
  batch(owner: string, batch: string) {
    return this.db
      .query<
        VersionRow,
        [string, string, string]
      >("SELECT * FROM note_versions WHERE root=? AND owner=? AND batch=? ORDER BY seq")
      .all(this.root, owner, batch);
  }
  maintenanceGroup(owner: string, group: string) {
    return this.db.query<VersionRow, [string,string,string]>(
      "SELECT * FROM note_versions WHERE root=? AND owner=? AND json_extract(origin,'$.maintenance.group')=? ORDER BY seq"
    ).all(this.root, owner, group);
  }
  linked(message: string, owner: string) {
    return this.db
      .query<VersionRow, [string, string, string]>(
        `SELECT v.* FROM note_version_sources s JOIN note_versions v ON v.seq=s.seq
      WHERE s.source=? AND v.root=? AND v.owner=? AND v.state='applied' ORDER BY v.seq DESC LIMIT 30`,
      )
      .all(message, this.root, owner);
  }
  pending() {
    return this.db
      .query<VersionRow, [string]>("SELECT * FROM note_versions WHERE root=? AND state='pending' ORDER BY seq")
      .all(this.root);
  }
  state(seq: number, value: "applied" | "conflict") {
    this.db.query("UPDATE note_versions SET state=? WHERE seq=? AND state='pending'").run(value, seq);
  }
  private last(note: string, original: boolean) {
    return this.db
      .query<
        VersionRow,
        [string, string, number]
      >("SELECT * FROM note_versions WHERE root=? AND note=? AND original=? AND state IN ('applied','baseline') ORDER BY seq DESC LIMIT 1")
      .get(this.root, note, +original);
  }
  record(
    note: string,
    path: string,
    base: string | null,
    target: string,
    origin: VersionOrigin,
    at = new Date(),
    original = false,
    batch = newId("evt", at, randomBytes),
    fingerprint = "",
    state = "applied",
  ) {
    if (base === target && state !== "pending") return;
    const last = this.last(note, original);
    if (state === "applied" && last?.target === target && origin.writer !== "external") return;
    if (state === "applied" && last && base !== null && last.target !== base && origin.writer !== "external")
      this.record(note, path, last.target, base, { writer: "external", reason: "observed" }, at, original);
    const inserted = this.db
      .query(
        `INSERT INTO note_versions(root,note,path,original,batch,owner,origin,at,base,target,state,fingerprint)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        this.root,
        note,
        path,
        +original,
        batch,
        origin.owner ?? null,
        JSON.stringify(origin),
        at.toISOString(),
        base,
        target,
        state,
        fingerprint,
      );
    if (origin.owner) {
      const seq = Number(inserted.lastInsertRowid);
      for (const { id } of versionEvidence(this.get(seq)!))
        this.db.query("INSERT OR IGNORE INTO note_version_sources VALUES(?,?)").run(id, seq);
    }
  }
  async read(note: string, original?: string) {
    const row = await withIndex(this.root, this.options, (db) => {
      const matches = db.query<{ path: string }, [string]>("SELECT path FROM notes WHERE id=?").all(note);
      return matches.length === 1 ? matches[0] : undefined;
    });
    if (!row) return conflict();
    const file = await vaultFileAt(this.root, row.path);
    if (!file) return conflict();
    const bytes = await readFile(file.path);
    const { data } = parseFrontmatter(bytes);
    if (
      data.id !== note ||

      !editableMetadata(data, String(data.type)) ||
      !Buffer.from(bytes.toString()).equals(bytes)
    )
      return conflict();
    if (!original) return { path: row.path, raw: bytes.toString() };
    const source = await originalBytes(this.root, original);
    if (parseOriginal(source).frontmatter.of !== note) return conflict();
    return { path: original, raw: source.toString() };
  }
  async observe(path: string) {
    const file = await vaultFileAt(this.root, path);
    if (!file) return;
    const { data } = parseFrontmatter(await readFile(file.path));
    if (!Id.safeParse(data.id).success ||  !editableMetadata(data, String(data.type))) return;
    const id = String(data.id),
      current = await this.read(id);
    const last = this.last(id, false);
    if (current.path !== path || last?.target === current.raw) return;
    // A file can be visible while Git/index finalization is still pending.
    // Let the original receipt record its author instead of attributing it to the watcher.
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_edits'").get() &&
        this.db.query("SELECT 1 FROM knowledge_edits WHERE ready=0 AND path=? AND after=?").get(path, current.raw))
      return;
    if (
      this.db
        .query("SELECT 1 FROM note_versions WHERE root=? AND note=? AND state='pending' AND target=?")
        .get(this.root, id, current.raw)
    )
      return;
    this.record(
      id,
      path,
      last?.target ?? null,
      current.raw,
      { writer: "external", reason: last ? "observed" : "baseline" },
      new Date(),
      false,
      undefined,
      "",
      last ? "applied" : "baseline",
    );
  }
  async publish(row: VersionRow, finalize: (path: string, bytes: Buffer) => Promise<void>, guard: () => Promise<void>) {
    if (row.state !== "pending") return;
    const read = () => this.read(row.note, row.original ? row.path : undefined);
    const current = await read();
    if (current.path !== row.path || (current.raw !== row.base && current.raw !== row.target)) {
      this.state(row.seq, "conflict");
      return;
    }
    const bytes = Buffer.from(row.target);
    if (current.raw !== row.target) {
      await writeFileAtomic(join(this.root, row.path), bytes, {
        expectedContent: Buffer.from(current.raw),
        beforeCommit: async () => {
          await guard();
          const check = await read();
          if (check.path !== row.path || check.raw !== row.base) conflict();
        },
      });
    }
    if ((await read()).raw !== row.target) {
      this.state(row.seq, "conflict");
      return;
    }
    await finalize(row.path, bytes);
    this.state(row.seq, "applied");
  }
}
