import { TurnFiles } from "./file-citations.ts";
import { randomUUID } from "node:crypto";
import { type DeviceFileQuery, type DeviceFileReply, type FileHeartbeat, type Inventory } from "@lumio/schema";
import type { HubStore } from "./store.ts";

type Source = { device: string; inventory: Inventory; seen: number };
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
  readonly citations = new TurnFiles();
  private sources = new Map<string, Source>();
  private pending = new Map<string, Request>();
  constructor(private store: Pick<HubStore, "db">) {
    store.db.exec("CREATE TABLE IF NOT EXISTS file_inventory(device TEXT PRIMARY KEY, report TEXT NOT NULL)");
    for (const row of store.db
      .query<{ device: string; report: string }, []>("SELECT device,report FROM file_inventory")
      .all())
      this.sources.set(row.device, { device: row.device, inventory: JSON.parse(row.report), seen: 0 });
  }
  sync(device: string, heartbeat: FileHeartbeat): DeviceFileQuery | undefined {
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
      this.sources.set(device, { device, inventory, seen: Date.now() });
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
        reply.hits.some(
          (h) =>
            !inventory.roots.includes(h.source) ||
            (op.op === "read" ? h.key !== op.key || h.revision !== op.revision : h.text !== undefined),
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
    return new Promise<DeviceFileReply | undefined>((resolve) => {
      const abort = () => finish();
      const timer = setTimeout(abort, 2400);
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
          expires: new Date(Date.now() + 2400).toISOString(),
        },
      });
    });
  }
  async run(owner: string, operation: DeviceFileQuery["operation"], device?: string, signal?: AbortSignal, turn?: string) {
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
    const visible = files.slice(0, 12);
    if (turn) {
      const refs = new Set(visible.flatMap(hit => [hit.ref, ...(hit.copies ?? [])]));
      this.citations.record(owner, turn, hits.filter(hit => refs.has(hit.ref)));
    }
    return { coverage: results.map((r) => r.coverage), files: visible };
  }
}
