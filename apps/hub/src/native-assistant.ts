import { CoreError } from "@lumio/foundation";
import { randomBytes, randomUUID, createHash, timingSafeEqual } from "node:crypto";
import {
  AIConfiguration,
  ForegroundBinding, ForegroundUpdate,
  NativeCreate, isForegroundSession,
  NativeAction,
  NativeSession,
  NativeRuntimeMessage,
  NativeRuntimeCommand,
  NativeMCPRequest,
  NativeConnectionAction,
  type NativeConnectionView,
  type AIConnection,
  type CodexQuotaResult,
  type ClaudeBackgroundResult, type AntigravityResult,
  CAPABILITIES,
  toolName,
  AssistantConversation,
  AssistantToolCall,
  AssistantMessage,
  type NativeEventData,
  type AssistantEvent,
  type AssistantChatRequest,
} from "@lumio/schema";
import { newId } from "@lumio/foundation";
import type { SqliteAIStore } from "@lumio/storage";
import type { WorkspaceProgram, WorkspaceResult } from "@lumio/schema";
import { AssistantError, foregroundSpecs, piSpecs, ToolInputError, type ForegroundContext, type AssistantContext } from "@lumio/assistant";
import type { AssistantService } from "@lumio/assistant";
import type { SqliteAssistantStore } from "@lumio/storage";
import type { AIConfigurationService } from "./ai-config.ts";
import { assistantToolDescription, isAiNoteCapability, isTaskProposalCapability, type Capabilities } from "./capabilities.ts";
import { AIUsage } from "./ai-usage.ts";
import type { Notifications } from "./notifications.ts";
import type { SpeechConfiguration } from "./speech-config.ts";
import type { AssistantMainConversations } from "./assistant-main.ts";
import { workbenchSearchCards, workbenchToolSpecs, type WorkbenchTools } from "./workbench-tools.ts";
import type { ResearchPin } from "./parallel-research.ts";
interface NativeModules {
  research: import("./parallel-research.ts").ParallelResearch;
  ai: AIConfigurationService;
  speech: SpeechConfiguration;
  assistant: AssistantService;
  assistantStore: SqliteAssistantStore;
  assistantMain: AssistantMainConversations;
  workbench: WorkbenchTools;
  capabilities: Capabilities;
  resources: import("./resources.ts").Resources;
  signal: AbortSignal;
  notifications: Notifications;
}
import type { HubStore, Identity } from "./store.ts";
import type { HubConfig } from "./config.ts";
import { HubError } from "./errors.ts";
interface Socket {
  data: {
    runtime: string;
  };
  id: string;
  send(message: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}
import { NativeSteering, ResearchControlResult } from "@lumio/schema";
type Active = {
  command:string;
  steering?:string;
  turn: string;
  event: (e: AssistantEvent) => void;
  workbenchEvent?: (e: AssistantEvent) => void;
  foreground?: ForegroundContext;
  signal: AbortSignal;
  returnedTools: Map<string, string>;
  failedLookups?: Map<string, string>;
  resolve: (v: { text: string; status: "done" | "failed" | "unknown" | "cancelled"; error?: string }) => void;
  stopping?: ReturnType<typeof setTimeout>;
};
type AuthCommand = Extract<NativeRuntimeCommand, { type: "connection_auth" }>;
const offline = (): NativeConnectionView => ({ state: "offline", models: [] });
const problem = (reason = "native.unavailable", code: "INVALID" | "CONFLICT" | "NOT_FOUND" | "FORBIDDEN" = "INVALID") =>
  new HubError(code, { key: reason, args: [] });
export class NativeAssistant {
  private sockets = new Map<
    string,
    {
      ws: Socket;
      ready: boolean;
      instance?: string;
      isolation?: string;
      connectionAuth?: boolean;
      foreground?: boolean;
      v2?: boolean;
      workspace?: boolean;
      connectionUsage?: boolean;
      claudeUsage?: boolean;
      antigravityUsage?: boolean;
    }
  >();
  private calculations = new Map<string, {runtime:string; finish:(result?:WorkspaceResult)=>void}>();
  private synthesis = new Map<string, {runtime:string; finish:(content:string|null)=>void}>();
  private active = new Map<string, Active>();
  private authViews = new Map<string, { runtime: string; view: NativeConnectionView }>();
  private authPending = new Map<string, { command: AuthCommand; runtime: string; finish: (view: NativeConnectionView) => void }>();
  private authRequests = new Map<string, Promise<NativeConnectionView>>();
  private authChanges = new Set<string>();
  private usagePending = new Map<string, {
    connection: string;
    runtime: string;
    finish: (result: CodexQuotaResult | { status: "offline" }) => void;
  }>();
  private antigravityPending = new Map<string, {
    connection: string; runtime: string; generation: string;
    finish: (result: AntigravityResult | { status: "offline" }) => void;
  }>();
  private claudePending = new Map<string, {
    connection: string; runtime: string; generation: string;
    finish: (result: ClaudeBackgroundResult | { status: "offline" }) => void;
  }>();
  readonly usage: AIUsage;
  constructor(
    readonly ai: SqliteAIStore,
    private modules: NativeModules,
    private hub: HubStore,
    private config: HubConfig,
    usageOptions: { fetch?: typeof fetch; now?: () => Date } = {},
  ) {
    this.ai.db.exec("CREATE TABLE IF NOT EXISTS assistant_pi(owner TEXT PRIMARY KEY, revision INTEGER NOT NULL)");
    this.usage = new AIUsage(ai, hub, {
      state: runtime => {
        const link = this.sockets.get(runtime);
        return !link?.ready ? "offline" : link.connectionUsage ? "ready" : "unsupported";
      },
      read: (connection, runtime) => this.readQuota(connection, runtime),
      antigravityState: runtime => {
        const link = this.sockets.get(runtime);
        return !link?.ready ? "offline" : link.antigravityUsage ? "ready" : "unsupported";
      },
      readAntigravity: (connection, runtime, generation, account) => {
        const command = randomUUID();
        return new Promise(resolve => {
          const finish = (result: AntigravityResult | { status: "offline" }) => {
            clearTimeout(timer);
            this.antigravityPending.delete(command);
            resolve(result);
          };
          const timer = setTimeout(() => finish({ status: "failed", issue: "timeout" }), 36_000);
          this.antigravityPending.set(command, { connection: connection.id, runtime, generation, finish });
          try { this.send(runtime, { type: "antigravity_usage", command, connection: connection.id, generation, account }); }
          catch { finish({ status: "offline" }); }
        });
      },
      claudeState: runtime => {
        const link = this.sockets.get(runtime);
        return !link?.ready ? "offline" : link.claudeUsage ? "ready" : "unsupported";
      },
      readClaude: (connection, runtime, generation, account) => this.readClaudeQuota(connection, runtime, generation, account),
    }, event => modules.notifications.notify(event), modules.signal, usageOptions.fetch, usageOptions.now);
    for (const s of ai.sessions()) {
      if (
        ["running", "awaiting_approval"].includes(s.view.state) ||
        ai.deliveries(s.id).some((d) => d.state === "sent")
      ) {
        s.quarantined = true;
        s.view = { ...s.view, state: "unknown", approval: undefined, error: "native.unknown" };
        ai.invalidate(s.id);
      } else if (!s.quarantined && s.view.state !== "closed") s.view = { ...s.view, state: "offline", approval: undefined };
      ai.putSession(s);
    }
  }
  validate(conversation: AssistantConversation, request: AssistantChatRequest) {
    const s = this.owned(conversation.native_session!, conversation.owner);
    this.current(s);
    this.checkAccount(s);
    if (
      this.ai.sessions(s.owner).some((v) => v.quarantined) ||
      !["ready"].includes(s.view.state) ||
      !this.online(s.runtime)
    )
      throw problem(s.quarantined ? "native.unknown" : "native.not_ready", "CONFLICT");
    if (request.profile && request.profile !== s.profile.id) throw problem("native.rebuild_required");
  }
  private owned(id: string, owner: string) {
    const s = this.ai.session(id);
    if (
      !s ||
      s.owner !== owner ||
      !this.modules.assistantStore.conversation(s.conversation) ||
      this.modules.assistantStore.trash(s.conversation)
    )
      throw problem("native.session_missing", "NOT_FOUND");
    return s;
  }
  private current(s: NativeSession) {
    const c = this.ai.connection(s.connection.id);
    if (!c || c.owner !== s.owner || c.host !== s.connection.host || c.kind !== "codex-account")
      throw problem("native.rebuild_required", "CONFLICT");
    const p = this.ai.profile(s.profile.id);
    if (!p || p.connection !== s.connection.id || p.engine !== "codex")
      throw problem("native.rebuild_required", "CONFLICT");
  }
  private checkAccount(s: NativeSession) {
    if (!s.connection_auth) return;
    const current = this.authViews.get(s.connection.id);
    if (this.authChanges.has(s.connection.id) || (current?.runtime === s.runtime && current.view.state !== "ready"))
      throw problem("native.connection_sign_in", "CONFLICT");
    if (current?.runtime === s.runtime && (current.view.binding?.account !== s.connection_auth.account || (isForegroundSession(s) && current.view.binding.generation !== s.connection_auth.generation)))
      throw problem("native.account_changed", "CONFLICT");
  }
  private sessionView(s: NativeSession): NativeSession {
    if (s.quarantined || !["ready", "offline", "failed"].includes(s.view.state)) return s;
    try { this.current(s); this.checkAccount(s); return s; }
    catch (error) { return { ...s, view: { ...s.view, state: "failed", error: error instanceof HubError ? error.params.key : "native.not_ready" } }; }
  }
  private authCommand(connection: AIConnection, action: AuthCommand["action"]): Promise<NativeConnectionView> {
    const runtime = this.hub.runtimes(new Date()).find(r => r.registration.name === connection.host)?.actor;
    if (!runtime || !this.sockets.get(runtime)?.connectionAuth) return Promise.resolve(offline());
    const existing = this.authRequests.get(connection.id);
    if (existing) return action === "status" ? existing : existing.then(() => this.authCommand(connection, action));
    const command: AuthCommand = { type: "connection_auth", command: randomUUID(), connection: connection.id, owner: connection.owner, action };
    const result = new Promise<NativeConnectionView>(resolve => {
      const finish = (view: NativeConnectionView) => {
        clearTimeout(timer);
        this.authPending.delete(command.command);
        this.authViews.set(connection.id, { runtime, view });
        if (view.state === "ready" || view.state === "signed_out" || view.state === "authorizing")
          this.usage.observeCodex(connection, runtime, view.binding);
        resolve(view);
      };
      const timer = setTimeout(() => finish(offline()), 22000);
      this.authPending.set(command.command, { command, runtime, finish });
      try { this.send(runtime, command); } catch { finish(offline()); }
    });
    this.authRequests.set(connection.id, result);
    void result.finally(() => this.authRequests.delete(connection.id));
    return result;
  }
  private readQuota(connection: AIConnection, runtime: string): Promise<CodexQuotaResult | { status: "offline" }> {
    if (this.authChanges.has(connection.id)) return Promise.resolve({ status: "error" });
    const command = randomUUID();
    return new Promise(resolve => {
      const finish = (result: CodexQuotaResult | { status: "offline" }) => {
        clearTimeout(timer);
        this.usagePending.delete(command);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ status: "error" }), 26000);
      this.usagePending.set(command, { connection: connection.id, runtime, finish });
      try { this.send(runtime, { type: "connection_usage", command, connection: connection.id, owner: connection.owner }); }
      catch { finish({ status: "offline" }); }
    });
  }
  private readClaudeQuota(connection: AIConnection, runtime: string, generation: string, account?: string):
    Promise<ClaudeBackgroundResult | { status: "offline" }> {
    const command = randomUUID();
    return new Promise(resolve => {
      const finish = (result: ClaudeBackgroundResult | { status: "offline" }) => {
        clearTimeout(timer);
        this.claudePending.delete(command);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ status: "failed", issue: "timeout" }), 36000);
      this.claudePending.set(command, { connection: connection.id, runtime, generation, finish });
      try { this.send(runtime, { type: "claude_usage", command, connection: connection.id, generation, account }); }
      catch { finish({ status: "offline" }); }
    });
  }
  private online(runtime: string) {
    return this.sockets.get(runtime)?.ready === true;
  }
  private put(s: NativeSession) {
    s.updated = new Date().toISOString();
    this.ai.putSession(s);
  }
  private send(runtime: string, message: NativeRuntimeCommand) {
    const socket = this.sockets.get(runtime);
    if (!socket?.ready) throw problem("native.runtime_offline", "CONFLICT");
    socket.ws.send(JSON.stringify(NativeRuntimeCommand.parse(message)));
  }
  async channel(request: Request, identity: Identity): Promise<Response> {
    if (identity.actor.role !== "runtime" || !this.hub.runtimes(new Date()).some((r) => r.actor === identity.actor.id))
      throw problem("native.forbidden", "FORBIDDEN");
    if (request.method==="POST" && new URL(request.url).pathname==="/v2/runtime/native/steer") {
      const link=this.sockets.get(identity.actor.id);
      const parsed=NativeSteering.safeParse(await request.json().catch(()=>null));
      if(!link?.foreground||link.ws.id!==request.headers.get("x-lumio-native-channel")||!parsed.success)throw problem("native.forbidden","FORBIDDEN");
      const {session,command,turn,thread,native,ack}=parsed.data;
      const s=this.ai.session(session),active=this.active.get(session);
      const key=JSON.stringify([thread,native]);
      if(!s||s.runtime!==identity.actor.id||s.quarantined||this.selection(s.owner).session!==session||
         !active?.foreground||active.command!==command||active.turn!==turn||active.stopping||active.signal.aborted||
         (active.steering!==key&&(!!ack||!!active.steering)))throw problem("native.not_ready","CONFLICT");
      active.steering=key;
      const lane=this.modules.assistantStore.inputs.deliveries;
      if(ack&&!lane.move(turn,"fast",ack.seq,"sent",ack.status==="rejected"?"next":ack.status))throw problem("native.not_ready","CONFLICT");
      const next=!ack&&lane.claim(turn,"fast");
      return Response.json(ResearchControlResult.parse({ok:true,...(next&&{input:{seq:next.seq,text:next.text}})}));
    }
    if (request.method === "POST" && new URL(request.url).pathname === "/v2/runtime/native/events") {
      const link = this.sockets.get(identity.actor.id);
      if (!link || link.ws.id !== request.headers.get("x-lumio-native-channel"))
        throw problem("native.runtime_offline", "CONFLICT");
      const body = await request.text();
      if (body.length > 2 * 1024 * 1024) throw problem("ai.invalid");
      this.channelMessage(link.ws, body);
      return new Response(null, { status: 204 });
    }
    if (request.method !== "GET" || new URL(request.url).pathname !== "/v2/runtime/native")
      throw problem("native.session_missing", "NOT_FOUND");
    const id = randomUUID(),
      encoder = new TextEncoder();
    let peer: Socket | undefined;
    let close = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let ended = false;
        const timer = setInterval(() => {
          if (!ended)
            try {
              controller.enqueue(encoder.encode("\n"));
            } catch {
              close();
            }
        }, 3000);
        close = () => {
          if (ended) return;
          ended = true;
          clearInterval(timer);
          request.signal.removeEventListener("abort", close);
          this.modules.signal.removeEventListener("abort", close);
          if (peer) this.channelClose(peer);
          try {
            controller.close();
          } catch {}
        };
        peer = {
          id,
          data: { runtime: identity.actor.id },
          send: (message) => {
            if (ended) throw problem("native.runtime_offline", "CONFLICT");
            controller.enqueue(encoder.encode(message + "\n"));
          },
          close,
          terminate: close,
        };
        this.channelOpen(peer);
        controller.enqueue(encoder.encode("\n"));
        request.signal.addEventListener("abort", close, { once: true });
        this.modules.signal.addEventListener("abort", close, { once: true });
      },
      cancel: () => close(),
    });
    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Lumio-Native-Channel": id,
        "X-Lumio-Workspace":"1", "X-Lumio-Foreground-Version":"2", "X-Lumio-Steering":"1","X-Lumio-Foreground": "1", "X-Lumio-Native-Connection-Auth": "1", "X-Lumio-Native-Connection-Usage": "1", "X-Lumio-Native-Claude-Usage": "1", "X-Lumio-Native-Antigravity-Usage": "1" },
    });
  }
  channelOpen(ws: Socket) {
    const old = this.sockets.get(ws.data.runtime);
    if (old) for (const pending of this.synthesis.values()) if(pending.runtime===ws.data.runtime) pending.finish(null);
    if (old) this.cancelCalculations(ws.data.runtime);
    old?.ws.close(1008, "Superseded");
    this.sockets.set(ws.data.runtime, { ws, ready: false });
  }
  channelClose(ws: Socket) {
    if (this.sockets.get(ws.data.runtime)?.ws !== ws) return;
    this.cancelCalculations(ws.data.runtime);
    this.sockets.delete(ws.data.runtime);
    for (const pending of this.synthesis.values()) if (pending.runtime === ws.data.runtime) pending.finish(null);
    for (const pending of this.authPending.values()) if (pending.runtime === ws.data.runtime) pending.finish(offline());
    for (const pending of this.usagePending.values()) if (pending.runtime === ws.data.runtime) pending.finish({ status: "offline" });
    for (const pending of this.claudePending.values()) if (pending.runtime === ws.data.runtime) pending.finish({ status: "offline" });
    for (const pending of this.antigravityPending.values()) if (pending.runtime === ws.data.runtime) pending.finish({ status: "offline" });
    for (const [connection, current] of this.authViews) if (current.runtime === ws.data.runtime) this.authViews.delete(connection);
    for (const s of this.ai.sessions().filter((s) => s.runtime === ws.data.runtime && s.view.state !== "closed")) {
      const active = this.active.get(s.id);
      if (active || ["running", "awaiting_approval"].includes(s.view.state)) {
        s.quarantined = true;
        s.view = { ...s.view, state: "unknown", approval: undefined, error: "native.unknown" };
        this.ai.invalidate(s.id);
        this.complete(s.id, "unknown", "", "native.unknown");
      } else s.view = { ...s.view, state: "offline", approval: undefined };
      this.put(s);
    }
  }
  channelMessage(ws: Socket, data: string | Buffer) {
    if (String(data).length > 2 * 1024 * 1024) {
      ws.close(1009);
      return;
    }
    const parsed = NativeRuntimeMessage.safeParse(
      (() => {
        try {
          return JSON.parse(String(data));
        } catch {
          return null;
        }
      })(),
    );
    if (!parsed.success) {
      ws.close(1008);
      return;
    }
    const m = parsed.data,
      link = this.sockets.get(ws.data.runtime);
    if (!link || link.ws !== ws) return;
    if (m.type === "hello") {
      if (m.isolation !== "macos-seatbelt") {
        ws.close(1008, "Isolation required");
        return;
      }
      link.ready = true;
      link.workspace = m.workspace;
      link.instance = m.instance;
      link.isolation = m.isolation;
      link.connectionAuth = m.connection_auth;
      link.foreground = m.foreground;
      link.v2 = !!(m.connection_auth && m.foreground && m.foreground_version === 2);
      link.connectionUsage = m.connection_auth && m.connection_usage;
      link.claudeUsage = m.claude_usage;
      link.antigravityUsage = m.antigravity_usage;
      for (const s of this.ai
        .sessions()
        .filter((s) => s.runtime === ws.data.runtime && s.view.state !== "closed" && !s.quarantined)) {
        try {
          if (!s.connection_auth) this.open(s);
        } catch {}
      }
      return;
    }
    if (m.type === "antigravity_usage") {
      const pending = this.antigravityPending.get(m.command);
      if (link.antigravityUsage && pending?.runtime === ws.data.runtime && pending.connection === m.connection && pending.generation === m.generation)
        pending.finish(m.result);
      return;
    }
    if (m.type === "claude_usage") {
      const pending = this.claudePending.get(m.command);
      if (link.claudeUsage && pending?.runtime === ws.data.runtime && pending.connection === m.connection && pending.generation === m.generation)
        pending.finish(m.result);
      return;
    }
    if (m.type === "workspace_result") {
      const pending = this.calculations.get(m.command);
      if (link.workspace && pending?.runtime === ws.data.runtime) pending.finish(m.result);
      return;
    }
    if (m.type === "synthesis") {
      const pending = this.synthesis.get(m.command);
      if (link.v2 && pending?.runtime === ws.data.runtime) pending.finish(m.content);
      return;
    }
    if (m.type === "connection_usage") {
      const pending = this.usagePending.get(m.command);
      if (link.connectionUsage && pending?.runtime === ws.data.runtime && pending.connection === m.connection)
        pending.finish(m.result);
      return;
    }
    if (m.type === "connection_auth") {
      const pending = this.authPending.get(m.command);
      if (pending?.runtime === ws.data.runtime && pending.command.connection === m.connection && pending.command.owner === m.owner)
        pending.finish(m.view);
      return;
    }
    if (m.type !== "event") return;
    const s = this.ai.session(m.session);
    if (!s && this.ai.retired(m.session, ws.data.runtime)) {
      this.send(ws.data.runtime, { type: "ack", session: m.session, sequence: m.sequence });
      return;
    }
    if (!s || s.runtime !== ws.data.runtime) {
      ws.close(1008);
      return;
    }
    if (m.sequence <= s.sequence) {
      this.send(s.runtime, { type: "ack", session: s.id, sequence: s.sequence });
      return;
    }
    if (m.sequence !== s.sequence + 1) {
      ws.close(1008, "Sequence gap");
      return;
    }
    const interrupted = m.event.type === "complete" && m.event.status === "failed" &&
      m.event.error === "native.interrupted" && !!m.turn && isForegroundSession(s) &&
      s.view.stopped === true && !!s.connection_auth && s.view.account === s.connection_auth.account &&
      this.selection(s.owner).session === s.id &&
      !!this.ai.db.query("SELECT 1 FROM native_deliveries WHERE session=? AND turn=? AND state='sent'").get(s.id,m.turn);
    const terminal = s.view.state === "closed" && !s.quarantined;
    this.ai.db.transaction(() => {
      this.ai.event(s.id, m.sequence, m.turn, m.event);
      s.sequence = m.sequence;
      if (m.event.type === "state" && !terminal) {
        const view = m.event.view;
        if (s.view.account && view.account && s.view.account !== view.account) {
          s.quarantined = true;
          this.ai.invalidate(s.id);
        }
        s.view = {
          ...view,
          ...(view.state === "ready" && this.active.has(s.id) ? { state: "running" as const } : {}),
          ...(s.quarantined ? { state: "unknown" as const, error: "native.unknown" } : {}),
        };
        if (view.state === "unknown") {
          s.quarantined = true;
          this.ai.invalidate(s.id);
        }
      }
      if (m.event.type === "complete" && m.turn) {
        // Only this authenticated Runtime can confirm it discarded the foreground
        // thread. An unexpected disconnect alone never authorizes a restart.
        if (interrupted && !terminal) {
          s.quarantined = false;
          s.view = {...s.view, state:"offline", thread:undefined, approval:undefined, error:undefined};
        }
        // Only a positively stopped foreground process can discard a failed
        // model turn. Independently check Hub receipts before allowing resume.
        const modelFailure = m.event.status === "failed" && m.event.error === "native.model_failed" &&
          isForegroundSession(s) && s.view.stopped && s.view.state === "offline";
        const unknownEffect = !isForegroundSession(s) && (m.event.status === "cancelled" || m.event.status === "failed") && !!this.ai.db.query(
          "SELECT 1 FROM native_operations WHERE session=? AND turn=? AND status IN ('running','unknown') LIMIT 1",
        ).get(s.id, m.turn);
        if ((m.event.status === "done" || (m.event.status === "cancelled" && !unknownEffect)) && !s.quarantined && !terminal)
          s.view = { ...s.view, state: s.view.stopped ? "offline" : "ready", approval: undefined };
        if (m.event.status === "failed" && !interrupted && !modelFailure && !s.quarantined && !terminal)
          s.view = { ...s.view, state: "failed", approval: undefined };
        if (m.turn) this.ai.deliveryState(m.turn, "completed");
        if ((m.event.status === "unknown" || unknownEffect) && !terminal) {
          s.quarantined = true;
          s.view = { ...s.view, state: "unknown", error: "native.unknown" };
          this.ai.invalidate(s.id);
        }
      }
      this.put(s);
    })();
    this.send(s.runtime, { type: "ack", session: s.id, sequence: s.sequence });
    const active = this.active.get(s.id);
    if (active && (!m.turn || m.turn === active.turn)) {
      if (m.event.type === "text") active.event({ type: "token", turn: active.turn, delta: m.event.delta });
      else active.event({ type: "native", turn: active.turn, event: m.event });
    }
    if (m.event.type === "complete" && active?.turn === m.turn) {
      const status = s.quarantined ? "unknown" : m.event.status;
      this.complete(s.id, status, m.event.text, s.quarantined ? "native.unknown" : m.event.error);
    }
  }
  private complete(id: string, status: "done" | "failed" | "unknown" | "cancelled", text: string, error?: string) {
    const a = this.active.get(id);
    if (a) {
      clearTimeout(a.stopping);
      this.active.delete(id);
      a.resolve({ text, status, error });
    }
  }
  private open(s: NativeSession) {
    this.current(s);
    this.checkAccount(s);
    const token = `native_${randomBytes(32).toString("base64url")}`;
    const name = `native-${createHash("sha256").update(s.id).digest("hex").slice(0, 20)}`;
    const actor = this.hub.actors().find((a) => a.name === name) ?? this.hub.createActor(name, "agent");
    if (actor.role !== "agent") throw problem("native.forbidden", "FORBIDDEN");
    this.ai.setToken(s.id, createHash("sha256").update(token).digest("hex"), actor.id);
    // The secret is sent once over the authenticated channel, never persisted in the Hub outbox.
    this.send(s.runtime, {
      type: "open",
      command: randomUUID(),
      session: this.sockets.get(s.runtime)?.v2 ? s : {...s, foreground_version: undefined},
      hub_url: this.config.publicUrl ?? this.hubUrl(),
      mcp_token: token,
    });
  }
  setPort(port: number) {
    this.config.port = port;
  }
  private hubUrl() {
    return `http://${this.config.hostname.includes(":") ? `[${this.config.hostname}]` : this.config.hostname}:${this.config.port}`;
  }
  private pi(owner:string,revision:number) {
    return !!this.ai.db.query("SELECT 1 FROM assistant_pi WHERE owner=? AND revision=?").get(owner,revision);
  }
  private selection(owner: string) {
    return this.ai.db.query<{profile: string | null; session: string | null; revision: number}, [string]>(
      "SELECT profile,session,revision FROM assistant_foreground WHERE owner=?"
    ).get(owner) ?? { profile: null, session: null, revision: 0 };
  }

  private async prepareResearch(owner:string, role:NonNullable<ForegroundUpdate["parallel"]>):Promise<ResearchPin> {
    const {profile,connection}=this.modules.ai.get(owner,role.profile);
    const r=this.hub.runtimes(new Date()).find(r=>r.registration.name===connection.host);
    if(profile.engine!=="codex" || connection.kind!=="codex-account") throw problem("ai.engine_mismatch");
    if(!r || !this.online(r.actor) || !(["reading","reading_split","reading_codex"] as const).every(f=>r.registration.features?.includes(f)))
      throw problem("native.runtime_offline","CONFLICT");
    const view=await this.authCommand(connection,"status");
    if(view.state!=="ready" || !view.binding || this.authChanges.has(connection.id))
      throw problem("native.connection_sign_in","CONFLICT");
    const model=profile.model==="default" ? view.models[0]?.id : profile.model;
    if(!model || !view.models.some(m=>m.id===model)) throw problem("native.rebuild_required","CONFLICT");
    return {...role,actor:r.actor,runtime:connection.host,binding:view.binding,model,connection:connection.id,
      connectionRevision:connection.revision,profileRevision:profile.revision};
  }

  validResearch(owner:string, pin:ResearchPin) {
    const c=this.ai.connection(pin.connection), p=this.ai.profile(pin.profile);
    const current=this.authViews.get(pin.connection);
    return c?.owner===owner && c.revision===pin.connectionRevision && c.host===pin.runtime &&
      p?.owner===owner && p.revision===pin.profileRevision && p.connection===c.id &&
      !this.authChanges.has(c.id) && (!current || (current.runtime===pin.actor && current.view.state==="ready" &&
        current.view.binding?.account===pin.binding.account && current.view.binding.generation===pin.binding.generation));
  }

  foreground(owner: string): ForegroundBinding {
    const { profile, revision, session } = this.selection(owner);
    if (!profile) return { profile, revision, state: "default", effective: this.modules.ai.defaultAssistantProfile(owner) };
    const p = this.ai.profile(profile);
    const s = session && this.ai.session(session);
    const state = !p || p.owner !== owner ? "unavailable" :
      p.engine === "lumio" ? "ready" :
      !s || s.owner !== owner || s.profile.id !== profile ? "unavailable" :
      s.quarantined ? "unknown" : !this.online(s.runtime) ? "offline" :
      this.active.has(s.id) ? "running" : this.sessionView(s).view.state === "ready" ? "ready" : "unavailable";
    return ForegroundBinding.parse({ profile, revision, tool_protocol:this.pi(owner,revision)?"pi":undefined, parallel:this.modules.research.role(owner,revision), session: session ?? undefined, effective: profile, state });
  }

  readingSession(owner: string, pinned?: string) {
    const accepted = !!pinned;
    if (!pinned) {
      const f = this.foreground(owner);
      if (!f.session || !["ready","running"].includes(f.state)) return;
      pinned = f.session;
    }
    const s = this.ai.session(pinned);
    if (!s?.connection_auth || s.quarantined || s.owner !== owner || (!accepted && !this.sockets.get(s.runtime)?.connectionAuth)) return;
    try { this.current(s); this.checkAccount(s); } catch { return; }
    if (this.ai.connection(s.connection.id)?.revision !== s.connection.revision ||
        this.ai.profile(s.profile.id)?.revision !== s.profile.revision) return;
    return s;
  }

  private cancelCalculations(runtime: string) {
    for (const pending of this.calculations.values()) if (pending.runtime === runtime) pending.finish();
  }

  async compute(owner:string, target:string, program:WorkspaceProgram, signal?:AbortSignal) {
    const runtime = this.hub.runtimes(new Date()).find(r => r.registration.name === target)?.actor;
    if (owner !== this.config.assistantWorkOwner || !runtime || !this.sockets.get(runtime)?.workspace ||
        signal?.aborted) return;
    const command = randomUUID();
    return new Promise<WorkspaceResult | undefined>(resolve => {
      const finish = (result?:WorkspaceResult) => {
        this.calculations.delete(command);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => finish();
      const timer = setTimeout(abort, 6000);
      this.calculations.set(command, {runtime, finish});
      signal?.addEventListener("abort", abort, {once:true});
      try { this.send(runtime, {type:"workspace",command,program}); }
      catch { finish(); }
    });
  }

  /** A one-shot, tool-free wake-up. Never inject a background turn into a live native thread. */
  async synthesize(owner:string, session:string, system:string, input:string, signal:AbortSignal) {
    const current = () => this.selection(owner).session === session && this.readingSession(owner,session);
    const s=current();
    if(!s || !s.connection_auth || !this.sockets.get(s.runtime)?.v2) return;
    const model=s.profile.model==="default" ? s.view.default_model : s.profile.model;
    if(!model || signal.aborted) return;
    const command=randomUUID();
    const packet:NativeRuntimeCommand={type:"synthesize",command,owner,connection:s.connection.id,
      binding:s.connection_auth,model,system,input};
    const release=this.hub.agentConcurrency.reserveWakeup(s);
    if(!release) return;
    const result=await new Promise<string|null>(resolve=>{
      const abort=()=>finish(null);
      const finish=(content:string|null)=>{
        release();
        this.synthesis.delete(command);
        signal.removeEventListener("abort",abort);
        resolve(content);
      };
      this.synthesis.set(command,{runtime:s.runtime,finish});
      signal.addEventListener("abort",abort,{once:true});
      try { this.send(s.runtime,packet); } catch { abort(); }
    });
    return current() ? result : undefined;
  }

  target(owner: string, turn: import("@lumio/schema").AssistantTurn) {
    const row = this.selection(owner);
    if (!row.profile) return;
    const { profile } = this.modules.ai.get(owner, row.profile);
    if (profile.engine === "lumio" && !row.session) {
      return { profile: row.profile, pi:this.pi(owner,row.revision), routing: this.modules.research.coordinator(owner, turn, row.revision) };
    }
    if (profile.engine !== "codex" || !row.session) throw problem("native.rebuild_required", "CONFLICT");
    // Report the block before building an expensive context for an unusable session.
    if (this.owned(row.session, owner).quarantined) throw new AssistantError("CONFLICT", {key:"native.unknown",args:[]});
    return { profile: row.profile, pi:this.pi(owner,row.revision), session: row.session, routing: this.modules.research.coordinator(owner, turn, row.revision) };
  }

  private retireSegment(id: string) {
    const s = this.ai.session(id);
    if (!s || s.quarantined || this.active.has(id) || s.view.state === "closed") return;
    this.ai.invalidate(id);
    s.view = { ...s.view, state: "closed", approval: undefined };
    this.put(s);
    try { this.send(s.runtime, { type: "action", command: randomUUID(), session: id, input: { action: "close" } }); }
    catch { /* The retired MCP credential stays revoked. */ }
  }

  private async waitReady(owner: string, id: string) {
    const end = Date.now() + 45000;
    let s = this.owned(id, owner);
    while (["starting", "recovering"].includes(s.view.state) && this.online(s.runtime) && Date.now() < end) {
      await Bun.sleep(100);
      s = this.owned(id, owner);
    }
    if (s.view.state !== "ready" || s.quarantined || !this.online(s.runtime))
      throw problem(s.view.error || "native.not_ready", "CONFLICT");
    this.current(s);
    this.checkAccount(s);
    const model = s.profile.model === "default" ? s.view.default_model : s.profile.model;
    const info = s.view.models.find(m => m.id === model);
    if (!info || (s.profile.effort && s.profile.effort !== "default" && !info.efforts.includes(s.profile.effort)))
      throw problem("native.unsupported_model");
    return s;
  }

  async setForeground(owner: string, raw: unknown) {
    const input = ForegroundUpdate.parse(raw);
    const scope = "foreground:" + owner;
    const fingerprint = JSON.stringify(input);
    const prior = this.ai.receipt(scope, input.request_id, fingerprint);
    if (prior) {
      if (!prior.matches) throw problem("ai.conflict", "CONFLICT");
      return ForegroundBinding.parse(prior.result);
    }
    const conversation = this.modules.assistantMain.ensure(owner, new Date()).conversation;
    const guard = () => {
      if (this.selection(owner).revision !== input.expected_revision ||
          !this.modules.assistantMain.isMain(owner, conversation) ||
          this.modules.assistantStore.turns(conversation).some(t => t.status === "running"))
        throw problem("ai.conflict", "CONFLICT");
      if(this.pi(owner,input.expected_revision)!==(input.tool_protocol==="pi") &&
          this.ai.db.query("SELECT 1 FROM assistant_findings f JOIN assistant_turns t ON t.id=f.turn WHERE t.conversation=? AND f.outcome IS NULL LIMIT 1").get(conversation))
        throw problem("ai.conflict","CONFLICT");
      if (this.ai.sessions(owner).some(s => s.conversation === conversation && s.quarantined))
        throw problem("native.unknown", "CONFLICT");
    };
    guard();
    const previous = this.selection(owner);
    const selected = input.profile && this.modules.ai.get(owner, input.profile);
    if(input.parallel && (!selected || !["lumio","codex"].includes(selected.profile.engine))) throw problem("ai.engine_mismatch");
    if(input.tool_protocol && !selected) throw problem("ai.engine_mismatch");
    const pin=input.parallel && await this.prepareResearch(owner,input.parallel);
    let segment: NativeSession | undefined;
    try {
      if (selected && selected.profile.engine === "codex") {
        segment = await this.create(owner, { request_id: randomUUID(), profile: input.profile }, { attach: conversation, research: !!pin, pi:input.tool_protocol==="pi" });
        segment = await this.waitReady(owner, segment.id);
      } else if (selected && (selected.profile.engine !== "lumio" || selected.connection.host !== "hub" || !selected.connection.base_url))
        throw problem("ai.engine_mismatch");
      const next = this.ai.db.transaction(() => {
        guard();
        if (selected && (this.ai.profile(selected.profile.id)?.revision !== selected.profile.revision ||
            this.ai.connection(selected.connection.id)?.revision !== selected.connection.revision))
          throw problem("ai.conflict", "CONFLICT");
        this.ai.db.query("INSERT OR REPLACE INTO assistant_foreground(owner,profile,revision,session) VALUES (?,?,?,?)")
          .run(owner, input.profile, previous.revision + 1, segment?.id ?? null);
        this.ai.db.query("DELETE FROM assistant_pi WHERE owner=?").run(owner);
        if(input.tool_protocol==="pi") this.ai.db.query("INSERT INTO assistant_pi VALUES (?,?)").run(owner,previous.revision+1);
        if(pin && !this.validResearch(owner,pin)) throw problem("ai.conflict","CONFLICT");
        // guard() disallows protocol changes while any delivery is pending.
        // Transfer only those receipts. Historical and unrelated jobs stay pinned.
        this.ai.db.query(`UPDATE assistant_findings SET revision=? WHERE revision=? AND outcome IS NULL
          AND turn IN (SELECT id FROM assistant_turns WHERE conversation=?)`)
          .run(previous.revision + 1, previous.revision, conversation);
        this.modules.research.bind(owner,conversation,previous.revision+1,pin);
        const binding = this.foreground(owner);
        this.ai.putReceipt(scope, input.request_id, fingerprint, binding);
        return binding;
      }).immediate();
      if (previous.session) this.retireSegment(previous.session);
      return next;
    } catch (cause) {
      if (segment && this.selection(owner).session !== segment.id) this.retireSegment(segment.id);
      throw cause;
    }
  }

  private async checkForeground(s: NativeSession, conversation: AssistantConversation) {
    const link = this.sockets.get(s.runtime);
    if (!link?.ready || !link.foreground || !link.connectionAuth) throw problem("native.runtime_offline", "CONFLICT");
    if (s.quarantined) throw problem("native.unknown", "CONFLICT");
    if (s.conversation !== conversation.id || !this.modules.assistantMain.isMain(s.owner, conversation.id)
        || this.selection(s.owner).session !== s.id || s.profile.revision !== this.ai.profile(s.profile.id)?.revision
        || s.connection.revision !== this.ai.connection(s.connection.id)?.revision)
      throw problem("native.rebuild_required", "CONFLICT");
    if (s.view.state === "offline") await this.action(s.id, s.owner, { action: "resume" });
    else await this.authCommand(s.connection, "status");
    return this.waitReady(s.owner, s.id);
  }

  async create(owner: string, raw: unknown, options: { main?: boolean; attach?: string; research?:boolean; pi?:boolean } = {}) {
    const input = NativeCreate.parse(raw),
      fingerprint = JSON.stringify(options.main ? { input, main: true } : input);
    const receipt = this.ai.receipt(owner, input.request_id, fingerprint);
    if (receipt) {
      if (!receipt.matches) throw problem("ai.conflict", "CONFLICT");
      return this.owned(String(receipt.result), owner);
    }
    const { profile, connection } = this.modules.ai.get(owner, input.profile);
    if (profile.engine !== "codex") throw problem("ai.invalid");
    const runtime = this.hub.runtimes(new Date()).find((r) => r.registration.name === connection.host);
    if (!runtime || !this.online(runtime.actor)) throw problem("native.runtime_offline", "CONFLICT");
    if (this.ai.sessions(owner).some((s) => s.quarantined)) throw problem("native.unknown", "CONFLICT");
    if (options.attach && ((options.pi && !this.sockets.get(runtime.actor)?.v2) || !this.sockets.get(runtime.actor)?.foreground ||
        !this.sockets.get(runtime.actor)?.connectionAuth || !this.modules.assistantMain.isMain(owner, options.attach)))
      throw problem("native.rebuild_required", "CONFLICT");
    const connectionView = this.sockets.get(runtime.actor)?.connectionAuth ? await this.authCommand(connection, "status") : undefined;
    if (connectionView && (connectionView.state !== "ready" || !connectionView.binding || this.authChanges.has(connection.id)))
      throw problem("native.connection_sign_in", "CONFLICT");
    const time = new Date().toISOString(),
      id = newId("ais", new Date(), randomBytes),
      conversation = options.attach ?? newId("conv", new Date(), randomBytes),
      capabilities = options.attach ? (options.pi ? piSpecs : foregroundSpecs(options.research)).map(t => t.name) : [
        ...CAPABILITIES.map((c) => toolName(c.name)),
        ...(options.main ? workbenchToolSpecs.map(spec => spec.name) : []),
      ];
    const memories = await this.modules.assistant.memories(owner),
      context_revision = createHash("sha256")
        .update(JSON.stringify(memories.map((m) => [m.id, m.revision])))
        .digest("hex");
    const again = this.ai.receipt(owner, input.request_id, fingerprint);
    if (again) {
      if (!again.matches) throw problem("ai.conflict", "CONFLICT");
      return this.owned(String(again.result), owner);
    }
    const s = NativeSession.parse({
      ...(options.attach && {foreground_version:2}),
      id,
      conversation,
      owner,
      runtime: runtime.actor,
      profile,
      connection,
      connection_auth: connectionView?.binding,
      binding: {
        profile: profile.id,
        purpose: "assistant",
        revision: 1,
        workdir: "managed-session",
        approval_policy: "on-request",
        reviewer: "user",
        sandbox: "workspace-write",
        command_network: false,
        tools: capabilities,
        timeout_seconds: 1800,
      },
      capabilities,
      context_revision,
      view: { state: "starting", models: [] },
      sequence: 0,
      created: time,
      updated: time,
      quarantined: false,
    });
    this.checkAccount(s);
    if (!this.online(s.runtime)) throw problem("native.runtime_offline", "CONFLICT");
    this.ai.db.transaction(() => {
      const current = this.modules.ai.get(owner, profile.id);
      if (current.profile.revision !== profile.revision || current.connection.revision !== connection.revision) {
        throw problem("ai.conflict", "CONFLICT");
      }
      if (!options.attach) this.modules.assistantStore.putConversation(
        AssistantConversation.parse({
          id: conversation,
          title: input.title ?? profile.name,
          owner,
          native_session: id,
          profile: profile.id,
          created: time,
          updated: time,
          revision: 1,
        }),
      );
      if (options.main) this.modules.assistantMain.bindMain(owner, conversation);
      if (options.attach) this.ai.addSegment(s);
      else this.ai.putSession(s);
      this.ai.putReceipt(owner, input.request_id, fingerprint, id);
    })();
    try { this.open(s); }
    catch (cause) { if (options.attach) this.retireSegment(s.id); throw cause; }
    return s;
  }
  readonly run = async (input: Parameters<NonNullable<AssistantContext["native"]>["run"]>[0],
    workbenchEvent?: (event: AssistantEvent) => void) => {
    let s = this.owned(input.conversation.native_session!, input.conversation.owner);
    if (input.foreground) {
      if (!isForegroundSession(s)) throw problem("native.rebuild_required");
      try { s = await this.checkForeground(s, input.conversation); }
      catch (cause) {
        if (cause instanceof HubError) throw new AssistantError("CONFLICT", cause.params);
        throw cause;
      }
    }
    // Keep the accepted turn pending while its Runtime drains and reconnects. Never send it twice.
    const waiting = this.hub.runtimes(new Date()).some(runtime => runtime.actor === s.runtime && runtimeDraining(runtime));
    while (waiting && (this.hub.runtimes(new Date()).some(runtime => runtime.actor === s.runtime && runtimeDraining(runtime)) ||
      !this.online(s.runtime) || ["starting", "offline"].includes(s.view.state))) {
      if (input.signal.aborted) return { text: "", status: "cancelled" as const };
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); input.signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, 500); input.signal.addEventListener("abort", done, { once: true });
      });
      s = this.owned(input.conversation.native_session!, input.conversation.owner);
    }
    const release = input.foreground ? this.hub.agentConcurrency.prioritize(s) : undefined;
    try {
      while (!this.hub.agentConcurrency.nativeAvailable(s, !!input.foreground)) {
        if (input.signal.aborted) return { text: "", status: "cancelled" as const };
        await Bun.sleep(500);
        s = this.owned(input.conversation.native_session!, input.conversation.owner);
      }
    } finally { release?.(); }
    if (input.signal.aborted) return { text: "", status: "cancelled" as const };
    this.validate(input.conversation, input.request);
    if (input.foreground && (this.selection(s.owner).session !== s.id || !this.sockets.get(s.runtime)?.foreground))
      throw problem("native.rebuild_required","CONFLICT");
    const context_revision = createHash("sha256")
      .update(JSON.stringify(input.memories.map((m) => [m.id, m.revision])))
      .digest("hex");
    if (context_revision !== s.context_revision) {
      this.ai.invalidate(s.id);
      s.view = { ...s.view, state: "failed", error: "native.context_expired" };
      this.put(s);
      throw problem("native.context_expired", "CONFLICT");
    }
    const p = this.ai.profile(s.profile.id)!;
    const selectedModel =
      input.request.model ?? (p.model === "default" ? (s.view.default_model ?? "default") : p.model);
    const selectedEffort =
      input.request.effort === "default"
        ? s.view.models.find((m) => m.id === selectedModel)?.default_effort
        : (input.request.effort ?? p.effort);
    const command = randomUUID();
    const packet: NativeRuntimeCommand = {
      type: "turn",
      command,
      session: s.id,
      turn: input.turn.id,
      profile_revision: p.revision,
      message: input.foreground?.input.messages.at(-1)?.content ?? input.request.message,
      model: selectedModel,
      effort: selectedEffort,
      context: input.foreground
        ? JSON.stringify(input.foreground.input.messages.slice(0, -1).map(({role, content}) => ({role, content})))
        : input.memories.map((m) => m.content).join("\n"),
      context_revision,
    };
    const result = new Promise<{
      text: string;
      status: "done" | "failed" | "unknown" | "cancelled";
      error?: string;
    }>((resolve) => this.active.set(s.id, {
      command, turn: input.turn.id, event: input.event, workbenchEvent, foreground: input.foreground, signal: input.signal, returnedTools: new Map(), resolve,
    }));
    const abort = () => {
      void this.interrupt(s.id, !!input.foreground);
    };
    input.signal.addEventListener("abort", abort, { once: true });
    try {
      this.ai.delivery(s.id, input.turn.id, command, packet);
      this.ai.deliveryState(input.turn.id, "sent");
      s.view = { ...s.view, state: "running" };
      this.put(s);
      this.send(s.runtime, packet);
      return await result;
    } catch {
      s.quarantined = true;
      s.view = { ...s.view, state: "unknown", error: "native.unknown" };
      this.put(s);
      this.complete(s.id, "unknown", "", "native.unknown");
      return await result;
    } finally {
      input.signal.removeEventListener("abort", abort);
    }
  };
  async interrupt(id: string, confirmedStop = false) {
    const s = this.ai.session(id);
    if (!s) return;
    const uncertain = this.active.has(id) || ["running", "awaiting_approval"].includes(s.view.state);
    const active = this.active.get(id);
    if (confirmedStop && !uncertain) return;
    if (confirmedStop && active && this.sockets.get(s.runtime)?.connectionAuth) {
      if (active.stopping) return;
      active.stopping = setTimeout(() => void this.interrupt(id), 15000);
      try {
        this.send(s.runtime, { type: "action", command: randomUUID(), session: id, input: { action: "interrupt", confirmed: true } });
        return;
      } catch { /* Fall back to an unconfirmed stop. */ }
    }
    if (uncertain) {
      s.quarantined = true;
      s.view = { ...s.view, state: "unknown", approval: undefined, error: "native.unknown" };
      this.ai.invalidate(id);
      this.put(s);
    }
    try {
      this.send(s.runtime, { type: "action", command: randomUUID(), session: id, input: { action: "interrupt" } });
    } catch {
      /* The frozen state does not depend on receiving an interruption acknowledgment. */
    }
    if (uncertain) this.complete(id, "unknown", "", "native.unknown");
  }
  async action(id: string, owner: string, raw: unknown) {
    const a = NativeAction.parse(raw),
      s = this.owned(id, owner);
    if (
      a.action === "approval" &&
      (!s.view.approval ||
        s.view.approval.id !== a.approval ||
        s.view.approval.instance !== a.instance ||
        Date.parse(s.view.approval.expires) < Date.now() ||
        s.quarantined)
    )
      throw problem("native.approval_expired", "CONFLICT");
    if (a.action === "interrupt") {
      await this.interrupt(id, true);
      return this.ai.session(id)!;
    }
    if (a.action === "resolve") {
      if (!s.quarantined || !a.processes_stopped) throw problem("native.not_stopped", "CONFLICT");
      this.hub.audit(
        { actor: this.hub.actors().find((a) => a.id === owner)!, label: "native-review" },
        JSON.stringify({ session: id, ...a }),
        "allow",
        undefined,
        "applied",
      );
      for (const delivery of this.ai.deliveries(s.id)) {
        if (delivery.state === "sent") this.ai.deliveryState(delivery.turn, "completed");
      }
      s.quarantined = false;
      s.view = { ...s.view, state: "closed", error: undefined };
      this.put(s);
      this.send(s.runtime, { type: "action", command: randomUUID(), session: id, input: a });
      return s;
    }
    if (s.quarantined && a.action !== "close") throw problem("native.unknown", "CONFLICT");
    if (a.action === "resume") {
      if (!["offline", "failed"].includes(s.view.state)) throw problem("native.not_ready", "CONFLICT");
      if (!this.online(s.runtime)) throw problem("native.runtime_offline", "CONFLICT");
      if (["native.state_lost", "native.context_expired"].includes(s.view.error ?? "")) throw problem(s.view.error, "CONFLICT");
      this.current(s);
      if (s.connection_auth) {
        await this.authCommand(s.connection, "status");
        this.checkAccount(s);
      }
      s.view = { ...s.view, state: "recovering" };
      this.put(s);
      this.open(s);
    } else {
      if (a.action === "approval") {
        s.view = { ...s.view, state: "running", approval: undefined };
        this.put(s);
      }
      if (a.action === "close") this.ai.invalidate(id);
      this.send(s.runtime, { type: "action", command: randomUUID(), session: id, input: a });
    }
    return s;
  }
  async handle(request: Request, identity: Identity) {
    if (identity.actor.role !== "human") throw problem("native.forbidden", "FORBIDDEN");
    const path = new URL(request.url).pathname,
      owner = identity.actor.id;
    if (path === "/v2/ai/foreground" && ["GET", "PUT"].includes(request.method)) {
      const value = request.method === "GET" ? this.foreground(owner) : await this.setForeground(owner, await request.json());
      return Response.json(value, { headers: { "Cache-Control": "no-store" } });
    }
    if (path === "/v2/ai/decision-binding" && (request.method === "GET" || request.method === "PUT")) {
      const gate = this.modules.ai.decisionGate;
      const binding = request.method === "GET" ? gate.binding(owner) :
        gate.update(owner, await request.json().catch(() => undefined));
      return Response.json(binding, { headers: { "Cache-Control": "no-store" } });
    }
    if (path === "/v2/ai/assistant-binding" && (request.method === "GET" || request.method === "PUT")) {
      const defaults = this.modules.ai.assistantDefault;
      const binding = request.method === "GET" ? defaults.binding(owner) :
        defaults.update(owner, await request.json().catch(() => undefined));
      return Response.json(binding, { headers: { "Cache-Control": "no-store" } });
    }
    if (path === "/v2/ai/concurrency" && (request.method === "GET" || request.method === "PUT")) {
      const policy = this.hub.agentConcurrency;
      const value = request.method === "GET" ? policy.view(owner) : policy.update(owner, await request.json().catch(() => undefined));
      return Response.json(value, { headers: { "Cache-Control": "no-store" } });
    }
    if (path === "/v2/ai/config" && request.method === "GET")
      return Response.json(AIConfiguration.parse(this.modules.ai.list(owner)));
    if (path === "/v2/ai/runtimes" && request.method === "GET")
      return Response.json(
        this.hub
          .runtimes(new Date())
          .map((r) => ({
            actor: r.actor,
            name: r.registration.name,
            online: this.online(r.actor),
            isolation: this.sockets.get(r.actor)?.isolation ?? "unsupported",
          })),
      );
    const auth = /^\/v2\/ai\/connections\/(aic_[0-9A-HJKMNP-TV-Z]{26})\/auth$/.exec(path);
    if (auth && ["GET", "POST"].includes(request.method)) {
      const connection = this.ai.connection(auth[1]!);
      if (!connection || connection.owner !== owner || connection.kind !== "codex-account")
        throw problem("native.session_missing", "NOT_FOUND");
      const view = request.method === "GET" ? await this.authCommand(connection, "status")
        : await this.changeAuth(connection, NativeConnectionAction.parse(await request.json()));
      return Response.json(view, { headers: { "Cache-Control": "no-store" } });
    }
    const connection = /^\/v2\/ai\/connections(?:\/(aic_[0-9A-HJKMNP-TV-Z]{26}))?$/.exec(path);
    if (connection && ["POST", "PUT"].includes(request.method)) {
      const body: unknown = await request.json();
      return this.modules.speech.configurationWrite(async () => Response.json(this.modules.ai.connection(owner, body, connection[1])));
    }
    const profile = /^\/v2\/ai\/profiles(?:\/(aip_[0-9A-HJKMNP-TV-Z]{26}))?$/.exec(path);
    if (profile && ["POST", "PUT"].includes(request.method)) {
      const body: unknown = await request.json();
      return this.modules.speech.configurationWrite(async () => Response.json(this.modules.ai.profile(owner, body, profile[1])));
    }
    const deleted = connection?.[1] ?? profile?.[1];
    if (request.method === "DELETE" && deleted) {
      const body: unknown = await request.json().catch(() => undefined);
      return this.modules.speech.configurationWrite(async () => Response.json(await this.modules.ai.remove(
        owner, connection ? "connection" : "profile", deleted, body, value => this.modules.speech.cleanConnection(value),
      )));
    }
    if (path === "/v2/assistant/native-sessions") {
      if (request.method === "POST") return Response.json(await this.create(owner, await request.json()));
      if (request.method === "GET")
        return Response.json(
          this.ai
            .sessions(owner)
            .filter(
              (s) =>
                !(
                  !this.modules.assistantStore.conversation(s.conversation) ||
                  this.modules.assistantStore.trash(s.conversation)
                ),
            ),
        );
    }
    const match = /^\/v2\/assistant\/native-sessions\/(ais_[0-9A-HJKMNP-TV-Z]{26})(?:\/(actions|events))?$/.exec(path);
    if (match) {
      const s = this.owned(match[1]!, owner);
      if (request.method === "POST" && match[2] === "actions")
        return Response.json(await this.action(s.id, owner, await request.json()));
      if (request.method === "GET")
        return Response.json(
          match[2] === "events" ? this.ai.events(s.id, Number(new URL(request.url).searchParams.get("after") ?? 0)) : this.sessionView(s),
        );
    }
    throw problem("native.session_missing", "NOT_FOUND");
  }
  private async changeAuth(connection: AIConnection, input: NativeConnectionAction) {
    const key = `connection-auth:${connection.id}:${input.request_id}`;
    const receipt = this.ai.receipt(connection.owner, key, input.action);
    if (receipt && !receipt.matches) throw problem("ai.conflict", "CONFLICT");
    if (receipt) return this.authCommand(connection, "status");
    if (this.authChanges.has(connection.id) || this.ai.sessions(connection.owner).some(s =>
      s.connection.id === connection.id && (s.quarantined || this.modules.assistantStore.turns(s.conversation).some(t => t.status === "running"))))
      throw problem("native.connection_busy", "CONFLICT");
    this.authChanges.add(connection.id);
    this.usage.suspendCodex(connection.id);
    if (input.action === "logout" || input.action === "login") {
      const runtime = this.hub.runtimes(new Date()).find(device => device.registration.name === connection.host);
      this.hub.db.transaction(() => {
        this.hub.jobActivity.revokeAccounts(connection.id);
        if (runtime) this.usage.observeCodex(connection, runtime.actor);
      })();
    }
    try {
      this.ai.putReceipt(connection.owner, key, input.action, true);
      const view = await this.authCommand(connection, input.action);
      if (view.state === "signed_out" || view.state === "authorizing") {
        for (const s of this.ai.sessions(connection.owner)) {
          if (s.connection.id !== connection.id || !s.connection_auth || ["closed", "offline"].includes(s.view.state)) continue;
          this.ai.invalidate(s.id);
          this.send(s.runtime, { type: "action", command: randomUUID(), session: s.id, input: { action: "idle" } });
        }
      }
      return view;
    } finally { this.authChanges.delete(connection.id); }
  }
  async mcpHandle(request: Request) {
    const id = /^\/v2\/native-mcp\/(ais_[0-9A-HJKMNP-TV-Z]{26})\/(tools|call)$/.exec(new URL(request.url).pathname);
    if (!id) throw problem("native.forbidden", "FORBIDDEN");
    const s = this.ai.session(id[1]!),
      meta = this.ai.token(id[1]!);
    const supplied = /^Bearer (native_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const digest = createHash("sha256")
      .update(supplied ?? "")
      .digest();
    const expected = meta?.token_hash ? Buffer.from(meta.token_hash, "hex") : Buffer.alloc(32);
    if (
      !s ||
      !meta?.agent ||
      !supplied ||
      !timingSafeEqual(expected, digest) ||
      s.quarantined ||
      s.view.state === "closed" ||
      this.modules.assistantStore.trash(s.conversation) ||
      !this.online(s.runtime)
    )
      throw problem("native.forbidden", "FORBIDDEN");
    const segment = isForegroundSession(s);
    const defs = CAPABILITIES.filter((c) => s.capabilities.includes(toolName(c.name)));
    const workbench = this.modules.assistantMain.isMain(s.owner, s.conversation)
      ? workbenchToolSpecs.filter(spec => s.capabilities.includes(spec.name)) : [];
    if (id[2] === "tools" && request.method === "GET")
      return Response.json({
        tools: [
          ...(segment ? (piSpecs.every(spec=>s.capabilities.includes(spec.name)) ? piSpecs : foregroundSpecs(s.capabilities.includes("research__coordinate"))).map(spec => ({ name: spec.name, description: spec.description, inputSchema: spec.input_schema })) : []),
          ...defs.map((c) => ({
            name: toolName(c.name),
            description: assistantToolDescription(c),
            inputSchema: c.args.toJSONSchema(),
          })),
          ...workbench.map(spec => ({ name: spec.name, description: spec.description, inputSchema: spec.input_schema })),
        ],
      });
    if (id[2] !== "call" || request.method !== "POST") throw problem("native.forbidden", "FORBIDDEN");
    const input = NativeMCPRequest.parse({ ...((await request.json()) as object), session: s.id }),
      def = defs.find((c) => toolName(c.name) === input.tool),
      action = workbench.find(spec => spec.name === input.tool),
      active = this.active.get(s.id);
    const foreground = active?.foreground;
    if (segment && (!foreground || !s.capabilities.includes(input.tool) || active?.stopping || active?.signal.aborted ||
        this.selection(s.owner).session !== s.id || this.ai.token(s.id)?.token_hash !== meta.token_hash))
      throw problem("native.forbidden", "FORBIDDEN");
    const compiled = foreground?.resolve?.(input.tool,input.args);
    const invocation = input.tool === "tools__invoke";
    const args = compiled ? compiled.args : invocation ? input.args.args ?? {} : input.args;
    if (!args || typeof args !== "object" || Array.isArray(args)) throw problem("ai.invalid");
    const tool = foreground?.tools.find(t => t.spec.name !== "tools__invoke" &&
      t.spec.name === (compiled?.name ?? (invocation ? input.args.name : input.tool)));
    const name = tool?.spec.name ?? def?.name ?? action?.name;
    const write = tool?.effect === "write" || def?.kind === "write";
    if (
      !name ||
      !active ||
      (write && this.ai.sessions(s.owner).some((v) => v.quarantined)) ||
      !["running", "awaiting_approval"].includes(s.view.state)
    )
      throw problem("native.forbidden", "FORBIDDEN");
    const aiNote = def && (isAiNoteCapability(def.name) || def.name === "knowledge.note.update");
    const conversation = aiNote ? this.modules.resources.conversationSource(s.owner, active.turn) : undefined;
    if (aiNote && !conversation) throw problem("native.forbidden", "FORBIDDEN");
    const old = this.ai.db
      .query<
        {
          name: string;
          args: string;
          turn: string;
          status: string;
          result: string | null;
        },
        [string, string]
      >("SELECT name,args,turn,status,result FROM native_operations WHERE session=? AND request=?")
      .get(s.id, input.request_id);
    if (old) {
      if (old.name !== name || old.args !== JSON.stringify(input.args) || ((action || segment) && old.turn !== active.turn)) throw problem("ai.conflict", "CONFLICT");
      if (old.status === "done") return Response.json({ result: JSON.parse(old.result!) });
      throw problem("native.unknown", "CONFLICT");
    }
    // A new MCP request ID must not restart an identical, deterministically failed lookup.
    // A write can make a missing note available, so it invalidates this turn-local cache.
    const lookup = foreground && tool?.effect === "read" && tool.capability?.startsWith("knowledge.")
      ? JSON.stringify([name, args]) : undefined;
    const previousFailure = lookup && active.failedLookups?.get(lookup);
    if (previousFailure) return Response.json({ result: {
      error: previousFailure, hint: "Already checked this reference. Do not retry. Use a verified shared note ID or report the missing source.",
    } });
    this.ai.db
      .query("INSERT INTO native_operations VALUES(?,?,?,?,?,'running',NULL)")
      .run(s.id, input.request_id, active.turn, name, JSON.stringify(input.args));
    const actor = this.hub.actors().find((a) => a.id === meta.agent && a.role === "agent");
    if (!actor) throw problem("native.forbidden", "FORBIDDEN");
    const callId = newId("tool", new Date(), randomBytes);
    let call = AssistantToolCall.parse({
      id: callId,
      turn: active.turn,
      name: tool?.spec.name ?? input.tool,
      args: tool?.transient || tool?.ownerPrivate ? {} : args,
      ...(tool?.ownerPrivate ? { private_read: true } : {}),
      status: "running",
      capability: tool?.capability ?? def?.name,
      created: new Date().toISOString(),
    });
    this.modules.assistantStore.putCall(call);
    try {
      const identity = { actor, label: `native-${s.id}` };
      if (foreground && tool) active.event({ type: "tool", turn: active.turn, tool: call });
      const execute = async () => {
        if (!foreground || !tool || foreground.actor !== this.hub.assistantActor().id)
          throw problem("native.forbidden", "FORBIDDEN");
        const context: Parameters<typeof tool.execute>[1] = {
          actor: foreground.actor, owner: s.owner, request: callId, signal: active.signal,
          record: metadata => { call = { ...call, ...metadata }; this.modules.assistantStore.putCall(call); },
        };
        const values = args as Record<string, unknown>;
        const result = await this.modules.research.actions.execute(active.turn, "fast", callId, tool, values,
          () => tool.execute(values, context));
        // Native owner reads retain their audit marker.
        return { result: (await foreground.readRecall(callId)) ?? result, change: call.change };
      };
      const outcome = foreground ? await execute() : def
        ? await this.modules.capabilities.execute(def.name, input.args, identity, input.request_id, { conversation })
        : { result: await this.modules.workbench.execute(name, input.args, {
          owner: s.owner, conversation: s.conversation, turn: active.turn, tool: callId, identity,
          returnedTools: active.returnedTools,
          active: () => this.active.get(s.id) === active && !active.stopping,
          emit: active.workbenchEvent,
        }) };
      if (write) active.failedLookups?.clear();
      const payload = JSON.stringify(outcome.result ?? null);
      const content = tool?.ownerPrivate || tool?.transient || name === "history__recall" ? '{"transient":true}' : payload;
      const result = JSON.parse(content);
      this.ai.db.transaction(() => {
        this.ai.db
          .query("UPDATE native_operations SET status='done',result=? WHERE session=? AND request=?")
          .run(content, s.id, input.request_id);
        call = { ...call, status: "succeeded", result, change: outcome.change, finished: new Date().toISOString() };
        this.modules.assistantStore.putCall(call);
        this.modules.assistantStore.putMessage(
          AssistantMessage.parse({
            id: newId("amsg", new Date(), randomBytes),
            conversation: s.conversation,
            turn: active.turn,
            role: "tool",
            tool_call: callId,
            content,
            created: new Date().toISOString(),
          }),
        );
      })();
      if (foreground) active.event({ type: "tool", turn: active.turn, tool: call });
      const response = Response.json({ result: JSON.parse(payload) });
      if (active.workbenchEvent) {
        const cards = workbenchSearchCards(result);
        if (cards.length) active.returnedTools.set(callId, JSON.stringify(cards));
      }
      return response;
    } catch (e) {
      const rejected = (e instanceof HubError || e instanceof CoreError) &&
        ["FORBIDDEN", "INVALID", "NOT_FOUND", "CONFLICT"].includes(e.code);
      const failure = e instanceof ToolInputError ? "invalid_input" : rejected ? e.params.key
        : e instanceof CoreError && !write ? e.code : "native.tool_failed";
      const known = e instanceof ToolInputError || (foreground && !write) || rejected;
      this.ai.db
        .query("UPDATE native_operations SET status=? WHERE session=? AND request=?")
        .run(known ? "failed" : "unknown", s.id, input.request_id);
      call = { ...call, status: known ? "failed" : "unknown", error: failure, finished: new Date().toISOString() };
      this.modules.assistantStore.putCall(call);
      if (foreground) active.event({ type: "tool", turn: active.turn, tool: call });
      if (lookup && (failure === "NOTE_NOT_FOUND" || failure === "AMBIGUOUS_REFERENCE"))
        (active.failedLookups ??= new Map()).set(lookup, failure);
      if (foreground && !known && write) {
        // Keep the failed call and its idempotency key. No automatic repeat,
        // and no need to tear down an otherwise healthy Codex connection.
        return Response.json({result:{error:"native.write_uncertain", tool:name,
          hint:"Outcome unconfirmed. Never repeat this write. Inspect the target with a read and tell the user what is known. Other work may continue."}});
      }
      if (!known && write) {
        const current = this.ai.session(s.id)!;
        current.quarantined = true;
        current.view = { ...current.view, state: "unknown", error: "native.unknown" };
        this.put(current);
        this.ai.invalidate(s.id);
        await this.interrupt(s.id);
      }
      if (foreground && known) {
        const hint = failure === "native.write_uncertain"
          ? "This write is awaiting verification. Read current state instead of repeating it."
          : failure === "work.hand_other_round"
          ? "A different round is active. No handoff occurred. To stop delegated work at the owner’s request use exec task pause with that exact job ID. A comment does not stop it."
          : failure === "editing.paper_selection"
          ? "No import submitted. Ask for the exact URL if the cited recommendation is unavailable. Do not repeat the same call."
          : failure === "NOTE_NOT_FOUND" || failure === "AMBIGUOUS_REFERENCE"
            ? "No unique visible match. Search shared notes and use the returned note ID. Do not try more title variants."
            : failure === "native.forbidden" || failure === "server.request_not_authorized"
              ? "Access denied. Stop retrying this operation." : undefined;
        return Response.json({ result: { error: e instanceof ToolInputError ? e.problem : failure, hint } });
      }
      if (known) throw action || aiNote || (def && isTaskProposalCapability(def.name)) ? e : problem("native.tool_failed", "FORBIDDEN");
      throw problem("native.unknown", "CONFLICT");
    }
  }
  beforePurge(conversation: string) {
    this.modules.research.cancelConversation(conversation);
    if (this.ai.sessions().some((s) => s.conversation === conversation && s.quarantined))
      throw problem("native.unknown", "CONFLICT");
  }
  cancelConversation(id: string) {
    const s = this.ai.sessions().find((s) => s.conversation === id && s.view.state !== "closed");
    if (!s) return;
    this.ai.invalidate(s.id);
    if (this.active.has(s.id) || ["running", "awaiting_approval"].includes(s.view.state)) void this.interrupt(s.id);
    else
      try {
        this.send(s.runtime, { type: "action", command: randomUUID(), session: s.id, input: { action: "close" } });
      } catch {}
  }

  async stop() {
    for (const s of this.ai.sessions()) if (this.active.has(s.id)) await this.interrupt(s.id);
    const links = [...this.sockets.values()];
    this.sockets.clear();
    for (const c of links) c.ws.terminate();
    for (const pending of this.usagePending.values()) pending.finish({ status: "offline" });
    for (const pending of this.claudePending.values()) pending.finish({ status: "offline" });
    for (const pending of this.antigravityPending.values()) pending.finish({ status: "offline" });
    await this.usage.stop();
    for (const [id] of this.active) this.complete(id, "unknown", "", "native.unknown");
    await Bun.sleep(0);
  }
}
import { runtimeDraining } from "@lumio/execution";
