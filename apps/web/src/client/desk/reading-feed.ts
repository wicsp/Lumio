import type { ReadingReceipt } from "@lumio/schema";

export const active = (r: ReadingReceipt) => ["queued", "assigned", "running", "cancelling"].includes(r.status);

type Reader = { readings(): Promise<ReadingReceipt[]> };
const feeds = new WeakMap<Reader, ReturnType<typeof createFeed>>();

/** One list and one poll timer per authenticated client, shared by both desk views and the composer. */
export function readingFeed(client: Reader) {
  let feed = feeds.get(client);
  if (!feed) {
    feed = createFeed(client);
    feeds.set(client, feed);
  }
  return feed;
}

function createFeed(client: Reader) {
  let items: ReadingReceipt[] = [];
  const listeners = new Set<() => void>();
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function refresh() {
    if (!listeners.size || !client.readings) return;
    clearTimeout(timer);
    const request = ++generation;
    let delay = 15000;
    try {
      const result = await client.readings();
      if (request !== generation) return;
      items = result;
      delay = items.some(active) ? 4000 : 45000;
      for (const listener of listeners) listener();
    } catch { /* Keep the last snapshot on a transient disconnect. */ }
    if (request === generation) timer = setTimeout(refresh, delay);
  }

  return {
    snapshot: () => items,
    refresh,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) void refresh();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          generation++;
          clearTimeout(timer);
          items = [];
        }
      };
    },
  };
}
