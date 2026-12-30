import { expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { NativeRpc } from "../src/native/rpc.ts";
import {
  CodexAnswer,
  CodexUsage,
  interruptTurn,
  matchesTurn,
  openThread,
  startTurn,
  steerNative,
} from "../src/native/codex.ts";

function peer(mode: string) {
  const fixtures = resolve(import.meta.dir, "fixtures");
  return new NativeRpc([process.execPath, "codex-peer.ts", mode], fixtures, {}, false);
}

test("native RPC drains replies beyond parent exit, reports one disconnect, and bounds a held pipe", async () => {
  const rpc = peer("delayed");
  let exits = 0;
  rpc.onExit = () => exits++;
  try {
    expect((await rpc.request("read")).id).toBe(1);
    await Bun.sleep(50);
    expect(exits).toBe(1);
  } finally {
    await rpc.stop();
  }
  const held = peer("held");
  try {
    await expect(held.request("read", {}, 1800)).rejects.toThrow("native.disconnected");
  } finally {
    await held.stop();
  }
});

test("native RPC preserves an EOF record and split UTF-8 at the existing character limit", async () => {
  const rpc = peer("tail");
  try {
    expect((await rpc.request("read", {}, 3500)).body).toBe("中".repeat(1_500_000));
  } finally {
    await rpc.stop();
  }
  const overflow = peer("overflow");
  try {
    await expect(overflow.request("read", {}, 2500)).rejects.toThrow("native.disconnected");
  } finally {
    await overflow.stop();
  }
});

test("drain respects FIFO, skips expired writes and resumes after a capacity refusal", async () => {
  const rpc = peer("slow");
  try {
    const data = "x".repeat(128 * 1024);
    const barrier = Promise.all(Array.from({ length: 32 }, () => rpc.request("read", { data }, 5000)));
    const write = rpc.request("write", {}, 50);
    await expect(rpc.request("write", { data: "x".repeat(8 * 1024 * 1024) })).rejects.toThrow(
      "native.not_sent",
    );
    await expect(write).rejects.toThrow("native.not_sent");
    expect((await barrier).map((r) => r.id)).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    expect(await rpc.request("read")).toEqual({ id: 35, writes: 0 });
  } finally {
    await rpc.stop();
  }
});

test("after submission a timeout or disconnect remains uncertain and never replays the write", async () => {
  const late = peer("late");
  try {
    await expect(late.request("write", {}, 60)).rejects.toThrow("native.timeout");
    expect(await late.request("read")).toEqual({ id: 2, writes: 1 });
  } finally {
    await late.stop();
  }
  const rpc = peer("disconnect");
  const acted: number[] = [];
  rpc.onEvent = (_, p) => acted.push(p.writes);
  try {
    await expect(rpc.request("write")).rejects.toThrow("native.disconnected");
    await expect(rpc.request("read")).rejects.toThrow("native.not_sent");
    expect(acted).toEqual([1]);
  } finally {
    await rpc.stop();
  }
});

test("Codex resume cannot silently substitute a new thread", async () => {
  const client = {
    async request() {
      return { thread: { id: "thread" } };
    },
  };
  await expect(openThread(client, {}, "other")).rejects.toThrow("native.rpc_failed");
  expect((await openThread(client, {}, "thread")).thread.id).toBe("thread");
});

test("Codex accepts steering mid-tool and ignores stale terminal events after interrupt ACK", async () => {
  const rpc = peer("tool");
  const started = Promise.withResolvers<void>();
  const terminal = Promise.withResolvers<string>();
  const events: string[] = [];
  rpc.onEvent = (method, p) => {
    if (!matchesTurn(p, "thread", "turn")) return;
    events.push(method);
    if (method === "item/started") started.resolve();
    if (method === "turn/completed") terminal.resolve(p.turn.status);
  };
  try {
    const turn = await startTurn(rpc, "thread", "task", {});
    await started.promise;
    expect(await steerNative(rpc, "thread", "stale", "ignore")).toBe("rejected");
    expect(await steerNative(rpc, "thread", turn, "adjust")).toBe("delivered");
    await interruptTurn(rpc, "thread", turn, 5000);
    expect(await terminal.promise).toBe("interrupted");
    expect(events).toEqual(["item/started", "item/completed", "turn/completed"]);
    expect(matchesTurn({ threadId: "other", turnId: turn }, "thread", turn)).toBeFalse();
  } finally {
    await rpc.stop();
  }
});

test("Codex uses only the final answer and counts multiple inferences without accumulating an earlier turn", () => {
  const answer = new CodexAnswer();
  answer.accept("item/agentMessage/delta", { delta: "progress" });
  answer.accept("item/completed", { item: { type: "agentMessage", phase: "final_answer", text: "answer" } });
  answer.accept("item/completed", { item: { type: "agentMessage", phase: "commentary", text: "unrelated" } });
  expect(answer.text).toBe("answer");
  const usage = new CodexUsage(true);
  const cost = (totalTokens: number) => ({ total: { totalTokens }, last: { totalTokens: 5 } });
  expect(usage.update(cost(100))).toEqual({ totalTokens: 100 });
  usage.finish();
  expect(usage.update(cost(150))).toEqual({ totalTokens: 50 });
  expect(usage.update(cost(170))).toEqual({ totalTokens: 70 });
  expect(usage.update(cost(170))).toEqual({ totalTokens: 70 });
  const resumed = new CodexUsage(false);
  expect(resumed.update(cost(500))).toBeUndefined();
  resumed.finish();
  expect(resumed.update(cost(550))).toEqual({ totalTokens: 50 });
  expect(resumed.update(cost(1))).toBeUndefined();
});

test("after a restart, redelivery of a claimed command cannot reopen or change the original turn", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { NativeLocalStore } = await import("../src/native/store.ts");
  const { NativeManager } = await import("../src/native/manager.ts");
  const { NativeRuntimeCommand } = await import("@lumio/schema");
  const dir = await mkdtemp(resolve(tmpdir(), "runtime-replay-fixture-"));
  const input = NativeRuntimeCommand.parse({
    type: "turn",
    command: "synthetic-command",
    session: "ais_00000000000000000000000001",
    turn: "turn_00000000000000000000000001",
    profile_revision: 1,
    message: "Synthetic action",
    model: "fixture",
    context: "",
    context_revision: "1",
  });
  if (input.type !== "turn") throw new Error("invalid fixture");
  const original = new NativeLocalStore(dir);
  expect(original.command(input.command, input.session, input.type)).toBeTrue();
  original.close();
  const restored = new NativeLocalStore(dir);
  const manager = new NativeManager(restored, dir, () => {}, { runtimeName: "fixture" });
  try {
    // The original session may already be closed or gone. No new event or command.
    expect(restored.hasCommand(input.command)).toBeTrue();
    const lookup = spyOn(restored, "get");
    await manager.receive(input);
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
    expect(restored.events()).toEqual([]);
    expect(restored.command(input.command, input.session, input.type)).toBeFalse();
  } finally {
    await manager.stop();
    restored.close();
    await rm(dir, { recursive: true, force: true });
  }
});
