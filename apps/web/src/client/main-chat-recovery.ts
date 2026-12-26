import { drafts } from "./drafts.ts";
import type { AssistantMessagePage } from "@lumio/schema";
import type { Client } from "./api.ts";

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

  constructor(private client: Pick<Client, "conversationMessages" | "stopAssistantChat">,
    private conversation: string,
    private display: (page: AssistantMessagePage, recovered: boolean) => void,
    private failure: (error: unknown) => void) {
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
    if (terminal) this.remember();
    else this.resume();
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

  resume = () => {
    if (this.closed || globalThis.document?.visibilityState === "hidden") return;
    this.invalidate();
    const generation = this.generation;
    void this.client.conversationMessages(this.conversation, { include_latest_turn: true }).then(page => {
      if (generation === this.generation) this.accept(page);
    }, () => {
      if (generation !== this.generation) return;
      // A pageshow/visibility probe has no user action to report. If a turn
      // is pending keep polling its receipt, without a popup on every retry.
      if (this.pending) this.later(4000);
    });
  };

  accept(page: AssistantMessagePage) {
    const turn = page.latest_turn;
    const matches = !!turn && turn.request_id === this.pending;
    // A foreground read can race the very first byte of a newly submitted request.
    if (this.stream && !matches) {
      this.later(1800);
      return;
    }
    const running = turn?.status === "running";
    if (running) {
      this.remember(turn.request_id);
      this.later(1800);
      if (this.stream) return;
    } else {
      this.stream?.abort();
      this.stream = undefined;
      this.remember();
    }
    const key = turn && turn.id + ":" + turn.status;
    if (!key || key !== this.last || matches && !running) this.display(page, matches || running);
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
