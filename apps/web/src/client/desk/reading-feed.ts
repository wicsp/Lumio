import type { ReadingFeed, ReadingReceipt, ReadingUpdate } from "@lumio/schema";

export const active = (r: ReadingReceipt) => ["queued", "assigned", "running", "cancelling"].includes(r.status);
export type Row = ReadingReceipt & Partial<ReadingUpdate>;
type Reader = {
  readings(): Promise<ReadingReceipt[]>;
  readingFeed?(revision?: string, signal?: AbortSignal): Promise<ReadingFeed>;
};
const feeds = new WeakMap<Reader, ReturnType<typeof createFeed>>();

export function readingFeed(client: Reader) {
  let feed = feeds.get(client);
  if (!feed) {
    feed = createFeed(client);
    feeds.set(client, feed);
  }
  return feed;
}

// A single outstanding request per signed-in client. A reconnect always requests a full snapshot.
function createFeed(client: Reader) {
  let items: Row[] = [];
  const listeners = new Set<() => void>();
  let current: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let legacy = !client.readingFeed;

  async function poll(revision?: string) {
    if (!listeners.size) return;
    clearTimeout(timer);
    current?.abort();
    const request = (current = new AbortController());
    let delay = 5000;
    let cursor: string | undefined;
    try {
      let result: Row[] | undefined;
      if (!legacy && client.readingFeed) {
        const feed = await client.readingFeed(revision, request.signal);
        cursor = feed.revision;
        result = feed.items;
        delay = 300;
      } else {
        result = await client.readings();
        delay = result.some(active) ? 4000 : 45000;
      }
      if (request.signal.aborted) return;
      if (result) {
        items = result;
        for (const listener of listeners) listener();
      }
    } catch (error) {
      if (!request.signal.aborted && !legacy && (error as { status?: number })?.status === 404) {
        legacy = true;
        delay = 0;
      }
    }
    if (!request.signal.aborted) timer = setTimeout(() => void poll(cursor), delay);
  }
  const refresh = () => poll();
  return {
    snapshot: () => items,
    refresh,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          current?.abort();
          clearTimeout(timer);
          items = [];
        }
      };
    },
  };
}
