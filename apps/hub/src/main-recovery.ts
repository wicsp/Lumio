import { MainInput, AssistantChatRequest } from "@lumio/schema";

import type { HubStore } from "./store.ts";
import type { authorize } from "./authorize.ts";

type Services = {
  signal: AbortSignal;
  assistantStore: import("@lumio/storage").SqliteAssistantStore;
  assistantMain: import("./assistant-main.ts").AssistantMainConversations;
  native: import("./native-assistant.ts").NativeAssistant;
  assistantConfig: import("./assistant-config.ts").AssistantConfiguration;
  assistant: import("./workbench-assistant.ts").WorkbenchAssistant;
  notices: import("./notices.ts").Notices;
};

type Entry = {
  owner: string;
  conversation: string;
  request: string;
  input: string;
  revision: number;
  profile: string | null;
};

/** An opt-in accepted input survives closing the page. The assistant receipt remains the sole execution claim. */
export class MainRecovery {
  private active?: Promise<void>;
  constructor(
    private store: HubStore,
    private m: Services,
    private now: () => Date,
    private decide: typeof authorize,
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS main_recovery(
      owner TEXT NOT NULL,request TEXT NOT NULL,revision INTEGER NOT NULL,profile TEXT,due INTEGER NOT NULL,
      PRIMARY KEY(owner,request),
      FOREIGN KEY(owner,request) REFERENCES assistant_inputs(owner,request) ON DELETE CASCADE);
      CREATE TRIGGER IF NOT EXISTS main_claimed AFTER INSERT ON assistant_requests BEGIN
        DELETE FROM main_recovery WHERE owner=NEW.owner AND request=NEW.request;
      END;
      CREATE TRIGGER IF NOT EXISTS main_withdrawn AFTER UPDATE OF withdrawn ON assistant_inputs WHEN NEW.withdrawn=1 BEGIN
        DELETE FROM main_recovery WHERE owner=NEW.owner AND request=NEW.request;
      END;`);
  }
  arm(owner: string, request: string) {
    const binding = this.m.native.foreground(owner);
    this.store.db
      .query(
        `INSERT OR IGNORE INTO main_recovery(owner,request,revision,profile,due)
      SELECT owner,request,?,?,? FROM assistant_inputs i WHERE owner=? AND request=? AND withdrawn=0
      AND NOT EXISTS (SELECT 1 FROM assistant_requests r WHERE r.owner=i.owner AND r.request=i.request)`,
      )
      .run(binding.revision, binding.effective ?? null, this.now().getTime() + 5000, owner, request);
  }
  drain() {
    if (!this.active && !this.m.signal.aborted)
      this.active = this.process().finally(() => {
        this.active = undefined;
      });
    return this.active;
  }
  async stop() {
    await this.active?.catch(() => {});
  }
  private async process() {
    const now = this.now().getTime();
    const entry = this.store.db
      .query<Entry, [number]>(
        `SELECT i.owner,i.conversation,i.request,i.input,r.revision,r.profile
      FROM main_recovery r JOIN assistant_inputs i ON r.owner=i.owner AND r.request=i.request
      LEFT JOIN assistant_delivery d ON d.conversation=i.conversation AND d.seq=i.seq
      WHERE r.due<=? AND i.withdrawn=0 AND (d.state IS NULL OR d.state='next')
      AND NOT EXISTS(SELECT 1 FROM assistant_turns t WHERE t.conversation=i.conversation AND t.status='running')
      ORDER BY r.due,i.seq LIMIT 1`,
      )
      .get(now);
    if (!entry) return;
    const { owner, conversation, request } = entry;
    this.store.db.query("UPDATE main_recovery SET due=? WHERE owner=? AND request=?").run(now + 8000, owner, request);
    const m = this.m;
    await m.assistantConfig.refresh();
    const actor = this.store.actors().find((a) => a.id === owner && a.role === "human");
    if (
      !actor ||
      m.signal.aborted ||
      this.decide(actor, { operation: "assistant.chat" }).result !== "allow" ||
      !m.assistantMain.isMain(owner, conversation)
    )
      return;
    const b = m.native.foreground(owner);
    // Don't send offline drafts to a newly selected model, or skip a withdrawn/head input.
    if (
      b.revision !== entry.revision ||
      (b.effective ?? null) !== entry.profile ||
      !["ready", "default"].includes(b.state)
    )
      return;
    const record = m.assistantStore.inputs.command(
      owner,
      { action: "list", conversation, request_id: request },
      this.now().toISOString(),
    ).items[0];
    if (record?.status !== "waiting" || record.uploaded.length !== record.attachments) return;
    const { message, focus, reply_to } = MainInput.parse(JSON.parse(entry.input));
    const data = AssistantChatRequest.parse({
      request_id: request,
      conversation,
      message,
      focus,
      reply_to,
      keep_running: true,
      workbench_receipts: true,
    });
    const signal = AbortSignal.any([m.signal, AbortSignal.timeout(b.session ? 1800000 : 120000)]);
    await m.notices.duringChat(() => m.assistant.chat(data, owner, { signal }));
  }
}
