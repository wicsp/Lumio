import { drafts } from "./drafts.ts";
import { ApiClientError } from "@lumio/api-client";
import type { AssistantMessagePage, AssistantTurn } from "@lumio/schema";
import type { Client } from "./api.ts";

export type RecoveryState = "checking" | "waiting" | "unconfirmed" | "withdrawn";

// Keep protocol diagnostics out of user messages. Never log payloads, URLs or credentials.
export function streamInterrupted(error: unknown) {
  if (!(error instanceof ApiClientError) || !error.streamFailure) return false;
  if (error.streamFailure !== "aborted")
    console.warn("assistant.stream", { kind: error.streamFailure, status: error.status });
  return true;
}

// Structured pre-stream refusals cannot have started this attempt. An empty
// history page, a conflict, and a gateway failure are not such proof.
export function refusedBeforeStart(error: unknown) {
  return error instanceof ApiClientError && !error.streamFailure &&
    ([400, 401, 403, 404, 413, 422].includes(error.status ?? 0) ||
      (error.status === 503 && error.reason === "chat-not-admitted"));
}

type Reader = Pick<Client, "conversationMessages" | "stopAssistantChat"> &
  Partial<Pick<Client, "mainInputs" | "conversation">>;

/** The only persisted client state is a request ID. Recovery never resends chat input. */
export class MainChatRecovery {
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private closed = false;
  private readonly key: string;
  private readonly store = drafts();
  private pending?: string;
  private stream?: AbortController;
  private last?: string;
  private localResult?: string;
  private checking = false;
  private misses = 0;

  constructor(private client: Reader,
    private conversation: string,
    private display: (page: AssistantMessagePage, recovered: boolean, target?: AssistantTurn) => void,
    private failure: (error: unknown) => void,
    private state?: (state: RecoveryState, request: string) => void) {
    this.key = "lumio:pending-chat:" + conversation;
    this.pending = this.store.read<string>(this.key);
    globalThis.window?.addEventListener("online", this.resume);
    globalThis.window?.addEventListener("pageshow", this.resume);
    globalThis.document?.addEventListener?.("visibilitychange", this.resume);
  }

  get requestId() { return this.pending; }

  private remember(request?: string) {
    if (request) this.store.write(this.key, request);
    else if (this.store.read(this.key) === this.pending) this.store.remove(this.key);
    this.pending = request;
    this.misses = 0;
  }

  begin(request: string, stream: AbortController) {
    this.invalidate();
    this.stream = stream;
    this.remember(request);
  }

  finish(stream: AbortController, terminal: boolean) {
    if (this.closed || this.stream !== stream) return;
    this.invalidate();
    this.stream = undefined;
    if (terminal) {
      // The local stream already rendered tool cards that history cannot reconstruct.
      this.localResult = this.pending;
      this.remember();
    }
    else {
      if (this.pending) this.state?.("checking", this.pending);
      this.resume();
    }
  }

  /** Visible idle chat only. Inspect one row before loading a changed page.
   * A local stream, recovery or a newer foreground read always takes priority. */
  async checkLatest(visible: () => boolean) {
    const idle = () => !this.closed && !this.pending && !this.stream &&
      globalThis.document?.visibilityState !== "hidden" && visible();
    if (this.checking || !idle()) return;
    const generation = this.generation;
    this.checking = true;
    try {
      const { latest_turn: turn } = await this.client.conversationMessages(this.conversation,
        { limit: 1, include_latest_turn: true });
      if (!turn || turn.conversation !== this.conversation || generation !== this.generation || !idle() ||
        turn.request_id === this.localResult || turn.id + ":" + turn.status === this.last) return;
      const page = await this.client.conversationMessages(this.conversation, { include_latest_turn: true });
      if (generation !== this.generation || !idle() || page.latest_turn?.conversation !== this.conversation) return;
      this.accept(page);
    } catch { /* Keep the visible thread intact. The next foreground tick retries reads only. */ }
    finally { this.checking = false; }
  }

  async stop() {
    const request_id = this.pending;
    if (!request_id || this.closed) return;
    try {
      await this.client.stopAssistantChat({ conversation: this.conversation, request_id });
      if (this.pending === request_id) this.resume();
    } catch (error) {
      if (!this.closed && this.pending === request_id) this.failure(error);
    }
  }

  private invalidate() {
    this.generation++;
    clearTimeout(this.timer);
  }

  private later(delay: number) {
    this.timer = setTimeout(this.resume, delay);
  }

  private uncertain() {
    if (!this.pending || this.stream) return;
    // A missing row alone cannot prove non-delivery: the POST may still be in flight.
    if (++this.misses === 3) {
      this.last = undefined;
      this.state?.("unconfirmed", this.pending);
    }
    this.later(this.misses < 3 ? 4000 : 15000);
  }

  resume = () => {
    if (this.closed || globalThis.document?.visibilityState === "hidden") return;
    this.invalidate();
    const generation = this.generation;
    void this.read(generation).catch(() => {
      if (generation === this.generation) this.uncertain();
    });
  };

  private async read(generation: number) {
    const request_id = this.pending;
    let expected: string | undefined;
    if (request_id && !this.stream && this.client.mainInputs) {
      const page = await this.client.mainInputs({ action: "list", conversation: this.conversation, request_id });
      if (generation !== this.generation) return;
      const receipt = page.items.find(row => row.request_id === request_id);
      if (receipt?.status === "withdrawn") {
        this.remember();
        this.state?.("withdrawn", request_id);
        return;
      }
      if (receipt?.status === "waiting" || receipt?.status === "held") {
        this.misses = 0;
        this.last = undefined;
        this.state?.("waiting", request_id);
        this.later(2500);
        return;
      }
      expected = receipt?.turn;
    }
    const page = await this.client.conversationMessages(this.conversation, { include_latest_turn: true });
    if (generation !== this.generation) return;
    let target = page.latest_turn;
    if (request_id && target?.request_id !== request_id && !this.stream && this.client.conversation) {
      // Another tab advanced the conversation. Keep the visible history in order,
      // but resolve only our own turn. Classic clients have no inputs row.
      const history = await this.client.conversation(this.conversation);
      if (generation !== this.generation) return;
      target = history.turns.find(turn => turn.request_id === request_id);
    }
    if (!this.stream && request_id && (!target || (expected && target.id !== expected))) return this.uncertain();
    this.accept(page, target);
  }

  accept(page: AssistantMessagePage, target: AssistantTurn | undefined = page.latest_turn) {
    if (this.closed) return;
    const matches = !!target && target.request_id === this.pending && target.conversation === this.conversation;
    if (this.pending && !matches) {
      if (this.stream) this.later(1800);
      else this.uncertain();
      return;
    }
    const running = target?.status === "running";
    if (running) {
      this.remember(target.request_id);
      this.later(1800);
      if (this.stream) return;
    } else {
      this.stream?.abort();
      this.stream = undefined;
      this.remember();
    }
    const key = target && target.id + ":" + target.status;
    if (!key || key !== this.last || matches && !running) this.display(page, matches || running, target);
    this.last = key;
  }

  close() {
    this.closed = true;
    this.invalidate();
    globalThis.window?.removeEventListener("online", this.resume);
    globalThis.window?.removeEventListener("pageshow", this.resume);
    globalThis.document?.removeEventListener?.("visibilitychange", this.resume);
  }
}
