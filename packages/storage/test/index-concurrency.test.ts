import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cp, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@lumio/knowledge";
import { readIndex, withIndex, withIndexReads } from "../src/knowledge/index/store.ts";
import { searchNotes, showNote, noteLinks } from "../src/index.ts";

// Hub 与本地 CLI 是两个进程，可能同时更新同一个 index.sqlite（P1-2 review）。
const fixture = fileURLToPath(new URL("../../../fixtures/query-vault", import.meta.url));
const loop = fileURLToPath(new URL("./helpers/search-loop.ts", import.meta.url));
let temp: string, vault: string, stateDir: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "lumio-index-concurrency-"));
  vault = join(temp, "vault"); stateDir = join(temp, "state");
  await cp(fixture, vault, { recursive: true });
});
afterEach(() => rm(temp, { recursive: true, force: true }));

test("index waits for locks instead of failing, and uses WAL", async () => {
  await searchNotes(vault, "index", { stateDir });
  const db = new Database(join(stateDir, "index.sqlite"), { readonly: true });
  expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
  db.close();
});

test("several processes querying and updating one index concurrently all succeed", async () => {
  for (const tag of ["P1", "P2", "P3", "P4"]) await writeFile(join(vault, "research/ideas", `${tag}.md`), `# ${tag}\n`);
  const children = ["P1", "P2", "P3", "P4"].map((tag) => Bun.spawn(["bun", loop, vault, stateDir, tag, "12"], { stdout: "ignore", stderr: "pipe" }));
  const results = await Promise.all(children.map(async (child) => ({ code: await child.exited, stderr: await new Response(child.stderr).text() })));
  expect(results).toEqual(results.map(() => ({ code: 0, stderr: "" })));
}, 30_000);

test("a symlinked vault and its real path share the same index across refreshes and snapshot reads", async () => {
  const alias = join(temp, "linked-vault");
  await symlink(vault, alias, "dir");
  const canonical = await realpath(vault);
  await withIndex(alias, { stateDir }, db => db.exec("CREATE TABLE marker(id INTEGER)"));
  const inspect = (db: Database) => db.query("SELECT vault, (SELECT count(*) FROM marker) AS n FROM metadata").get();
  for (const root of [canonical, alias]) {
    expect(await readIndex(root, { stateDir }, inspect)).toEqual({ vault: canonical, n: 0 });
  }
  const results = await Promise.all([alias, canonical, alias, canonical].map(root => withIndex(root, { stateDir }, inspect)));
  for (const result of results) expect(result).toEqual({ vault: canonical, n: 0 });

  // Retargeting the same alias must not expose another vault's snapshot.
  const other = join(temp, "other");
  await cp(fixture, other, { recursive: true });
  await unlink(alias);
  await symlink(other, alias, "dir");
  await expect(readIndex(alias, { stateDir }, inspect)).rejects.toMatchObject({ code: "INDEX_FAILED" });
  expect(await withIndex(alias, { stateDir }, db => db.query("SELECT vault FROM metadata").get()))
    .toEqual({ vault: await realpath(other) });
});

test("rebuilding a corrupt index also removes stale WAL files", async () => {
  await searchNotes(vault, "index", { stateDir });
  await writeFile(join(stateDir, "index.sqlite"), "not a database");
  await writeFile(join(stateDir, "index.sqlite-wal"), "stale");
  expect((await searchNotes(vault, "index", { stateDir })).total).toBeGreaterThan(0);
  const wal = Bun.file(join(stateDir, "index.sqlite-wal"));
  expect((await wal.exists()) ? await wal.text() : "").not.toBe("stale");
});

test("switching a fresh index to WAL waits for an existing rollback-journal reader", async () => {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, "index.sqlite");
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE placeholder (value TEXT)"); db.close();
  const child = Bun.spawn([process.execPath, "-e", `import {Database} from "bun:sqlite";
const db=new Database(process.argv[1]); db.exec("BEGIN; SELECT * FROM placeholder");
console.log("locked"); await Bun.sleep(300); db.exec("ROLLBACK");db.close();`, path], { stdout: "pipe", stderr: "pipe" });
  try {
    const reader = child.stdout.getReader(); const ready = await reader.read(); reader.releaseLock();
    expect(new TextDecoder().decode(ready.value)).toContain("locked");
    expect((await searchNotes(vault, "index", { stateDir })).total).toBeGreaterThan(0);
    expect(await child.exited).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("short reads reopen the derived index, preserve existing tables and never replay the caller", async () => {
  const short = () => Object.assign(new Error("synthetic short read"), { code: "SQLITE_IOERR_SHORT_READ" });
  await withIndex(vault, { stateDir }, db => db.exec("CREATE TABLE preservation_marker (value INTEGER)"));
  await writeFile(join(vault, "research/ideas/Added.md"), "# New idea");
  let parses = 0;
  const result = await withIndex(vault, {
    stateDir, parse(bytes) {
      if (++parses < 3) throw short();
      return parseFrontmatter(bytes);
    },
  }, db => db.query("SELECT count(*) AS n FROM preservation_marker").get());
  expect(result).toEqual({ n: 0 });
  expect(parses).toBe(3);
  for (const fn of [readIndex, withIndex]) {
    let calls = 0;
    await expect(fn(vault, { stateDir }, () => { calls++; throw short(); })).rejects.toMatchObject({ code: "INDEX_FAILED" });
    expect(calls).toBe(1);
  }
  await writeFile(join(vault, "research/ideas/More.md"), "# Another idea");
  parses = 0;
  await expect(withIndex(vault, { stateDir, parse() { parses++; throw short(); } }, () => 0))
    .rejects.toMatchObject({ code: "INDEX_FAILED" });
  expect(parses).toBe(3);
});

test("one preparation shares freshness, separates visibility and closes before writes", async () => {
  const ref = "research/ideas/Main.md";
  await withIndexReads(async finish => {
    const [first, second] = await Promise.all([showNote(vault, ref, {stateDir}), noteLinks(vault, ref, {stateDir})]);
    expect(second.note.id).toBe(first.note.id);
    await expect(showNote(vault, "Private", { stateDir })).rejects.toMatchObject({code:"NOTE_NOT_FOUND"});
    expect((await showNote(vault, "Private", {stateDir,includePrivate:true})).note.type).toBe("asset");
    expect(finish()).toEqual({refreshes:1, reads:4});
    await writeFile(join(vault, ref), "# after tool write");
    expect((await showNote(vault, ref, {stateDir})).body).toContain("after tool write");
  });
  await writeFile(join(vault, ref), "# after external edit");
  await withIndexReads(async finish => {
    expect((await showNote(vault, ref, {stateDir})).body).toContain("external edit");
    expect(finish().refreshes).toBe(1);
  });
});
