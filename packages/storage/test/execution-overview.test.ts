import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ExecutionOverview, Job, type JobStatus } from "@lumio/schema";
import { SqliteExecutionStore } from "../src/execution.ts";

const id = (prefix: string, n: number) => prefix + "_" + String(n).padStart(26, "0");
const created = "2026-11-25T00:00:00Z";
const lease = "synthetic-test-lease";
test("overview counts all current jobs and pages standalone issues without transferring reports", () => {
  using db = new Database(":memory:", { strict: true });
  const store = new SqliteExecutionStore(db, { runtimes: () => [], syncRuntime() {} });
  const note = "🧪".repeat(300);
  const history = "synthetic long result ".repeat(1000);
  const add = (n: number, status: JobStatus, { task, routine, command }: { task?: string; routine?: string; command?: string } = {}) => {
    const job = id("job", n);
    store.save(Job.parse({
      spec: { id: job, protocol_version: 2, runtime: id("act", 1), lease, created, workdir: "~", timeout_seconds: 100,
        run: command ? { kind: "command", argv: [command] } : { kind: "agent", engine: "codex", prompt: history },
        ...(task || routine ? { source: { task, routine, round: 1 } } : {}) },
      status, ...(status === "failed" ? { result: { job, lease, status, finished: created, error: note, report: history } } : {}),
    }));
    return job;
  };
  const task = id("task", 1), review = id("task", 2);
  const first = add(1, "running", { task }), parallel = add(2, "running", { task });
  const pending = add(3, "done", { task: review });
  add(4, "failed", { task: review });
  const missing = add(5, "queued", { task: id("task", 3) });
  add(6, "done", { task: id("task", 3) });
  for (let i = 10; i < 55; i++) add(i, i < 35 ? "failed" : "done");
  const turns = { visible: [task, review], current: [first, parallel, pending], needs: [pending] };
  const overview = ExecutionOverview.parse(store.overview(turns));
  expect(overview.execution_count).toBe(29); // Three live, one current review, 25 standalone issues.
  expect(overview.activity_live_count).toBe(2);
  expect(overview.activity.map(row => row.id)).toEqual([missing, parallel, id("job", 54), id("job", 53), id("job", 52)]);
  expect(overview.standalone_attention.total).toBe(25);
  expect(overview.standalone_attention.items).toHaveLength(20);
  expect(overview.standalone_attention.items[0]?.preview).toBe("🧪".repeat(240));
  expect(JSON.stringify(overview)).not.toContain(history);
  const cursor = overview.standalone_attention.next_before!;
  add(56, "failed");
  const next = ExecutionOverview.parse(store.overview(turns, cursor)).standalone_attention;
  expect(next.items.map(row => row.id)).toEqual([14, 13, 12, 11, 10].map(n => id("job", n)));
  expect(next.total).toBe(26);
  expect(next.next_before).toBeUndefined();
  const activeBackground = add(57, "running", { command: "/demo/transcribe" });
  add(58, "done", { command: "/usr/bin/nvidia-smi" });
  const failedScript = add(59, "failed", { command: "/demo/script" });
  const failedRoutine = add(60, "failed", { command: "/demo/daily", routine: id("rtn", 1) });
  const filtered = ExecutionOverview.parse(store.overview({
    ...turns, background: [activeBackground, id("job", 56), id("job", 54), id("job", 10)],
  }));
  expect(filtered.activity.map(row => row.id)).toEqual([
    missing, parallel, id("job", 53), id("job", 52), id("job", 51),
  ]);
  expect(filtered.activity_live_count).toBe(2);
  expect(filtered.execution_count).toBe(30);
  expect(filtered.standalone_attention.total).toBe(25);
  expect(filtered.standalone_attention.items[0]?.id).toBe(failedRoutine);
  expect(filtered.standalone_attention.items.some(row => row.id === failedScript)).toBe(false);
  expect(filtered.standalone_attention.items.some(row => row.id === id("job", 56))).toBe(false);
  expect(store.overview(turns, id("job", 999))).toBeUndefined();
});
