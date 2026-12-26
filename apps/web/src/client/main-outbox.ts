import { MainInput, type MainInputReceipt } from "@lumio/schema";
import type { Client } from "./api.ts";

export type DraftInput = Omit<MainInput, "conversation" | "attachments"> & { conversation?: string; files: File[] };
export type PendingInput = MainInputReceipt & { input: MainInput };

function database(scope: string) {
  return "lumio.main-input.v1:" + scope;
}

export function clearInputs(scope: string) {
  if (typeof indexedDB !== "undefined") indexedDB.deleteDatabase(database(scope));
}

/** A record per request, never a read-modify-write copy of another tab's array. */
export class Outbox {
  constructor(private readonly scope: string) {}

  private access<T>(fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(database(this.scope), 1);
      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore("pending", { keyPath: "request_id" });
        store.createIndex("order", "order", { unique: true });
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction("pending", "readwrite");
          const req = fn(tx.objectStore("pending"));
          tx.oncomplete = () => resolve(req.result);
          tx.onabort = () => reject(tx.error);
        } catch (e) {
          reject(e);
        } finally {
          db.close();
        }
      };
    });
  }

  async save(draft: DraftInput) {
    await this.access((store) => {
      const cursor = store.index("order").openKeyCursor(null, "prev");
      cursor.onsuccess = () => store.add({ ...draft, order: Number(cursor.result?.key ?? 0) + 1 });
      return cursor;
    });
  }
  async list(): Promise<DraftInput[]> {
    return this.access((store) => store.index("order").getAll());
  }
  /** Commit before POST so a reload or second tab checks the receipt first. */
  async claim(id: string) {
    let claimed = false;
    await this.access(store => {
      const row = store.get(id);
      row.onsuccess = () => {
        if (!row.result || row.result.attempted) return;
        store.put({ ...row.result, attempted: true });
        claimed = true;
      };
      return row;
    });
    return claimed;
  }
  async remove(id: string) {
    await this.access((store) => store.delete(id));
  }
}

export async function pendingInputs(client: Pick<Client, "mainInputs">, conversation: string) {
  const items: PendingInput[] = [];
  let after = 0;
  for (;;) {
    const page = await client.mainInputs({ action: "list", conversation, pending: true, text: true, after });
    for (const item of page.items) {
      if (!item.input || item.seq <= after) throw new Error("Invalid input page");
      items.push({ ...item, input: item.input });
      after = item.seq;
    }
    if (!page.more || !page.items.length) return items;
  }
}

async function encodeFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]!);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export class MissingReceipt extends Error {
  constructor(readonly request: string) { super("No input receipt"); }
}

/** Submit text in capture order before uploading any file. No model calls here. */
export async function deliverInputs(
  client: Pick<Client, "mainInputs" | "submitMaterial">,
  box: Pick<Outbox, "list" | "remove" | "claim">,
  conversation: string,
  signal: AbortSignal,
  accepted: () => Promise<void>,
  encode = encodeFile,
  manualRequest?: string,
) {
  const waiting: { draft: DraftInput; receipt: MainInputReceipt }[] = [];
  for (const draft of await box.list()) {
    signal.throwIfAborted();
    const { files, request_id, message, focus, sent } = draft;
    const input = MainInput.parse({
      request_id,
      conversation: draft.conversation ?? conversation,
      message,
      focus,
      sent,
      ...(draft.route&&{route:draft.route}),
      ...(draft.reply_to && {reply_to:draft.reply_to}),
      attachments: files.length,
    });
    let receipt: MainInputReceipt | undefined;
    if (!await box.claim(request_id)) {
      const page = await client.mainInputs({ action: "list", conversation: input.conversation, request_id });
      receipt = page.items.find(row => row.request_id === request_id);
      if (!receipt && manualRequest !== request_id) throw new MissingReceipt(request_id);
    }
    if (!receipt) {
      signal.throwIfAborted();
      receipt = (await client.mainInputs({ action: "accept", ...input }, true)).items[0];
    }
    if (!receipt || receipt.request_id !== request_id) throw new Error("Invalid input receipt");
    if (receipt.status === "waiting" && receipt.uploaded.length < files.length) waiting.push({ draft, receipt });
    else await box.remove(request_id);
  }
  if (waiting.length) await accepted();
  let failure: unknown;
  for (const { draft, receipt } of waiting) {
    const { request_id, files } = draft;
    try {
      for (const [index, file] of files.entries()) {
        if (receipt.uploaded.includes(index)) continue;
        const data = await encode(file);
        signal.throwIfAborted();
        await client.submitMaterial({ request_id, index, name: file.name, data });
      }
      await box.remove(request_id);
    } catch (e) {
      failure = e;
    }
  }
  if (failure) throw failure;
}
