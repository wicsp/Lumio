import type { NativeRpc, Wire } from "./rpc.ts";
import { NativeError } from "./isolation.ts";

// Shared protocol only. Each caller owns its own process, credentials and policy.
type Client = Pick<NativeRpc, "request">;

export async function openThread(client: Client, options: Wire, resume?: string) {
  const reply = await client.request(resume ? "thread/resume" : "thread/start", {
    ...options,
    ...(resume ? { threadId: resume, excludeTurns: true } : {}),
  });
  const id = reply.thread?.id;
  if (typeof id !== "string" || !id || (resume && id !== resume)) throw new NativeError("native.rpc_failed");
  return reply;
}

export async function startTurn(client: Client, threadId: string | undefined, text: string, options: Wire) {
  if (!threadId) throw new NativeError("native.not_sent");
  const reply = await client.request("turn/start", { ...options, threadId, input: [{ type: "text", text }] });
  if (typeof reply.turn?.id !== "string" || !reply.turn.id) throw new NativeError("native.rpc_failed");
  return reply.turn.id as string;
}

// An ACK only confirms receipt. Require turn/completed for the bound turn before
// treating an interrupt as successful. Never target a different turn on timeout.
export function interruptTurn(client: Client, threadId: string | undefined, turnId: string, timeout: number) {
  if (!threadId || !turnId) throw new NativeError("native.not_sent");
  return client.request("turn/interrupt", { threadId, turnId }, timeout);
}

export async function steerNative(client: Client, threadId: string, turn: string, text: string) {
  try {
    const response = await client.request(
      "turn/steer",
      { threadId, expectedTurnId: turn, input: [{ type: "text", text }] },
      5000,
    );
    return response.turnId === turn ? "delivered" : "unknown";
  } catch (e) {
    return e instanceof NativeError && ["native.rpc_failed", "native.not_sent"].includes(e.reason)
      ? "rejected"
      : "unknown";
  }
}

export function matchesTurn(p: Wire, thread?: string, turn?: string) {
  if (thread && p.threadId != null && p.threadId !== thread) return false;
  return !turn || ((p.turnId == null || p.turnId === turn) && (p.turn?.id == null || p.turn.id === turn));
}

export class CodexAnswer {
  private final?: string;
  private streamed = "";
  private readonly limit = 2_000_000;
  get text() {
    return this.final ?? this.streamed;
  }
  accept(method: string, p: Wire) {
    if (method === "item/agentMessage/delta" && typeof p.delta === "string") {
      this.streamed += p.delta.slice(0, this.limit - this.streamed.length);
    }
    if (
      method === "item/completed" &&
      p.item?.type === "agentMessage" &&
      (p.item.phase === "final_answer" || p.item.phase == null) &&
      typeof p.item.text === "string" &&
      p.item.text.trim()
    ) {
      this.final = p.item.text.slice(0, this.limit);
    }
  }
}

// Subtract consecutive thread totals, not the last inference in a multi-step
// turn. After a resume the baseline is unknown until a complete turn is seen.
export class CodexUsage {
  private base?: Record<string, number>;
  private latest?: Record<string, number>;
  constructor(fresh: boolean) {
    if (fresh) this.base = {};
  }
  update(raw: Wire | undefined) {
    const total = raw?.total;
    if (!total || !Number.isSafeInteger(total.totalTokens) || total.totalTokens < 0) {
      this.latest = undefined;
      return;
    }
    const counters = [
      "totalTokens",
      "inputTokens",
      "outputTokens",
      "cachedInputTokens",
      "cacheWriteInputTokens",
      "reasoningOutputTokens",
    ];
    const next: Record<string, number> = {};
    for (const key of counters) {
      const value = total[key];
      if (Number.isSafeInteger(value) && value >= 0) next[key] = value;
    }
    this.latest = next;
    const base = this.base;
    if (!base) return;
    const delta: Record<string, number> = {};
    for (const [key, value] of Object.entries(next)) {
      const prior = base[key] ?? 0;
      if (value < prior) return;
      delta[key] = value - prior;
    }
    return delta;
  }
  finish() {
    this.base = this.latest;
    this.latest = undefined;
  }
}
