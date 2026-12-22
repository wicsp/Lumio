import { TurnFiles } from "./file-citations.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  DEVICE_CONTENT_LIMIT,
  FileCitation,
  type DeviceFileQuery,
  type DeviceFileReply,
  type FileHeartbeat,
  type Inventory,
} from "@lumio/schema";
import type { HubStore } from "./store.ts";

type Source = { content: boolean; device: string; inventory: Inventory; seen: number };
type Request = { device: string; query: DeviceFileQuery; finish: (reply?: DeviceFileReply) => void };
const registries = new WeakMap<HubStore, DeviceFiles>();
export function deviceFiles(store: HubStore) {
  let registry = registries.get(store);
  if (!registry) {
    registry = new DeviceFiles(store);
    registries.set(store, registry);
  }
  return registry;
}

// Only inventory summaries survive restart. Never persist the search queue, queries or result bodies here.
export class DeviceFiles {
  readonly descriptions = new Map<string, string>();
  readonly citations = new TurnFiles();
  private sources = new Map<string, Source>();
  private pending = new Map<string, Request>();
  constructor(private store: Pick<HubStore, "db">) {
    store.db.exec("CREATE TABLE IF NOT EXISTS file_inventory(device TEXT PRIMARY KEY, report TEXT NOT NULL)");
    for (const row of store.db
      .query<{ device: string; report: string }, []>("SELECT device,report FROM file_inventory")
      .all())
      this.sources.set(row.device, {
        device: row.device,
        inventory: JSON.parse(row.report),
        content: false,
        seen: 0,
      });
  }
  sync(device: string, heartbeat: FileHeartbeat, content = false): DeviceFileQuery | undefined {
    const { inventory, replies } = heartbeat;
    const prior = this.sources.get(device);
    if (inventory) {
      if (
        !prior ||
        prior.inventory.scanned !== inventory.scanned ||
        prior.inventory.revision !== inventory.revision
      )
        this.store.db
          .query("INSERT OR REPLACE INTO file_inventory VALUES(?,?)")
          .run(device, JSON.stringify(inventory));
      this.sources.set(device, { device, inventory, content, seen: Date.now() });
    } else if (prior) {
      this.sources.delete(device);
      this.store.db.query("DELETE FROM file_inventory WHERE device=?").run(device);
    }
    for (const job of this.pending.values()) {
      if (job.device !== device) continue;
      const { query: q } = job;
      if (
        !inventory ||
        inventory.owner !== q.owner ||
        (q.operation.op === "content" && !content) ||
        inventory.revision !== q.revision ||
        Date.parse(q.expires) <= Date.now()
      ) {
        job.finish();
        continue;
      }
      const reply = replies.find((r) => r.id === q.id);
      if (!reply) return q;
      const op = q.operation;
      if (
        (reply.content !== undefined && op.op !== "content") ||
        reply.hits.some(
          (h) =>
            !inventory.roots.includes(h.source) ||
            (op.op !== "search" ? h.key !== op.key || h.revision !== op.revision : h.text !== undefined),
        )
      )
        job.finish();
      else job.finish(reply);
    }
  }
  inventory(owner: string) {
    return [...this.sources.values()]
      .filter((s) => s.inventory.owner === owner)
      .map(({ device, inventory, seen }) => ({
        device,
        ...inventory,
        online: Date.now() - seen < 15000,
      }));
  }
  private request(s: Source, operation: DeviceFileQuery["operation"], signal?: AbortSignal) {
    const { device, inventory } = s;
    const id = randomUUID();
    if (this.pending.size >= 64 || signal?.aborted || Date.now() - s.seen >= 15000) return;
    const duration = operation.op === "content" ? 15000 : 4000;
    if ((operation.op === "content" || (operation.op === "read" && operation.offset)) && !s.content) return;
    return new Promise<DeviceFileReply | undefined>((resolve) => {
      const abort = () => finish();
      const timer = setTimeout(abort, duration);
      const finish = (reply?: DeviceFileReply) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.pending.delete(id);
        resolve(reply);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        device,
        finish,
        query: {
          owner: inventory.owner,
          id,
          revision: inventory.revision,
          operation,
          expires: new Date(Date.now() + duration).toISOString(),
        },
      });
    });
  }
  // Resolve the exact sibling before deduplication, then revalidate its bytes.
  async sibling(owner:string,device:string,source:string,name:string,revision:string,signal?:AbortSignal){
    const target=this.sources.get(device);
    if (!target?.content || target.inventory.owner!==owner) return;
    const found=await this.request(target,{op:"search",query:name.split("/").at(-1)!},signal);
    const hit=found?.hits.find(h=>h.name===name && h.source===source && h.revision===revision && h.verification==="content");
    if (found?.state!=="ok" || !hit) return;
    const fresh=await this.content(owner,["file",device,hit.key,revision].join(":"),signal);
    if (fresh?.hit.name===name && fresh.hit.source===source) return fresh.bytes;
  }
  async content(owner: string, ref: string, signal?: AbortSignal) {
    if (!FileCitation.safeParse(ref).success || !ref.startsWith("file:")) return;
    const [, device, key, revision] = ref.split(":") as [string, string, string, string];
    const source = this.sources.get(device);
    if (!source?.content || source.inventory.owner !== owner) return;
    const result = await this.request(source, { op: "content", key, revision }, signal);
    const hit = result?.hits[0];
    if (
      result?.state !== "ok" ||
      !result.content ||
      result.hits.length !== 1 ||
      !hit ||
      hit.verification !== "content" ||
      hit.bytes > DEVICE_CONTENT_LIMIT ||
      this.sources.get(device)?.inventory.owner !== owner
    )
      return;
    const bytes = Buffer.from(result.content, "base64");
    if (bytes.length !== hit.bytes || createHash("sha256").update(bytes).digest("hex") !== revision) return;
    return { bytes, hit };
  }
  async run(
    owner: string,
    operation: DeviceFileQuery["operation"],
    device?: string,
    signal?: AbortSignal,
    turn?: string,
    limit = 12,
  ) {
    const sources = [...this.sources.values()].filter(
      (s) => s.inventory.owner === owner && (!device || s.device === device),
    );
    const results = await Promise.all(
      sources.map(async (s) => {
        const reply = await this.request(s, operation, signal);
        const coverage = {
          device: s.device,
          roots: s.inventory.roots,
          scanned: s.inventory.scanned,
          partial: s.inventory.unreadable > 0 || s.inventory.truncated,
          state: reply?.state ?? (Date.now() - s.seen >= 15000 ? "offline" : "incomplete"),
        };
        const hits =
          reply?.state === "ok"
            ? reply.hits.map((hit) => ({ ...hit, ref: ["file", s.device, hit.key, hit.revision].join(":") }))
            : [];
        return { coverage, hits };
      }),
    );
    const hits = results
      .flatMap((x) => x.hits.map((hit, i) => ({ hit, i })))
      .sort((a, b) => a.i - b.i)
      .map((x) => x.hit);
    const files: ((typeof hits)[number] & { copies?: string[] })[] = [];
    for (const hit of hits) {
      const prior =
        hit.verification === "content" &&
        files.find((f) => f.verification === "content" && f.revision === hit.revision);
      if (prior) (prior.copies ??= []).push(hit.ref);
      else files.push(hit);
    }
    const visible = files.slice(0, Math.min(12, limit));
    if (turn) {
      const refs = new Set(visible.flatMap((hit) => [hit.ref, ...(hit.copies ?? [])]));
      this.citations.record(
        owner,
        turn,
        hits.filter((hit) => refs.has(hit.ref)),
      );
    }
    return { coverage: results.map((r) => r.coverage), files: visible, ...(files.length > visible.length && { truncated: true }) };
  }
}
