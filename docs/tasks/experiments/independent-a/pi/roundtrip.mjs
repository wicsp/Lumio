import { AssistantService } from "./service.mjs";
import { memoryStore } from "./memory.mjs";
import { ChatCompletionsModel } from "./assistant-model.mjs";
const key = process.env.LUMIO_ASSISTANT_API_KEY;
if (!key) process.exit(2);
let counter = 1,
  writes = 0,
  requests = 0;
const store = memoryStore(),
  owner = "act_00000000000000000000000001",
  conversation = "conv_00000000000000000000000001";
const now = new Date().toISOString(),
  ref = "runtime://lab/root-7/brief-82.typ";
store.putConversation({
  id: conversation,
  owner,
  title: "Synthetic main",
  revision: 1,
  created: now,
  updated: now,
});
const adapter = new ChatCompletionsModel(
  {
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com",
    credential: () => key,
  },
  (url, init) => {
    if (++requests > 12 || url !== "https://api.deepseek.com/chat/completions")
      throw Error("invalid");
    return fetch(url, init);
  },
);
const service = new AssistantService(
  store,
  adapter,
  [
    {
      spec: {
        name: "save_fixture",
        description: "把用户给出的代号存到本次内存样本并返回引用。",
        input_schema: {
          type: "object",
          properties: { code: { type: "string" } },
          required: ["code"],
          additionalProperties: false,
        },
      },
      effect: "write",
      async execute(args) {
        if (args.code !== "A7") throw Error("wrong");
        writes++;
        return { ref };
      },
    },
  ],
  {
    id: (p) => p + "_" + String(++counter).padStart(26, "0"),
    now: () => new Date(),
    toolActor: {
      id: "act_00000000000000000000000002",
      name: "synthetic-agent",
      role: "agent",
      created: now,
    },
    workbench: {
      isMain: (c) => c.id === conversation,
      async readResource() {
        return undefined;
      },
    },
  },
);
const rows = [
  "请调用 save_fixture 保存代号 A7，原样返回完整引用。",
  "8+7 只输出数字。",
  "刚才保存的代号是什么？不要重复保存，只输出代号。",
];
let prior;
for (const i of [0, 0, 1, 2]) {
  const t = performance.now();
  try {
    const r = await service.chat(
      {
        conversation,
        request_id: "synthetic-acceptance-" + i,
        message: rows[i],
      },
      owner,
    );
    const content = r.messages.at(-1)?.content ?? "";
    console.log(
      JSON.stringify({
        i,
        ms: Math.round(performance.now() - t),
        status: r.turn.status,
        match: content.includes([ref, "15", "A7"][i]),
        same: r.turn.id === prior,
        calls: store.calls(r.turn.id).map((c) => c.status),
        requests,
        writes,
      }),
    );
    prior = r.turn.id;
  } catch (e) {
    console.log(JSON.stringify({ i, failure: e.name, writes, requests }));
    break;
  }
}
