import { createHash } from "node:crypto";
import { ReadingCommand, ReadingFeed, ReadingUpdate, type ReadingReceipt } from "@lumio/schema";
import type { HubStore } from "./store.ts";
import { HubError } from "./errors.ts";

const invalid = () => new HubError("INVALID", { key: "explorations.invalid", args: [] });
type Preference = { native: string | null; subscribed: number; acknowledged: string | null };

/** Waiters are hints only. Rebuild the delivery from committed state even after losing a wakeup. */
export class ReadingDelivery {
  private waiters = new Map<string, Set<() => void>>();

  constructor(
    private hub: HubStore,
    private shutdown: AbortSignal,
    private now: () => Date,
  ) {
    hub.db.exec(`CREATE TABLE IF NOT EXISTS reading_continuity(
      job TEXT PRIMARY KEY REFERENCES assistant_readings(job) ON DELETE CASCADE,
      native TEXT, subscribed INTEGER NOT NULL DEFAULT 0, acknowledged TEXT)`);
  }

  register(job: string, notify: boolean, session?: string) {
    this.hub.db
      .query("INSERT INTO reading_continuity(job,subscribed,native) VALUES(?,?,?)")
      .run(job, Number(notify), session ?? null);
  }

  preference(job: string) {
    return this.hub.db.query<Preference, [string]>("SELECT * FROM reading_continuity WHERE job=?").get(job);
  }

  private update(item: ReadingReceipt, offline: Set<string>) {
    const pref = this.preference(item.job);
    const subscribed = !!pref?.subscribed;
    const decision = ["unknown", "failed", "waiting_for_human"].includes(item.status);
    const event =
      pref && (decision || (subscribed && item.status === "done")) ? item.job + ":" + item.status : undefined;
    const pending = item.workers?.filter((w) => ["queued", "assigned", "running"].includes(w.status)) ?? [];
    const targets = pending.length ? pending : [item];
    const waiting = !["queued", "assigned", "running"].includes(item.status)
      ? undefined
      : targets.some((t) => offline.has(t.runtime))
        ? "offline"
        : pending.length
          ? "dependency"
          : item.status === "queued"
            ? "capacity"
            : undefined;
    return ReadingUpdate.parse({
      ...item,
      subscribed,
      waiting,
      event: event === pref?.acknowledged ? undefined : event,
    });
  }

  private offline() {
    const now = this.now();
    return new Set(
      this.hub
        .runtimes(now)
        .filter((r) => !r.online || now.getTime() - Date.parse(r.last_seen) > 45000)
        .map((r) => r.registration.name),
    );
  }

  command(owner: string, raw: unknown, lookup: (job: string) => ReadingReceipt) {
    const parsed = ReadingCommand.safeParse(raw);
    if (!parsed.success) throw invalid();
    const cmd = parsed.data;
    const item = lookup(cmd.job);
    const offline = this.offline();
    if ("ack" in cmd) {
      if (this.update(item, offline).event !== cmd.ack && this.preference(cmd.job)?.acknowledged !== cmd.ack)
        throw invalid();
      this.hub.db.query("UPDATE reading_continuity SET acknowledged=? WHERE job=?").run(cmd.ack, cmd.job);
    } else {
      this.hub.db
        .query(
          `INSERT INTO reading_continuity(job,subscribed) VALUES(?,?)
        ON CONFLICT(job) DO UPDATE SET subscribed=excluded.subscribed`,
        )
        .run(cmd.job, Number(cmd.subscribed));
    }
    this.changed(owner);
    return this.update(item, offline);
  }

  changed(owner: string) {
    for (const wake of this.waiters.get(owner) ?? []) wake();
  }

  async feed(owner: string, revision: string | null, signal: AbortSignal, list: () => ReadingReceipt[]) {
    const snapshot = () => {
      const offline = this.offline();
      const items = list().map((item) => this.update(item, offline));
      const digest = createHash("sha256").update(JSON.stringify(items)).digest("hex");
      return ReadingFeed.parse({ revision: digest, items: digest === revision ? undefined : items });
    };
    const first = snapshot();
    if (first.items || signal.aborted || this.shutdown.aborted) return first;
    const group = this.waiters.get(owner) ?? new Set<() => void>();
    if (group.size >= 8) throw invalid();
    this.waiters.set(owner, group);
    const stop = AbortSignal.any([signal, this.shutdown]);
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        stop.removeEventListener("abort", wake);
        group.delete(wake);
        if (!group.size) this.waiters.delete(owner);
        resolve();
      };
      const timer = setTimeout(wake, 18000);
      group.add(wake);
      stop.addEventListener("abort", wake, { once: true });
    });
    return stop.aborted ? first : snapshot();
  }
}
