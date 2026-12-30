import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
const models = createModels();
models.setProvider(deepseekProvider());
export const model = models.getModel("deepseek", "deepseek-flash");
export const tool = {
  name: "read_fixture",
  description: "按编号读取合成文件，返回文件引用。",
  input_schema: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
};
export async function run({
  sys,
  q,
  tools,
  execute,
  key,
  token,
  thinking = false,
  patch,
}) {
  const agent = new Agent({
    initialState: {
      systemPrompt: sys,
      model,
      thinkingLevel: "off",
      tools: tools.map((t) => ({
        name: t.name,
        label: t.name,
        description: t.description,
        parameters: t.input_schema,
        execute: async (id, args) => ({
          content: [{ type: "text", text: await execute(t.name, args) }],
          details: {},
        }),
      })),
    },
    streamFn: models.streamSimple.bind(models),
    getApiKey: () => key,
    toolExecution: "sequential",
    identity: { attribution: null },
    onPayload: (p) => {
      p.thinking = { type: thinking ? "enabled" : "disabled" };
      patch?.(p);
      return p;
    },
  });
  agent.subscribe((e) => {
    if (
      e.type === "message_update" &&
      e.assistantMessageEvent.type === "text_delta"
    )
      token(e.assistantMessageEvent.delta);
  });
  const timer = setTimeout(() => agent.abort(), 60000);
  try {
    await agent.prompt(q);
  } finally {
    clearTimeout(timer);
  }
  const last = agent.state.messages.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop")
    throw Error("pi-" + last?.stopReason);
  return last.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");
}
