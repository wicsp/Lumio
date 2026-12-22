import { containsSensitiveText } from "@lumio/foundation";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, sep } from "node:path";
import { Database } from "bun:sqlite";
import {
  DEVICE_CONTENT_LIMIT,
  FileRoots,
  Inventory,
  type DeviceFileQuery,
  type DeviceFileReply,
  type FileHit,
  type FileHeartbeat,
} from "@lumio/schema";

const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const textFile = /\.(?:md|txt|typ|csv|tsv|html?|json|bib|tex|rst|log|ya?ml|py|ts|js)$/i;
const hashLimit = DEVICE_CONTENT_LIMIT;
async function pdfBody(bytes: Buffer) {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(Uint8Array.from(bytes));
  let body = "",
    partial = false;
  try {
    for (let page = 1; page <= pdf.numPages; page++) {
      if (page > 120 || body.length >= 240000) {
        partial = true;
        break;
      }
      const sheet = await pdf.getPage(page);
      try {
        const items = (await sheet.getTextContent()).items;
        const line = items
          .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
          .join(" ")
          .replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, "")
          .trim();
        if (line) body += "[" + page + "] " + line + "\n";
        else partial = true;
      } finally {
        sheet.cleanup();
      }
    }
    return { body: body.slice(0, 240000), partial: partial || body.length > 240000 || !body };
  } finally {
    await pdf.cleanup();
  }
}
type Entry = FileHit & { body: string; path: string; physical: string; stamp: string };
type Settings = ReturnType<typeof FileRoots.parse>;
const signature = (v: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) =>
  [v.dev, v.ino, v.size, v.mtimeMs, v.ctimeMs].join(":");

async function inspect(
  path: string,
  source: string,
  base: string,
  previous?: Entry,
  capture?: (bytes: Buffer) => void,
): Promise<Entry> {
  const s = await lstat(path);
  if (!s.isFile() || s.nlink !== 1 || (await realpath(path)) !== path) throw Error("unavailable");
  const name = path.slice(base.length + 1),
    stamp = signature(s);
  if (name.length > 512) throw Error("unsupported");
  if (previous?.stamp === stamp && previous.source === source && previous.name === name) return previous;
  const physical = s.dev + ":" + s.ino;
  let body = "",
    partial = false,
    revision = digest(stamp),
    verification: FileHit["verification"] = "metadata";
  // Avoid hydrating sparse / cloud-only items and reading arbitrary large files.
  if (s.size <= hashLimit && (!s.size || s.blocks > 0)) {
    const f = await open(path, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (signature(await f.stat()) !== stamp) throw Error("changed");
      const bytes = Buffer.alloc(s.size);
      let offset = 0;
      while (offset < s.size) {
        const n = (await f.read(bytes, offset, s.size - offset, offset)).bytesRead;
        if (!n) throw Error("changed");
        offset += n;
      }
      if (signature(await f.stat()) !== stamp) throw Error("changed");
      verification = "content";
      revision = digest(bytes);
      if (capture) capture(bytes);
      else if (/\.pdf$/i.test(name)) {
        try {
          ({ body, partial } = await pdfBody(bytes));
        } catch {
          partial = true;
        }
      } else if (textFile.test(name) && !bytes.subarray(0, 4096).includes(0)) {
        body = bytes.subarray(0, 64000).toString("utf8");
        partial = bytes.length > 64000;
      }
    } finally {
      await f.close();
    }
  }
  return {
    source,
    name,
    physical,
    ...(partial && { partial }),
    path,
    stamp,
    key: digest(JSON.stringify([source, base, physical])),
    revision,
    verification,
    bytes: s.size,
    modified: s.mtime.toISOString(),
    body,
  };
}

/** Device-local, disposable snapshot. Never take a path from a Hub request. */
export class FileIndex {
  private active?: { config: Settings; report: Inventory; db: Database };
  private generation = 0;
  get report() {
    return this.active?.report ?? null;
  }
  clear() {
    this.generation++;
    this.active?.db.close();
    this.active = undefined;
  }
  async scan(config: Settings) {
    const generation = ++this.generation;
    const revision = digest(JSON.stringify(config));
    if (this.active?.report.revision !== revision) {
      this.active?.db.close();
      this.active = undefined;
    }
    const db = new Database(":memory:");
    db.exec("CREATE TABLE files (key TEXT PRIMARY KEY,path TEXT UNIQUE,search TEXT,row TEXT)");
    const add = db.prepare("INSERT INTO files VALUES(?,?,?,?)");
    const old = this.active?.db.query<{ row: string }, [string]>("SELECT row FROM files WHERE path=?");
    const types = new Map<string, { type: string; files: number; bytes: number }>();
    const seen = new Set<string>();
    let files = 0,
      bytes = 0,
      hashed = 0,
      duplicateFiles = 0,
      duplicateBytes = 0,
      unreadable = 0,
      truncated = false,
      visited = 0,
      stored = 0;
    const walk = async (dir: string, source: string, base: string, depth: number): Promise<void> => {
      if (depth > 24 || (await realpath(dir)) !== dir) {
        unreadable++;
        return;
      }
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (generation !== this.generation) return;
        if (++visited > 20000 || stored > 32 * 1024 * 1024) {
          truncated = true;
          return;
        }
        if (
          entry.name.startsWith(".") ||
          entry.isSymbolicLink() ||
          /^(node_modules|id_rsa|id_ed25519|credentials|secrets?)(\.|$)|\.(pem|p12|key|photoslibrary|app)$/i.test(
            entry.name,
          )
        )
          continue;
        const path = join(dir, entry.name);
        try {
          if (entry.isDirectory()) {
            await walk(path, source, base, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          const prior = old?.get(path);
          const item = await inspect(path, source, base, prior ? JSON.parse(prior.row) : undefined);
          if (containsSensitiveText(item.name) || containsSensitiveText(item.body)) {
            unreadable++;
            continue;
          }
          add.run(
            item.key,
            path,
            (item.name + "\n" + item.body).normalize("NFKC").toLowerCase(),
            JSON.stringify(item),
          );
          stored += Buffer.byteLength(item.body);
          if (item.partial) truncated = true;
          files++;
          bytes += item.bytes;
          if (item.verification === "content") {
            hashed++;
            if (seen.has(item.revision)) {
              duplicateFiles++;
              duplicateBytes += item.bytes;
            }
            seen.add(item.revision);
          }
          const type = extname(item.name).toLowerCase().slice(0, 24) || "other";
          const t = types.get(type) ?? { type, files: 0, bytes: 0 };
          t.files++;
          t.bytes += item.bytes;
          types.set(type, t);
        } catch {
          unreadable++;
        }
      }
    };
    try {
      for (const root of config.roots) {
        try {
          if (!isAbsolute(root.path) || !(await lstat(root.path)).isDirectory()) throw Error("invalid root");
          const base = await realpath(root.path);
          if (base === sep) throw Error("root filesystem");
          await walk(base, root.label, base, 0);
        } catch {
          unreadable++;
        }
      }
      if (generation !== this.generation) return;
      const report = Inventory.parse({
        owner: config.owner,
        revision,
        scanned: new Date().toISOString(),
        roots: config.roots.map((x) => x.label),
        files,
        bytes,
        hashed,
        duplicateFiles,
        duplicateBytes,
        unreadable,
        truncated,
        types: [...types.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 24),
      });
      this.active?.db.close();
      this.active = { config, db, report };
    } finally {
      if (this.active?.db !== db) db.close();
    }
  }
  async answer(q: DeviceFileQuery): Promise<DeviceFileReply> {
    const { id, operation: op } = q,
      a = this.active;
    const valid = () =>
      a &&
      a === this.active &&
      q.owner === a.report.owner &&
      q.revision === a.report.revision &&
      Date.parse(q.expires) > Date.now();
    if (!a || !valid()) return { id, state: "unavailable", hits: [] };
    const query = op.op === "search" ? op.query.normalize("NFKC").toLowerCase() : "";
    const rows =
      op.op !== "search"
        ? a.db.query<{ row: string }, [string]>("SELECT row FROM files WHERE key=?").all(op.key)
        : a.db
            .query<
              { row: string },
              [string]
            >("SELECT row FROM files WHERE instr(search,?1)>0 ORDER BY instr(search,?1),key LIMIT 8")
            .all(query);
    const hits: FileHit[] = [];
    for (const row of rows) {
      const cached: Entry = JSON.parse(row.row);
      const root = a.config.roots.find((r) => r.label === cached.source)!;
      try {
        const base = await realpath(root.path);
        if (!cached.path.startsWith(base + sep)) throw Error("source changed");
        let bytes: Buffer | undefined;
        const fresh = await inspect(
          cached.path,
          root.label,
          base,
          op.op === "search" ? cached : undefined,
          op.op !== "search"
            ? (b) => {
                bytes = b;
              }
            : undefined,
        );
        if (
          !valid() ||
          fresh.key !== cached.key ||
          fresh.revision !== cached.revision ||
          fresh.revision !== (op.op !== "search" ? op.revision : cached.revision)
        )
          return { id, state: "changed", hits: [] };
        const { stamp, path, physical, body, ...hit } = cached;
        if (op.op === "content") {
          if (!bytes || hit.verification !== "content") return { id, state: "unavailable", hits: [] };
          return { id, state: "ok", hits: [hit], content: bytes.toString("base64") };
        }
        const offset = op.op === "read" ? (op.offset ?? 0) : 0;
        const at = Math.max(0, body.normalize("NFKC").toLowerCase().indexOf(query) - 80);
        hits.push({
          ...hit,
          ...(body && op.op === "search" ? { excerpt: body.slice(at, at + 400) } : {}),
          ...(body && op.op === "read"
            ? { text: body.slice(offset, offset + 12000), partial: !!hit.partial || body.length > offset + 12000 }
            : {}),
        });
      } catch {
        return { id, state: "missing", hits: [] };
      }
    }
    return { id, state: op.op !== "search" && !hits.length ? "missing" : "ok", hits };
  }
}

export class FileSource {
  readonly index = new FileIndex();
  private next = 0;
  private scanning?: Promise<void>;
  private previous = "";
  private reply?: DeviceFileReply;
  constructor(private dir: string) {}
  async heartbeat(): Promise<FileHeartbeat> {
    const replies = this.reply ? [this.reply] : [];
    try {
      const config = FileRoots.parse(JSON.parse(await readFile(join(this.dir, "file-sources.json"), "utf8")));
      const signature = digest(JSON.stringify(config));
      if (signature !== this.previous) {
        this.previous = signature;
        this.index.clear();
        this.next = 0;
        replies.length = 0;
      }
      if (!this.scanning && Date.now() >= this.next) {
        this.next = Date.now() + 30000;
        this.scanning = this.index
          .scan(config)
          .catch(() => this.index.clear())
          .finally(() => {
            this.scanning = undefined;
          });
      }
    } catch {
      this.previous = "";
      this.index.clear();
      replies.length = 0;
    }
    return { inventory: this.index.report, replies };
  }
  async accepted(query?: DeviceFileQuery) {
    this.reply = query ? await this.index.answer(query) : undefined;
  }
}
