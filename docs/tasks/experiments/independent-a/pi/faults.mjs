// No external connections. Exercise the real two parsers with identical artificial frames.
import { run } from "./core.mjs";
import { ChatCompletionsModel } from "./assistant-model.mjs";
import { webSearchTool } from "./assistant-web-search.mjs";
const key = "fixture",
  tools = [webSearchTool(() => undefined).spec],
  q = "Q",
  sys = "S";
for (const mode of [
  "normal",
  "missing-done",
  "truncated",
  "server-failed",
  "annotation",
  "dsml",
]) {
  const frames = [{ role: "assistant" }, { content: "OK" }];
  if (mode === "server-failed")
    frames.push({
      server_tool_calls: [
        { calls: [{ type: "deepseek_web_search", status: "failed" }] },
      ],
    });
  if (mode === "annotation")
    frames.push({
      annotations: [
        {
          type: "url_citation",
          url_citation: { url: "https://example.org/fixture", title: "S" },
        },
      ],
    });
  if (mode === "dsml")
    frames.push({ content: "<｜｜DS" }, { content: "ML｜｜invalid" });
  const data =
    frames
      .map(
        (delta, i) =>
          "data: " +
          JSON.stringify({
            id: "test",
            object: "chat.completion.chunk",
            model: "deepseek-flash",
            choices: [
              {
                index: 0,
                delta,
                finish_reason:
                  i === frames.length - 1 && mode !== "truncated"
                    ? "stop"
                    : null,
              },
            ],
          }) +
          "\n\n",
      )
      .join("") +
    (["missing-done", "truncated"].includes(mode) ? "" : "data: [DONE]\n\n");
  globalThis.fetch = async () =>
    new Response(data, { headers: { "Content-Type": "text/event-stream" } });
  for (const path of ["lumio", "pi"]) {
    let stream = "",
      out;
    const token = (t) => (stream += t);
    try {
      if (path === "lumio") {
        const model = new ChatCompletionsModel({
          model: "deepseek-flash",
          baseUrl: "https://api.deepseek.com",
          credential: () => key,
        });
        out = (
          await model.complete(
            {
              tools,
              thinking: "on",
              messages: [
                { role: "system", content: sys },
                { role: "user", content: q },
              ],
            },
            { token },
          )
        ).content;
      } else
        out = await run({
          sys,
          q,
          tools,
          key,
          token,
          thinking: true,
          patch: (p) => p.tools.push({ type: "deepseek_web_search" }),
          execute: () => {
            throw Error();
          },
        });
    } catch {}
    console.log(
      JSON.stringify({
        mode,
        path,
        accepted: out !== undefined,
        cited: !!out?.includes("example.org"),
        leaked: stream.includes("DSML"),
      }),
    );
  }
}
