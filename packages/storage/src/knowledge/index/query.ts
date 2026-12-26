import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Database } from "bun:sqlite";
import { CheckResult, KnowledgeGraph, KnowledgeOriginal, LinksResult, NoteDetail, ReadingStatus, SearchResult, Timestamp, type Link, type NoteRef } from "@lumio/schema";
import { CoreError } from "@lumio/foundation";
import { extractCitations, parseFrontmatter, resolveMarkdownPath } from "@lumio/knowledge";
import { readOriginalFile } from "../originals.ts";
import { unsupportedWorkNotes, vaultFileAt } from "../vault.ts";
import { scopedRead, indexFailure, noteRef, snippet, withIndex, readIndex, type IndexOptions, type NoteRow } from "./store.ts";

export interface QueryOptions extends IndexOptions { includePrivate?: boolean }
export interface SearchOptions extends QueryOptions { type?: NoteRef["type"]; limit?: number }

function resolveReference(db: Database, reference: string, includePrivate = false): NoteRow {
  const candidates = db.query<NoteRow, [string, string, string, string, number]>(
    "SELECT * FROM notes WHERE (path=? OR id=? OR citekey=? OR filename=?) AND (private=0 OR ?=1) ORDER BY path",
  ).all(reference, reference, reference, reference, Number(includePrivate));
  if (candidates.length === 1) return candidates[0]!;
  if (!candidates.length) throw new CoreError("NOTE_NOT_FOUND", { key: "query.note_not_found_candidates_none", args: [] });
  throw new CoreError("AMBIGUOUS_REFERENCE", { key: "query.reference_matches_multiple_notes_candidates", args: [candidates.map((n) => n.path).join("\n")] });
}

export async function searchNotes(root: string, query: string, options: SearchOptions = {}): Promise<SearchResult> {
  if (query && !query.trim()) throw new CoreError("INVALID_QUERY", { key: "service.query_must_not_contain_only_whitespace", args: [] });
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new CoreError("INVALID_LIMIT", { key: "query.limit_must_be_a_positive_integer", args: [] });
  return withIndex(root, options, (db) => {
    const fts = Array.from(query).length >= 3;
    const filter = "(n.private=0 OR $private=1) AND ($type IS NULL OR coalesce(host.type,n.type)=$type)";
    const from = (fts ? "fulltext JOIN notes n ON n.rowid=fulltext.rowid" : "notes n") + " LEFT JOIN notes host ON host.path=n.host_path";
    const match = fts ? "fulltext MATCH $query" : "n.search_text LIKE $query ESCAPE '\\'";
    const params = {
      query: fts ? `"${query.replaceAll('"', '""')}"` : `%${query.replace(/[\\%_]/g, "\\$&")}%`,
      private: Number(options.includePrivate ?? false), type: options.type ?? null,
    };
    const bodyHits = `SELECT coalesce(host.rowid,n.rowid) AS id, n.search_text AS text, ${fts ? "bm25(fulltext)" : "0"} AS rank
      FROM ${from} WHERE ${filter} AND ${match} ${query ? "" : "AND n.host_path IS NULL"}`;
    const originals = !query ? "SELECT NULL AS id, NULL AS body, NULL AS rank WHERE 0" : `
      SELECT n.rowid AS id, o.body, ${fts ? "bm25(originals_fts)" : "0"} AS rank
      FROM originals_fts o JOIN original_files f ON f.rowid=o.rowid JOIN notes n ON n.id=f.owner LEFT JOIN notes host ON host.path=n.host_path
      WHERE ${filter} AND n.private=0 AND
        ((n.type='paper' AND f.owner GLOB 'pap_*') OR (n.type='source' AND f.owner GLOB 'src_*'))
        AND (SELECT count(*) FROM notes WHERE id=n.id)=1
        AND ${fts ? "originals_fts MATCH $query" : "o.body LIKE $query ESCAPE '\\'"}`;
    const cte = `WITH body_hits AS MATERIALIZED (${bodyHits}), original_hits AS MATERIALIZED (${originals}),
      hits AS (
        SELECT id, text, rank, 0 AS priority FROM body_hits
        UNION ALL SELECT id, body AS text, rank, 1 AS priority FROM original_hits
      ), merged AS (
        SELECT *, row_number() OVER (PARTITION BY id ORDER BY priority, rank, text) AS choice FROM hits
      )`;
    const total = db.query<{ total: number }, typeof params>(`${cte} SELECT count(*) AS total FROM merged WHERE choice=1`).get(params)!.total;
    const rows = db.query<NoteRow & { text: string; priority: number }, typeof params & { limit: number }>(
      `${cte} SELECT n.*, h.text, h.priority FROM merged h JOIN notes n ON n.rowid=h.id WHERE h.choice=1
       ORDER BY h.priority, h.rank, n.mtime DESC, n.path LIMIT $limit`,
    ).all({ ...params, limit });
    return SearchResult.parse({ query, total, hits: rows.map(row => {
      const fm = JSON.parse(row.frontmatter);
      const created = Timestamp.safeParse(fm.created).data;
      const status = row.type === "paper" || row.type === "source" ? ReadingStatus.safeParse(fm.status ?? "to-read").data : undefined;
      return { note: noteRef(row), snippet: snippet(row.text, query),
        matched_in: query ? (row.priority === 0 ? "body" : "original") : null, status: status ?? null, created: created ?? null };
    }) });
  });
}

export async function showOriginal(root: string, reference: string, options: IndexOptions & { readOnly?: boolean } = {}) {
  const index = options.readOnly ? readIndex : withIndex;
  const { note, path } = await index(root, options, db => {
    const row = resolveReference(db, reference);
    if ((row.type === "paper" && row.id?.startsWith("pap_")) || (row.type === "source" && row.id?.startsWith("src_"))) {
      const paths = db.query<{ path: string }, [string]>("SELECT path FROM original_files WHERE owner=? LIMIT 2").all(row.id!);
      if (paths.length === 1) return { note: noteRef(row), path: paths[0]!.path };
    }
    throw new CoreError("NOTE_NOT_FOUND", { key: "query.note_not_found_candidates_none", args: [] });
  });
  const original = await readOriginalFile(root, path);
  if (original.frontmatter.of !== note.id) throw new CoreError("NOTE_NOT_FOUND", { key: "query.note_not_found_candidates_none", args: [] });
  return KnowledgeOriginal.parse({ note, path, ...original });
}

// Context assembly resolves linked notes concurrently. Group only reads
// submitted synchronously, before any I/O starts. No snapshot or result is
// cached across awaits. Each query retains its own visibility predicate.
interface Lookup {
  read(db: Database): () => void;
  reject(error: unknown): void;
}
const pendingReads = new Map<string, { parse: IndexOptions["parse"]; group: Lookup[] }>();

function lookupIndex<T>(root: string, options: IndexOptions, query: (db: Database) => T): Promise<T> {
  const current = scopedRead(root, options, query);
  if (current) return current;
  const key = JSON.stringify([root, options.stateDir]);
  const pending = pendingReads.get(key);
  if (pending && pending.parse !== options.parse) return withIndex(root, options, query);
  const group = pending?.group ?? [];
  if (!pending) {
    pendingReads.set(key, { parse: options.parse, group });
    queueMicrotask(() => {
      pendingReads.delete(key);
      // Publish only after the read transaction succeeds. A missing reference
      // fails its own lookup, a failed index refresh fails the whole batch.
      void withIndex(root, options, db => group.map(item => item.read(db))).then(
        results => { for (const finish of results) finish(); },
        error => { for (const item of group) item.reject(error); },
      );
    });
  }
  return new Promise<T>((resolve, reject) => group.push({
    read(db) {
      try {
        const value = query(db);
        return () => resolve(value);
      } catch (error) {
        return () => reject(indexFailure(error));
      }
    },
    reject,
  }));
}

export async function noteById(root: string, id: string, options: QueryOptions & {readOnly?:boolean} = {}): Promise<NoteRef | undefined> {
  return (options.readOnly ? readIndex : lookupIndex)(root, options, db => {
    const rows = db.query<NoteRow, [string, number]>("SELECT * FROM notes WHERE id=? AND (private=0 OR ?=1) LIMIT 2")
      .all(id, Number(options.includePrivate ?? false));
    return rows.length === 1 ? noteRef(rows[0]!) : undefined;
  });
}

export async function showNote(root: string, reference: string, options: QueryOptions = {}): Promise<NoteDetail> {
  return lookupIndex(root, options, (db) => {
    const row = resolveReference(db, reference, options.includePrivate);
    return NoteDetail.parse({ note: noteRef(row), frontmatter: JSON.parse(row.frontmatter), body: row.body });
  });
}

/** Resolve an authorized note from the existing index without refreshing it, then read its current bytes. */
export async function readNoteForReview(root: string, id: string, options: QueryOptions): Promise<string> {
  const missing = () => new CoreError("NOTE_NOT_FOUND", { key: "query.note_not_found_candidates_none", args: [] });
  const row = await readIndex(root, options, db => resolveReference(db, id, options.includePrivate));
  if (row.id !== id) throw missing();
  const file = await vaultFileAt(root, row.path);
  if (!file || (file.private && !options.includePrivate)) throw missing();
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw missing(); });
  try {
    if (!(await handle.stat()).isFile()) throw missing();
    const bytes = await handle.readFile();
    if (parseFrontmatter(bytes).data.id !== id) throw missing();
    return bytes.toString("utf8");
  } finally { await handle.close(); }
}

export async function noteLinks(root: string, reference: string, options: QueryOptions = {}): Promise<LinksResult> {
  return lookupIndex(root, options, (db) => {
    const row = resolveReference(db, reference, options.includePrivate);
    type Edge = { from_path: string; source: Link["source"]; target: string; resolved_path: string | null };
    const out = (table: "links" | "ai_links") => db.query<Edge, [string]>(`SELECT * FROM ${table} WHERE from_path=? ORDER BY rowid`).all(row.path).map((edge): Link => {
      const target = edge.resolved_path ? db.query<NoteRow, [string]>("SELECT * FROM notes WHERE path=?").get(edge.resolved_path) : null;
      const visible = target && (!target.private || options.includePrivate);
      return { source: edge.source, target: edge.target, dangling: !visible, ...(visible ? { note: noteRef(target) } : {}) };
    });
    const into = (table: "links" | "ai_links") => db.query<Edge, [string]>(`SELECT * FROM ${table} WHERE resolved_path=? ORDER BY from_path, rowid`).all(row.path).flatMap((edge) => {
      const from = db.query<NoteRow, [string]>("SELECT * FROM notes WHERE path=?").get(edge.from_path)!;
      return from.private && !options.includePrivate ? [] : [{ source: edge.source, target: edge.target, dangling: false, note: noteRef(from) }];
    });
    // ADR 0053：AI 笔记的链接单独列出，缺失表示没有。
    const aiOutgoing = out("ai_links"), aiIncoming = into("ai_links");
    return LinksResult.parse({ note: noteRef(row), outgoing: out("links"), incoming: into("links"),
      ...(aiOutgoing.length ? { ai_outgoing: aiOutgoing } : {}), ...(aiIncoming.length ? { ai_incoming: aiIncoming } : {}) });
  });
}

/** References used for bibliography exports are always public, including the source note. */
export async function collectCitations(root: string, reference: string, options: IndexOptions = {}): Promise<{ papers: NoteRef[]; warnings: string[] }> {
  const msg = options.text ?? ((key: string, ...args: unknown[]) => key.replace(/\$\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])));
  return withIndex(root, options, (db) => {
    const row = resolveReference(db, reference);
    if (row.type === "ai-note") return { papers: [], warnings: [] };
    const { citations, ignored } = extractCitations(row.body, row.path);
    const papers = new Map<string, NoteRef>();
    const warnings: string[] = ignored ? [msg("${0} citations inside AI blocks were excluded", ignored)] : [];
    for (const citation of citations) {
      const column = citation.source === "markdown" ? "path" : citation.source === "cite" ? "citekey" : "filename";
      const target = citation.source === "markdown" ? resolveMarkdownPath(row.path, citation.target) : citation.target;
      const matches = target === undefined ? [] : db.query<NoteRow, [string]>(`SELECT * FROM notes WHERE ${column}=? ORDER BY path`).all(target);
      // Match the graph's path/unique-filename resolution; LaTeX keys only match papers.
      const candidates = citation.source === "cite" ? matches.filter((n) => n.type === "paper") : matches;
      const paper = candidates.length === 1 ? candidates[0] : undefined;
      if (paper?.type === "paper" && !paper.private && paper.citekey) papers.set(paper.citekey, noteRef(paper));
      else if (citation.source === "cite" && !candidates.some((n) => n.private)) warnings.push(msg("Citekey not found: ${0}", citation.target));
    }
    return { papers: [...papers.values()], warnings };
  });
}

export async function checkLinks(root: string, options: QueryOptions = {}): Promise<CheckResult> {
  const unsupported = await unsupportedWorkNotes(root, options.includePrivate);
  return withIndex(root, options, (db) => {
    type Edge = { from_path: string; source: Link["source"]; target: string };
    const edges = db.query<Edge, [number, number]>(`
      SELECT l.* FROM links l JOIN notes n ON n.path=l.from_path
      WHERE l.resolved_path IS NULL AND (n.private=0 OR ?=1)
        AND (?=1 OR NOT EXISTS (SELECT 1 FROM notes p WHERE p.private=1 AND
          l.source='wikilink' AND p.filename=l.target))
      ORDER BY l.from_path, l.target, l.rowid
    `).all(Number(options.includePrivate ?? false), Number(options.includePrivate ?? false));
    const dangling = edges.map((edge) => ({
      from: noteRef(db.query<NoteRow, [string]>("SELECT * FROM notes WHERE path=?").get(edge.from_path)!),
      source: edge.source, target: edge.target,
    }));
    return CheckResult.parse({ unsupported_work_notes: unsupported, dangling, total: dangling.length });
  });
}

/** Count visible notes referencing any of the supplied resources, once per note. */
export async function countKnowledgeReferences(root: string, targets: readonly string[], options: QueryOptions = {}): Promise<number> {
  if (!targets.length) return 0;
  return withIndex(root, options, db => db.query<{ count: number }, { targets: string; includePrivate: number }>(`
    WITH targets AS (SELECT value FROM json_each($targets)), refs AS (
      SELECT from_path FROM derived_from WHERE target IN (SELECT value FROM targets)
      UNION
      SELECT from_path FROM resource_links WHERE target IN (SELECT value FROM targets)
    )
    SELECT count(*) AS count FROM refs JOIN notes n ON n.path=refs.from_path
    WHERE n.private=0 OR $includePrivate=1
  `).get({ targets: JSON.stringify(targets), includePrivate: Number(options.includePrivate ?? false) })!.count);
}

/** Whole graph comes from one consistent index snapshot, never a per-note query loop. */
export async function knowledgeGraph(root: string, options: SearchOptions = {}): Promise<KnowledgeGraph> {
  return readIndex(root, options, db => {
    const params = { private: Number(options.includePrivate ?? false), type: options.type ?? null };
    const rows = db.query<NoteRow, typeof params>(`SELECT * FROM notes WHERE (private=0 OR $private=1)
      AND ($type IS NULL OR type=$type)
      AND host_path IS NULL AND path NOT LIKE '.trash/%' AND path NOT LIKE '%/.trash/%' ORDER BY path`).all(params);
    const shown = new Set(rows.map(row => row.path)), edges = new Map<string, { from: string; to: string; count: number }>();
    let dangling = 0;
    const links = db.query<{ from_path: string; resolved_path: string | null }, []>("SELECT from_path,resolved_path FROM links ORDER BY from_path,resolved_path,rowid").all();
    for (const link of links) {
      if (!shown.has(link.from_path)) continue;
      if (link.resolved_path === null) { dangling++; continue; }
      if (!shown.has(link.resolved_path) || link.from_path === link.resolved_path) continue;
      const key = JSON.stringify([link.from_path, link.resolved_path]);
      const edge = edges.get(key) ?? { from: link.from_path, to: link.resolved_path, count: 0 }; edge.count++; edges.set(key, edge);
    }
    return KnowledgeGraph.parse({ nodes: rows.map(noteRef), edges: [...edges.values()], dangling,
      generated_at: db.query<{ updated_at: string }, []>("SELECT updated_at FROM metadata").get()!.updated_at });
  });
}
