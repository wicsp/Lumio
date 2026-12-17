import type { Database } from "bun:sqlite";
import { InputDelivery, type DeliveryState, type MainInput } from "@lumio/schema";
import { AssistantError } from "@lumio/assistant";

type Lane = "fast" | "research" | "after";
// A manually routed input occupies a queue slot. Automatic routes are additional
// consumers of an ordinary turn. They must never hold or resume the input queue.
const allRoutes = "(SELECT * FROM assistant_delivery UNION ALL SELECT * FROM assistant_follow)";
const held = "d.state IS NOT NULL AND d.state<>'next'";
export const routable = "(" + held + ")";
export const deliveryJoin = " LEFT JOIN assistant_delivery d ON d.conversation=i.conversation AND d.seq=i.seq ";
export class Deliveries {
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_delivery(
      conversation TEXT NOT NULL,seq INTEGER NOT NULL,target TEXT NOT NULL REFERENCES assistant_turns(id) ON DELETE CASCADE,
      lane TEXT NOT NULL, job TEXT,state TEXT NOT NULL,
      PRIMARY KEY(conversation,seq),
      FOREIGN KEY(conversation,seq) REFERENCES assistant_inputs(conversation,seq) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS assistant_follow(
      conversation TEXT NOT NULL,seq INTEGER NOT NULL,target TEXT NOT NULL REFERENCES assistant_turns(id) ON DELETE CASCADE,
      lane TEXT NOT NULL, job TEXT NOT NULL,state TEXT NOT NULL,
      PRIMARY KEY(target,lane,seq),
      FOREIGN KEY(conversation,seq) REFERENCES assistant_inputs(conversation,seq) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS follow_pending ON assistant_follow(state,job);
      CREATE INDEX IF NOT EXISTS delivery_target ON assistant_delivery(target,lane,state,seq);
      CREATE INDEX IF NOT EXISTS delivery_pending ON assistant_delivery(state,job)`);
  }
  add(input: MainInput, seq: number, target: string, initial: DeliveryState) {
    const route = input.route!;
    if (!input.reply_to || input.reply_to.role !== "user" || input.attachments || !route)
      throw new AssistantError("INVALID", { key: "v2.invalid_assistant_request_parameters", args: [] });
    const state = initial === "pending" && input.message.length > 4000 ? "next" : initial;
    this.db
      .query("INSERT INTO assistant_delivery VALUES(?,?,?,?,?,?)")
      .run(input.conversation, seq, target, route.kind, route.kind === "fast" ? null : route.job, state);
  }
  follow(conversation: string, seq: number, target: string, job: string) {
    this.db.query(`INSERT OR IGNORE INTO assistant_follow VALUES(?,?,?,'research',?,'pending')`)
      .run(conversation, seq, target, job);
  }
  list(turn: string, lane?: Lane) {
    return this.db
      .query<{ seq: number; input: string; state: string; job:string }, [string, string | null, string | null]>(
        `SELECT d.seq,i.input,d.state,d.job FROM ${allRoutes} d JOIN assistant_inputs i
       ON i.conversation=d.conversation AND i.seq=d.seq WHERE d.target=? AND (? IS NULL OR d.lane=?) ORDER BY d.seq`,
      )
      .all(turn, lane ?? null, lane ?? null)
      .map((row) => {
        const input = JSON.parse(row.input) as MainInput;
        return InputDelivery.parse({
          seq: row.seq,
          request_id: input.request_id,
          route: input.route ?? {kind:"research", job:row.job},
          state: row.state,
          text: input.message,
        });
      });
  }
  progress(turn: string) {
    return this.db
      .query<
        { seq: number; state: string },
        [string]
      >(`SELECT seq,state FROM ${allRoutes} WHERE target=? ORDER BY seq`)
      .all(turn);
  }
  // The transport can lose an acknowledgement. Never reclaim a sent command.
  claim(turn: string, lane: Exclude<Lane, "after">) {
    return this.db.transaction(() => {
      const rows = this.list(turn, lane);
      if (rows.some((r) => r.state === "sent")) return;
      const item = rows.find((r) => r.state === "pending");
      if (!item) return;
      if (rows.filter((r) => r.state === "delivered" || r.state === "unknown").length >= 6) {
        this.end(turn, lane);
        return;
      }
      this.move(turn, lane, item.seq, "pending", "sent");
      return item;
    })();
  }
  move(turn: string, lane: Lane, seq: number, from: DeliveryState, to: DeliveryState) {
    return ["assistant_follow","assistant_delivery"].some(table =>
      this.db
        .query(`UPDATE ${table} SET state=? WHERE target=? AND lane=? AND seq=? AND state=?`)
        .run(to, turn, lane, seq, from).changes === 1
    );
  }
  end(turn: string, lane: Lane, cancelled = false) {
    for (const table of ["assistant_follow","assistant_delivery"]) this.db
      .query(
        `UPDATE ${table} SET state=CASE state WHEN 'sent' THEN 'unknown' ELSE ? END WHERE target=? AND lane=? AND state IN ('pending','sent')`,
      )
      .run(cancelled ? "cancelled" : "next", turn, lane);
  }
  reconcile(status: (job: string) => "active" | "done" | "failed") {
    const rows = this.db
      .query<{ target: string; lane: Lane; job: string | null; status: string }, []>(
        `SELECT DISTINCT d.target,d.lane,d.job,t.status FROM ${allRoutes} d JOIN assistant_turns t ON t.id=d.target
       WHERE d.state IN ('pending','sent','blocked')`,
      )
      .all();
    for (const r of rows) {
      if (r.lane === "fast") {
        if (r.status !== "running") this.end(r.target, r.lane, r.status === "cancelled");
        continue;
      }
      const phase = status(r.job!);
      if (phase === "active") continue;
      if (r.lane === "after")
        this.db
          .query("UPDATE assistant_delivery SET state=? WHERE job=? AND state='blocked'")
          .run(phase === "done" ? "next" : "cancelled", r.job);
      else this.end(r.target, r.lane, phase === "failed");
    }
  }
}
