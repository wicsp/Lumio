import {ResearchChannel,lumioTool,type ResearchLink} from "./research-channel.ts";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ReadingWork, type NativeRuntimeCommand } from "@lumio/schema";
import type { ConnectionAuth } from "./native/connection-auth.ts";
import { codexExecutable, isolatedEnvironment, sandboxCommand, NativeError } from "./native/isolation.ts";
import { CodexAnswer, matchesTurn, openThread, startTurn } from "./native/codex.ts";
import { NativeRpc } from "./native/rpc.ts";

export function readingAPI(env: NodeJS.ProcessEnv) {
  const base = env.LUMIO_READING_API_BASE,
    model = env.LUMIO_READING_API_MODEL;
  if (!base || !model) return;
  const url = URL.parse(base);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    return;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([base, model, env.LUMIO_READING_API_REVISION ?? "1"]))
    .digest("hex");
  return { url: base.replace(/\/$/, "") + "/chat/completions", model, fingerprint };
}

const fail = () => new NativeError("reading.unavailable");

/** The Runtime never takes a provider endpoint, shell command or credentials from a Job. */
export async function runReader(
  work: ReadingWork,
  env: NodeJS.ProcessEnv,
  state: string,
  accounts: ConnectionAuth | undefined,
  signal: AbortSignal,
  link?:ResearchLink,
) {
  const route = work.route;
  signal.throwIfAborted();
  if (route.method === "runtime-api") {
    const config = readingAPI(env);
    if (!config || config.fingerprint !== route.fingerprint || config.model !== work.model) throw fail();
    const key = env.LUMIO_READING_API_KEY;
    const response = await fetch(config.url, {
      method: "POST",
      signal,
      redirect: "error",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
      body: JSON.stringify({
        model: config.model,
        messages: [
          { role: "system", content: work.system },
          { role: "user", content: work.input },
        ],
      }),
    });
    if (!response.ok) throw fail();
    const message = ((await response.json()) as { choices?: { message?: { content?: string; tool_calls?: unknown[] } }[] })
      .choices?.[0]?.message;
    if (!message?.content || message.tool_calls?.length) throw fail();
    return message.content;
  }

  return codexAnswer(work, route, env, state, accounts, signal, link);
}

type CodexRoute = Extract<ReadingWork["route"], { method: "codex" }>;
export function synthesize(c: Extract<NativeRuntimeCommand, { type: "synthesize" }>, env: NodeJS.ProcessEnv,
  state: string, accounts: ConnectionAuth, signal: AbortSignal) {
  const {owner, connection, binding} = c;
  return codexAnswer({model:c.model, system:c.system, input:c.input}, {method:"codex", owner, connection, binding},
    env, state, accounts, signal);
}

async function codexAnswer(work: ReadingWork | Pick<ReadingWork,"system"|"input"|"model">, route: CodexRoute,
  env: NodeJS.ProcessEnv, state: string, accounts: ConnectionAuth | undefined, signal: AbortSignal, link?:ResearchLink) {
  const interactive = "interactive" in work ? work.interactive : undefined;
  if (!accounts || process.platform !== "darwin") throw fail();
  const exe = await codexExecutable(env.LUMIO_NATIVE_CODEX);
  const root = await mkdtemp(join(state, "reading-"));
  let rpc: NativeRpc | undefined;
  let channel:ResearchChannel|undefined;
  try {
    const home = join(root, "codex"),
      cwd = join(root, "workspace");
    for (const folder of [home, cwd, join(root, "tmp")]) await mkdir(folder, { mode: 0o700 });
    await writeFile(join(home, "config.toml"), 'cli_auth_credentials_store = "ephemeral"\n', { mode: 0o600 });
    const isolated = isolatedEnvironment(root, home, exe, env);
    const cmd = sandboxCommand(root, exe);
    const probe = Bun.spawn([...cmd, "--version"], { cwd, env: isolated, stdout: "pipe", stderr: "ignore" });
    if (
      (await probe.exited) !== 0 ||
      !["codex-cli 0.166.0", "codex-cli 0.177.1"].includes((await new Response(probe.stdout).text()).trim())
    )
      throw fail();
    signal.throwIfAborted();
    const client = (rpc = new NativeRpc([...cmd, "app-server", "--listen", "stdio://"], cwd, isolated));
    const result = Promise.withResolvers<string>();
    void result.promise.catch(() => {});
    const answer = new CodexAnswer();
    let threadId: string | undefined, turnId: string | undefined;
    const abort = () => result.reject(fail());
    signal.addEventListener("abort", abort, { once: true });
    client.onExit = abort;
    if(interactive&&link)channel=new ResearchChannel(client,link,signal);
    client.onRequest = (method,id,p) => {
      if(channel&&interactive?.tools&&method==="item/tool/call")void channel.tool(id,p).catch(abort);
      else client.reject(id);
    };
    client.onEvent = (method, p) => {
      if (!threadId || !matchesTurn(p, threadId, turnId)) return;
      if (method === "turn/started" && typeof p.turn?.id === "string") turnId = p.turn.id;
      answer.accept(method, p);
      if (method === "item/started" && !["agentMessage", "reasoning", "userMessage"].includes(p.item?.type) && !(channel&&interactive?.tools&&p.item?.type==="dynamicToolCall")) abort();
      if (method === "turn/completed" && turnId && p.turn?.id === turnId) {
        if (p.turn.status === "completed" && answer.text) result.resolve(answer.text);
        else abort();
      }
    };
    await client.initialize();
    const auth = await accounts.access(route.connection, route.owner, route.binding, undefined, true);
    await client.request("account/login/start", { type: "chatgptAuthTokens", ...auth });
    const thread = await openThread(client, {
      cwd,
      model: work.model,
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
      developerInstructions: work.system,
      ...(channel&&interactive?.tools&&{dynamicTools:[lumioTool]}),
      config: {
        mcp_servers: {},
        web_search: "disabled",
        project_doc_max_bytes: 0,
        "features.shell_tool": false,
        "features.unified_exec": false,
        "features.apps": false,
        "features.plugins": false,
        "features.multi_agent": false,
        "features.goals": false,
        "features.hooks": false,
        "features.browser_use": false,
        "features.computer_use": false,
        "features.image_generation": false,
      },
    });
    if (
      thread.sandbox?.type !== "readOnly" ||
      thread.sandbox.networkAccess === true ||
      thread.model !== work.model ||
      thread.approvalPolicy !== "never"
    )
      throw fail();
    signal.throwIfAborted();
    threadId = thread.thread.id;
    const started = await startTurn(client, threadId, work.input, {
      model: work.model,
      approvalPolicy: "never",
      outputSchema: !("job" in work) ? {
        type: "object", additionalProperties: false, required: ["action", "content"],
        properties: { action: { type: "string", enum: ["say","silent","defer"] }, content: { type: "string" } },
      } : {
        type: "object",
        additionalProperties: false,
        required: ["answer", "basis", "citations"],
        properties: {
          answer: { type: "string" },
          basis: { type: "string" },
          citations: { type: "array", items: { type: "integer" } },
        },
      },
      cwd,
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    if (turnId && turnId !== started) throw fail();
    turnId = started;
    channel?.start(thread.thread.id, started);
    return await result.promise;
  } finally {
    channel?.stop();
    await rpc?.stop();
    await rm(root, { recursive: true, force: true });
  }
}
