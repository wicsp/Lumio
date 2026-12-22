import { createHash, randomBytes } from "node:crypto";
import { newId } from "@lumio/foundation";
import { IMAGE_UPLOAD_MAX_BYTES, type StoredArtifact } from "@lumio/schema";
import { RUN_LOG_MEDIA_TYPE, revisionHash, type SqliteArtifacts } from "@lumio/storage";
import { retainTypstPair } from "./typst-delivery.ts";
import { imageType } from "./image-hosting.ts";
import { denied, conflict } from "./revisions.ts";
import { deviceFiles } from "./device-files.ts";
import type { HubStore } from "./store.ts";
import type { Inbox } from "./inbox.ts";

const publishing = new WeakMap<SqliteArtifacts, Map<string, Promise<StoredArtifact>>>();

export async function retain(store: SqliteArtifacts, user: string, name: string, bytes: Buffer) {
  if (!bytes.length || bytes.length > IMAGE_UPLOAD_MAX_BYTES) return denied();
  const owner = { module: "library" as const, id: user, name: name.slice(0, 576) };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  // Stage synchronously before yielding. Concurrent saves reuse the same verified publish.
  const existing = store.list(owner).find((file) => file.sha256 === sha256);
  if (existing?.status === "ready") {
    await store.path(existing.id);
    return existing;
  }
  const now = new Date(),
    id = existing?.id ?? newId("art", now, randomBytes);
  if (!existing)
    store.stage({
      id,
      owner,
      key: id + ".bin",
      sha256,
      size: bytes.length,
      private: true,
      status: "staged",
      media_type:
        imageType(bytes) ??
        (bytes.subarray(0, 5).toString() === "%PDF-" ? "application/pdf" : "application/octet-stream"),
      created: now.toISOString(),
    });
  const pending = publishing.get(store) ?? new Map<string, Promise<StoredArtifact>>();
  publishing.set(store, pending);
  const active = pending.get(id);
  if (active) return active;
  const task = store.publish(
    id,
    (async function* () {
      yield bytes;
    })(),
  );
  pending.set(id, task);
  try {
    return await task;
  } finally {
    pending.delete(id);
  }
}

export async function adoptFile(
  hub: HubStore,
  m: { artifacts: SqliteArtifacts; inbox: Inbox },
  owner: string,
  conversation: string,
  ref: string,
  signal?: AbortSignal,
) {
  let name: string, bytes: Buffer;
  if (ref.startsWith("file:")) {
    const file = await deviceFiles(hub).content(owner, ref, signal);
    if (!file) return conflict();
    if (file.hit.name.endsWith(".lumio.json")) {
      return retainTypstPair(deviceFiles(hub),owner,ref,file,(name,bytes)=>retain(m.artifacts,owner,name,bytes),signal);
    }
    name = file.hit.source + " / " + file.hit.name;
    bytes = file.bytes;
  } else if (ref.startsWith("attachment:")) {
    const digest = ref.slice("attachment:".length);
    const row = hub.db
      .query<
        { name: string; bytes: Uint8Array; capture: string | null },
        [string, string, string]
      >("SELECT name,bytes,capture FROM desk_files WHERE owner=? AND conversation=? AND digest=? ORDER BY created DESC LIMIT 1")
      .get(owner, conversation, digest);
    if (!row || (row.capture && m.inbox.collectionCapture(row.capture, owner).triage === "discard"))
      return denied();
    bytes = Buffer.from(row.bytes);
    if (revisionHash(bytes.toString("base64")) !== digest) return conflict();
    name = row.name;
  } else {
    const item = m.artifacts.get(ref);
    if (item.status !== "ready" || item.media_type === RUN_LOG_MEDIA_TYPE || item.size > IMAGE_UPLOAD_MAX_BYTES)
      return denied();
    if (item.owner.module === "library" && item.owner.id === owner) return link(item, item.owner.name, ref);
    if (item.owner.module !== "execution" || !hub.executionStore.get(item.owner.id)) return denied();
    name = item.owner.id + " / " + item.id;
    bytes = Buffer.from(await Bun.file(await m.artifacts.path(ref)).arrayBuffer());
  }
  signal?.throwIfAborted();
  return link(await retain(m.artifacts, owner, name, bytes), name, ref);
}

function link(item: StoredArtifact, name: string, ref: string) {
  const label = name.replace(/[\x00-\x1f`<>\[\]\\*_]/g, " ").slice(0, 576);
  return (
    (item.media_type.startsWith("image/") ? "!" : "") + "[" + label + "](lumio:" + item.id + ")\n`" + ref + "`"
  );
}
