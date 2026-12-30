import { run, tool } from "./core.mjs";
let calls = 0,
  tools = 0,
  stream = "";
globalThis.fetch = async (url, init) => {
  const data = await new Request(url, init).json();
  if (++calls > 2 || !data.stream || data.model !== "deepseek-flash")
    throw Error("payload");
  if (calls === 2 && data.messages.at(-1).content !== "sample")
    throw Error("tool result");
  const delta =
    calls === 1
      ? {
          tool_calls: [
            {
              index: 0,
              type: "function",
              id: "call_X",
              function: { name: tool.name, arguments: '{"id":"A"}' },
            },
          ],
        }
      : { content: "ok" };
  const rows = [{ role: "assistant" }, delta, {}].map(
    (d, i) =>
      "data: " +
      JSON.stringify({
        id: "fixture",
        object: "chat.completion.chunk",
        model: data.model,
        choices: [
          {
            index: 0,
            delta: d,
            finish_reason:
              i === 2 ? (calls === 1 ? "tool_calls" : "stop") : null,
          },
        ],
      }) +
      "\n\n",
  );
  return new Response(rows.join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
};
const answer = await run({
  sys: "S",
  q: "Q",
  key: "fixture",
  tools: [tool],
  token: (t) => (stream += t),
  execute: async (n, a) => {
    if (n === tool.name && a.id === "A") tools++;
    return "sample";
  },
});
if (answer !== stream || answer !== "ok" || calls !== 2 || tools !== 1)
  throw Error("loop");
console.log(JSON.stringify({ answer, calls, tools }));
