import { NativeProcessScope } from "./process-scope.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { NativeError } from "./isolation.ts";
/** Bounded external protocol decoding. Only allowlisted fields leave this adapter. */
export type Wire = Record<string, any>;
const LINE_LIMIT = 4 * 1024 * 1024; // Preserve the existing UTF-16 limit for non-ASCII replies.
const QUEUED_BYTES = 8 * 1024 * 1024;
type Pending = {
  resolve: (v: Wire) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  sent: boolean;
};
type Frame = { data: string; bytes: number; request?: number };

export class NativeRpc {
  readonly child: ChildProcessWithoutNullStreams;
  private scope?: NativeProcessScope;
  private serial = 0;
  private pending = new Map<number, Pending>();
  private queue: Frame[] = [];
  private queuedBytes = 0;
  private blocked = false;
  private writable = true;
  private closed = false;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private partial = "";
  private stopping?: Promise<boolean>;
  onEvent?: (method: string, params: Wire) => void;
  onRequest?: (method: string, id: string | number, params: Wire) => void;
  onExit?: () => void;

  constructor(argv: string[], cwd: string, env: NodeJS.ProcessEnv, detached = true) {
    this.child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached,
      shell: false,
    });
    this.child.stderr.on("data", () => {});
    if (detached && this.child.pid) this.scope = new NativeProcessScope(this.child.pid);
    this.child.stdin.on("drain", () => {
      this.blocked = false;
      this.flush();
    });
    this.child.stdin.on("error", () => this.drainOutput());
    const out = this.child.stdout;
    out.setEncoding("utf8");
    out.on("data", (data: string) => this.read(data));
    out.once("end", () => {
      if (this.partial && !this.closed) this.receive(this.partial);
      this.finish();
    });
    out.once("error", () => this.finish());
    out.once("close", () => this.finish());
    this.child.once("error", () => this.finish());
    this.child.once("exit", () => this.drainOutput());
  }

  // A descendant may still have the output pipe open after the parent exits.
  // Stop accepting writes immediately, but give final replies a bounded chance.
  private drainOutput() {
    if (this.closed || this.drainTimer) return;
    this.stopWrites();
    this.drainTimer = setTimeout(() => {
      this.finish();
      this.child.stdout.destroy();
    }, 1000);
  }

  private stopWrites() {
    this.writable = false;
    this.queue = [];
    this.queuedBytes = 0;
    for (const [id, p] of this.pending) if (!p.sent) this.expire(id);
  }

  private finish() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.drainTimer);
    this.stopWrites();
    this.partial = "";
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new NativeError("native.disconnected"));
    }
    this.pending.clear();
    this.onExit?.();
  }

  private read(data: string) {
    let start = 0;
    while (!this.closed && start < data.length) {
      const nl = data.indexOf("\n", start);
      const end = nl < 0 ? data.length : nl;
      this.partial += data.slice(start, end);
      if (
        this.partial.length > LINE_LIMIT &&
        !(this.partial.length === LINE_LIMIT + 1 && this.partial.endsWith("\r"))
      ) {
        this.child.kill();
        this.finish();
        return;
      }
      if (nl < 0) return;
      this.receive(this.partial);
      this.partial = "";
      start = nl + 1;
    }
  }

  private receive(line: string) {
    let m: Wire;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    if (typeof m.method === "string") {
      try {
        if (m.id !== undefined) {
          if (this.writable) this.onRequest?.(m.method, m.id, m.params ?? {});
        } else this.onEvent?.(m.method, m.params ?? {});
      } catch {
        // A failed reply must retire this channel without crashing other work.
        this.finish();
      }
      return;
    }
    const p = this.pending.get(m.id);
    if (!p?.sent) return;
    clearTimeout(p.timer);
    this.pending.delete(m.id);
    m.error ? p.reject(new NativeError("native.rpc_failed")) : p.resolve(m.result ?? {});
  }

  private expire(id: number) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (!p.sent) {
      const index = this.queue.findIndex((frame) => frame.request === id);
      if (index !== -1) this.queuedBytes -= this.queue.splice(index, 1)[0]!.bytes;
    }
    p.reject(new NativeError(p.sent ? "native.timeout" : "native.not_sent"));
  }

  private flush() {
    while (this.writable && !this.blocked && this.queue.length) {
      const frame = this.queue.shift()!;
      this.queuedBytes -= frame.bytes;
      if (frame.request !== undefined) {
        const p = this.pending.get(frame.request);
        if (!p) continue;
        if (performance.now() >= p.deadline) {
          this.expire(frame.request);
          continue;
        }
        // Once handed to stdin, even a write error cannot prove non-delivery.
        p.sent = true;
      }
      try {
        this.blocked = !this.child.stdin.write(frame.data);
      } catch {
        this.drainOutput();
        return;
      }
    }
  }

  private enqueue(message: Wire, request?: number) {
    const data = JSON.stringify(message) + "\n";
    const bytes = Buffer.byteLength(data);
    if (
      !this.writable ||
      this.child.stdin.destroyed ||
      this.queue.length >= 1024 ||
      this.queuedBytes + bytes > QUEUED_BYTES
    )
      throw new NativeError("native.not_sent");
    this.queuedBytes += bytes;
    this.queue.push({ data, bytes, request });
    this.flush();
  }

  send(message: Wire) {
    // Notifications and replies have no pending promise. Never silently drop one
    // on a live connection, since this could strand a tool or approval.
    try {
      this.enqueue(message);
    } catch {
      this.drainOutput();
      throw new NativeError("native.disconnected");
    }
  }

  request(method: string, params: Wire = {}, timeout = 45000): Promise<Wire> {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.expire(id), timeout);
      this.pending.set(id, { resolve, reject, timer, deadline: performance.now() + timeout, sent: false });
      try {
        this.enqueue({ id, method, params }, id);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  answer(id: string | number, result: Wire) {
    this.send({ id, result });
  }
  reject(id: string | number) {
    if (this.writable && !this.child.stdin.destroyed)
      this.send({ id, error: { code: -32000, message: "Connection authorization required" } });
  }
  async initialize() {
    await this.request("initialize", {
      clientInfo: { name: "lumio", title: "Lumio Assistant", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized", params: {} });
  }
  stop(): Promise<boolean> {
    return (this.stopping ??= this.terminate());
  }
  private async terminate(): Promise<boolean> {
    this.stopWrites();
    if (this.scope) return this.scope.stop();
    if (this.child.exitCode !== null || this.child.signalCode !== null) return true;
    const exited = new Promise<boolean>((resolve) => this.child.once("close", () => resolve(true)));
    this.child.kill();
    const timer = AbortSignal.timeout(3000);
    return Promise.race([
      exited,
      new Promise<boolean>((resolve) =>
        timer.addEventListener("abort", () => resolve(false), { once: true }),
      ),
    ]);
  }
}
