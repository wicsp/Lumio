import { expect, test } from "bun:test";
import type { ReadingFeed, ReadingReceipt } from "@lumio/schema";
import { readingFeed } from "../src/client/desk/reading-feed.ts";

test("a manual refresh and detaching cancel the shared event wait without losing unread state", async () => {
  const pending: { signal: AbortSignal; finish: (feed: ReadingFeed) => void }[] = [];
  const feed = readingFeed({
    async readings() {
      throw Error("legacy");
    },
    readingFeed: (_, signal) => new Promise((finish) => pending.push({ signal: signal!, finish })),
  });
  const off = feed.subscribe(() => {});
  const refresh = feed.refresh();
  expect(pending[0]!.signal.aborted).toBe(true);
  pending[1]!.finish({
    revision: "1".repeat(64),
    items: [{ event: "synthetic" }] as NonNullable<ReadingFeed["items"]>,
  });
  await refresh;
  expect(feed.snapshot()[0]?.event).toBe("synthetic");
  const next = feed.refresh();
  pending[2]!.finish({ revision: "1".repeat(64) });
  await next;
  expect(feed.snapshot()[0]?.event).toBe("synthetic");
  void feed.refresh();
  off();
  expect(pending[3]!.signal.aborted).toBe(true);
  expect(feed.snapshot()).toEqual([]);
});

test("desk and composer share updates and ignore older replies and detached clients", async () => {
  const pending: Array<(items: ReadingReceipt[]) => void> = [];
  const client = { readings: () => new Promise<ReadingReceipt[]>((resolve) => pending.push(resolve)) };
  const desk = readingFeed(client),
    composer = readingFeed(client);
  let changes = 0;
  const offDesk = desk.subscribe(() => changes++);
  const offComposer = composer.subscribe(() => changes++);
  expect(pending).toHaveLength(1);
  const refreshed = composer.refresh();
  const cancelled = [{ status: "cancelled" }] as ReadingReceipt[];
  pending[1]!(cancelled);
  await refreshed;
  expect(changes).toBe(2);
  expect(desk.snapshot()).toEqual(cancelled);
  expect(readingFeed({ ...client }).snapshot()).toEqual([]);
  pending[0]!([]);
  await Promise.resolve();
  expect(composer.snapshot()).toEqual(cancelled);
  offComposer();
  const late = desk.refresh();
  offDesk();
  pending[2]!(cancelled);
  await late;
  expect(changes).toBe(2);
  expect(desk.snapshot()).toEqual([]);
});
