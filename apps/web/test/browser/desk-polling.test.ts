import { expect, test } from "bun:test";
import { pollingRead, refreshTargets } from "../../src/client/desk/resources.ts";

test("slow reads deliver before one coalesced refresh, even if several ticks elapsed", async () => {
  const values: number[] = [];
  const requests: Array<(value: number) => void> = [];
  const poll = pollingRead(() => new Promise<number>(resolve => requests.push(resolve)), v => values.push(v), () => {});
  const first = poll.refresh();
  await poll.refresh();
  await poll.refresh();
  expect(requests).toHaveLength(1);
  requests[0]!(1);
  await first;
  expect(values).toEqual([1]);
  expect(requests).toHaveLength(2);
  requests[1]!(2);
  await Promise.resolve();
  expect(values).toEqual([1, 2]);
  expect(requests).toHaveLength(2);
});

test("scope changes and local saves drop late results and queued reads", async () => {
  for (const action of ["close", "invalidate"] as const) {
    const values: unknown[] = [];
    let count = 0;
    const poll = pollingRead(async () => ++count, v => values.push(v), e => values.push(e));
    const first = poll.refresh();
    void poll.refresh();
    poll[action]();
    await first;
    expect(count).toBe(1);
    expect(values).toEqual([]);
    await poll.refresh();
    expect(values).toEqual(action === "close" ? [] : [2]);
  }
});

test("a failed read still services the queued revision", async () => {
  let count = 0;
  const values: unknown[] = [];
  const poll = pollingRead(async () => {
    if (++count === 1) throw new Error("offline");
    return count;
  }, v => values.push(v), e => values.push(String(e)));
  const first = poll.refresh();
  void poll.refresh();
  await first;
  expect(values).toEqual(["Error: offline", 2]);
});

test("only desk sync invalidates notes, independent from inbox and job refresh", () => {
  expect(refreshTargets(["tasks","notices"])).toEqual({notes:false,work:true});
  expect(refreshTargets(["notices"])).toEqual({notes:false,work:false});
  expect(refreshTargets()).toEqual({notes:true,work:true});
});
