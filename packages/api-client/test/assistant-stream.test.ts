import { expect, test } from "bun:test";
import { createClient } from "../src/index.ts";

const turn = "turn_00000000000000000000000001";
test("assistant stream handles UTF-8 chunks and refuses truncation without a terminal result", async () => {
  const encoder = new TextEncoder();
  const lines = [{ type: "token", turn, delta: "中文" }, { type: "result", turn, messages: [] }].map((value) => `${JSON.stringify(value)}\n`).join("");
  const bytes = encoder.encode(lines);
  const client = createClient({ url: "http://synthetic", token: "synthetic", fetch: (async (_url, init) => {
    expect(new Headers(init?.headers).get("Accept")).toBe("application/x-ndjson");
    return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.slice(i, i + 2)); controller.close(); } }));
  }) as typeof fetch });
  const events = [];
  for await (const event of client.assistantEvents({ request_id: "synthetic-stream-001", message: "合成问题" })) events.push(event);
  expect(events[0]).toMatchObject({ type: "token", delta: "中文" }); expect(events.at(-1)?.type).toBe("result");
  const truncated = createClient({ url: "http://synthetic", fetch: (async () => new Response(`${JSON.stringify({ type: "token", turn, delta: "partial" })}\n`)) as unknown as typeof fetch });
  await expect((async () => { for await (const _event of truncated.assistantEvents({ request_id: "synthetic-stream-002", message: "合成问题" })) {} })()).rejects.toMatchObject({ code: "INTERNAL" });
});

test("recovery requests only read the latest page and stop by the original request ID", async () => {
  const original = { conversation: "conv_00000000000000000000000001", request_id: "synthetic-chat-001" };
  const latest = { ...original, id: turn, created: "2026-12-15T00:00:00Z", status: "running" as const };
  const calls: string[] = [];
  const client = createClient({ url: "http://synthetic", fetch: (async (url, init) => {
    const target = new URL(String(url));
    calls.push(target.pathname + target.search);
    if (init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual(original);
      return Response.json(latest);
    }
    return Response.json({ messages: [], latest_turn: latest });
  }) as typeof fetch });
  expect((await client.conversationMessages(original.conversation, { include_latest_turn: true })).latest_turn).toEqual(latest);
  expect(await client.stopAssistantChat(original)).toEqual(latest);
  expect(calls).toEqual([`/v2/assistant/conversations/${original.conversation}/messages?include_latest_turn=1`, "/v2/assistant/chat/stop"]);
});

test("stream diagnostics distinguish transport, EOF and protocol without retaining payloads", async () => {
  const end = JSON.stringify({ type: "result", turn, messages: [] }) + "\n";
  for (const [kind, body] of [
    ["network", null], ["network", 502], ["truncated", ""], ["truncated", end.trim()],
    ["protocol", "{secret\n"], ["protocol", '{"type":"unknown"}\n'], ["protocol", end + end],
  ] as const) {
    let requests = 0;
    const client = createClient({ url: "http://synthetic", fetch: (async () => {
      requests++;
      if (body === null) throw Error("secret");
      return body === 502 ? new Response("secret", {status: 502}) : new Response(body);
    }) as unknown as typeof fetch });
    const read = async () => {
      for await (const _ of client.assistantEvents({request_id:"synthetic-failure-1", message:"secret"})) {}
    };
    await expect(read()).rejects.toMatchObject({streamFailure:kind, message:"未能确认助手回复"});
    expect(requests).toBe(1);
  }
});
