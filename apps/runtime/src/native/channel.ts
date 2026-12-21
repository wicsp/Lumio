import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { idOf, NativeRuntimeCommand, NativeRuntimeMessage, type ClaudeBackgroundResult } from "@lumio/schema";
import type { RuntimeConfig } from "../config.ts";
import { NativeLocalStore } from "./store.ts";
import { ResearchControlResult } from "@lumio/schema";
import { runWorkspaceScript } from "@lumio/platform";
import { synthesize } from "../reader.ts";
import { NativeManager } from "./manager.ts";
import { ConnectionAuth } from "./connection-auth.ts";
import { queryClaudeQuota } from "./claude-quota.ts";
import { queryAntigravityQuota } from "./antigravity-quota.ts";
/** Two authenticated HTTP legs; durable events and commands retain independent semantics. */
export async function runNativeChannel(
  config: RuntimeConfig,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  updates?: { attach: (busy: () => boolean) => void; switching: () => boolean },
  accounts = new ConnectionAuth(config.stateDir, { codex: env.LUMIO_NATIVE_CODEX }),
) {
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const store = new NativeLocalStore(config.stateDir);
  const claudeQuotaConnection = idOf("aic").safeParse(env.LUMIO_CLAUDE_QUOTA_CONNECTION).data;
  const antigravityConnection = idOf("aic").safeParse(env.LUMIO_ANTIGRAVITY_QUOTA_CONNECTION).data;
  let channel: string | undefined;
  let flushing = false,
    pendingFlush = false;
  let controller: AbortController | undefined;
  let claudeFlight: { account?: string; result: Promise<ClaudeBackgroundResult> } | undefined;
  const post = async (value: unknown,endpoint="events") => {
    const r = await fetch(`${config.url}/v2/runtime/native/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        "X-Lumio-Native-Channel": channel ?? "",
      },
      body: JSON.stringify(value),
      redirect: "error",
      signal: AbortSignal.any([signal, controller!.signal, AbortSignal.timeout(10000)]),
    });
    if (!r.ok) throw new Error("Native channel unavailable");
    return r;
  };
  const flush = () => {
    pendingFlush = true;
    if (flushing || !channel || signal.aborted) return;
    flushing = true;
    void (async () => {
      try {
        do {
          pendingFlush = false;
          for (const m of store.events()) {
            if (!channel || signal.aborted) break;
            await post(m);
          }
        } while (pendingFlush && channel && !signal.aborted);
      } catch {
        controller?.abort();
      } finally {
        flushing = false;
      }
    })();
  };
  const manager = new NativeManager(store, config.stateDir, flush, {
    runtimeName: config.registration.name,
    codex: env.LUMIO_NATIVE_CODEX,
  }, accounts);
  let computing = false;
  let synthesizing = false;
  updates?.attach(() => manager.busy || synthesizing || computing);
  await manager.recover();
  try {
    while (!signal.aborted) {
      controller = new AbortController();
      const current = controller;
      try {
        const response = await fetch(`${config.url}/v2/runtime/native`, {
          headers: { Authorization: `Bearer ${config.token}` },
          redirect: "error",
          signal: AbortSignal.any([signal, current.signal]),
        });
        if (!response.ok || !response.body) throw new Error("Native channel unavailable");
        channel = response.headers.get("x-lumio-native-channel") ?? undefined;
        if (!channel) throw new Error("Native handshake unavailable");
        manager.exchange=response.headers.get("X-Lumio-Steering")==="1"?async packet=>
          ResearchControlResult.parse(await (await post(packet,"steer")).json()):undefined;
        const connectionAuth = response.headers.get("x-lumio-native-connection-auth") === "1";
        const workspace = response.headers.get("x-lumio-workspace") === "1";
        const foregroundV2 = connectionAuth && response.headers.get("x-lumio-foreground-version") === "2";
        const connectionUsage = response.headers.get("x-lumio-native-connection-usage") === "1" && connectionAuth;
        const antigravityUsage = process.platform === "darwin" && !!antigravityConnection && response.headers.get("x-lumio-native-antigravity-usage") === "1";
        const claudeUsage = response.headers.get("x-lumio-native-claude-usage") === "1" &&
          process.platform === "darwin" && !!claudeQuotaConnection;
        await post(
          NativeRuntimeMessage.parse({
            type: "hello", ...(workspace && {workspace:true}),
            protocol: 1,
            ...(foregroundV2 && {foreground_version: 2}),
            instance: randomUUID(),
            version: "1",
            ...(connectionAuth && response.headers.get("x-lumio-foreground") === "1" && { foreground: true as const }),
            isolation: process.platform === "darwin" ? "macos-seatbelt" : "unsupported",
            ...(connectionAuth ? { connection_auth: true } : {}),
            ...(connectionUsage ? { connection_usage: true } : {}),
            ...(claudeUsage ? { claude_usage: true } : {}),
            ...(antigravityUsage ? { antigravity_usage: true } : {}),
          }),
        );
        flush();
        const reader = response.body.getReader(),
          decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            if (buffer.length > 2 * 1024 * 1024) throw new Error("Native frame too large");
            let end: number;
            while ((end = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, end);
              buffer = buffer.slice(end + 1);
              if (!line.trim()) continue;
              const c = NativeRuntimeCommand.parse(JSON.parse(line));
              if (c.type === "turn" && updates?.switching()) throw new Error("Runtime is restarting");
              if (c.type === "antigravity_usage") {
                if (!antigravityUsage) throw new Error("Antigravity usage was not negotiated");
                const query = c.connection === antigravityConnection
                  ? queryAntigravityQuota(config.stateDir, env, AbortSignal.any([signal, current.signal]), c.account)
                  : Promise.resolve({ status: "failed", issue: "unsupported" } as const);
                void query.then(result => {
                  if (current.signal.aborted || signal.aborted || controller !== current) return;
                  return post(NativeRuntimeMessage.parse({ type: c.type, command: c.command, connection: c.connection, generation: c.generation, result }));
                }).catch(() => current.abort());
                continue;
              }
              if (c.type === "claude_usage") {
                if (!claudeUsage) throw new Error("Claude usage was not negotiated");
                if (c.connection !== claudeQuotaConnection) {
                  await post(NativeRuntimeMessage.parse({ type: "claude_usage", command: c.command,
                    connection: c.connection, generation: c.generation, result: { status: "failed", issue: "account_unverified" } }));
                  continue;
                }
                if (!claudeFlight) {
                  claudeFlight = { account: c.account,
                    result: queryClaudeQuota(config.stateDir, AbortSignal.any([signal, current.signal]), c.account)
                      .finally(() => { claudeFlight = undefined; }) };
                }
                const query = claudeFlight.account === c.account ? claudeFlight.result
                  : Promise.resolve({ status: "failed", issue: "timeout" } as const);
                void query.then(result => {
                  if (current.signal.aborted || signal.aborted || controller !== current) return;
                  return post(NativeRuntimeMessage.parse({ type: "claude_usage", command: c.command, connection: c.connection, generation: c.generation, result }));
                }).catch(() => current.abort());
                continue;
              }
              if (c.type === "workspace") {
                if (!workspace) throw new Error("Workspace not negotiated");
                const sendResult = (result: import("@lumio/schema").WorkspaceResult) => {
                  if (current.signal.aborted || signal.aborted || controller !== current) return;
                  return post({type:"workspace_result",command:c.command,result});
                };
                if (computing || updates?.switching()) {
                  await sendResult({ok:false,digest:c.program.digest,error:"busy"});
                  continue;
                }
                computing = true;
                void runWorkspaceScript(c.program).then(sendResult)
                  .catch(() => current.abort()).finally(() => { computing = false; });
                continue;
              }
              if (c.type === "synthesize") {
                if (!foregroundV2) throw new Error("Foreground delivery not negotiated");
                const finish = (content: string | null) => {
                  if (current.signal.aborted || signal.aborted || controller !== current) return;
                  return post(NativeRuntimeMessage.parse({type:"synthesis",command:c.command,content}));
                };
                if (synthesizing || updates?.switching()) { await finish(null); continue; }
                synthesizing = true;
                void synthesize(c,env,config.stateDir,accounts,
                  AbortSignal.any([signal,current.signal,AbortSignal.timeout(40000)]))
                  .then(answer => finish(answer.length <= 32000 ? answer : null), () => finish(null))
                  .catch(() => current.abort()).finally(() => { synthesizing = false; });
                continue;
              }
              if (c.type === "connection_usage") {
                if (!connectionUsage) throw new Error("Connection usage was not negotiated");
                void accounts.usage(c.connection, c.owner).then(result => {
                  if (current.signal.aborted || signal.aborted || controller !== current) return;
                  return post(NativeRuntimeMessage.parse({ type: "connection_usage", command: c.command, connection: c.connection, result }));
                }).catch(() => current.abort());
                continue;
              }
              if (c.type === "connection_auth") {
                if (!connectionAuth) throw new Error("Connection auth was not negotiated");
                void accounts.request(c).then(view => {
                  if (current.signal.aborted || signal.aborted || controller !== current) return;
                  return post(NativeRuntimeMessage.parse({ type: "connection_auth", command: c.command, connection: c.connection, owner: c.owner, view }));
                }).catch(() => current.abort());
                continue;
              }
              await manager.receive(c);
              flush();
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      } catch {
        /* The durable outbox remains for the next authenticated channel. */
      } finally {
        manager.exchange=undefined;
        channel = undefined;
        current.abort();
        await manager.disconnect();
      }
      if (!signal.aborted)
        await new Promise<void>((r) => {
          const done = () => {
            clearTimeout(t);
            signal.removeEventListener("abort", done);
            r();
          };
          const t = setTimeout(done, 1500);
          signal.addEventListener("abort", done, { once: true });
        });
    }
  } finally {
    controller?.abort();
    await claudeFlight?.result;
    await manager.stop();
    await accounts.stop();
    updates?.attach(() => false);
    store.close();
  }
}
