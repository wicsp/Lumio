import {Deliveries, deliveryJoin, routable} from "./deliveries.ts";
import type { Database } from "bun:sqlite";
import { AssistantError } from "@lumio/assistant";
import { AssistantChatRequest, MainInput, type MainInputCommand, MainInputPage } from "@lumio/schema";

function conflict(): never {
  throw new AssistantError("CONFLICT", { key: "index.request_id_was_used_for_a_different_operation", args: [] });
}

interface Row {
  delivery:import("@lumio/schema").DeliveryState|null;
  seq: number;
  input: string;
  accepted: string;
  uploaded: number;
  withdrawn: number;
  turn: string | null;
  status: string | null;
}

const joined = `FROM assistant_inputs i
  LEFT JOIN assistant_requests r ON r.owner=i.owner AND r.request=i.request
  LEFT JOIN assistant_turns t ON t.id=r.turn ${deliveryJoin}`;

/** The execution receipt is the only claim. A rollback leaves the head waiting. */
export class MainInputs {
  readonly deliveries:Deliveries;
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_inputs(
      owner TEXT NOT NULL, request TEXT NOT NULL,
      conversation TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, accepted TEXT NOT NULL, input TEXT NOT NULL CHECK(json_valid(input)),
      uploaded INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(owner, request), UNIQUE(conversation,seq))`);
    this.deliveries=new Deliveries(db);
  }

  highWater(conversation: string) {
    return this.db.query<{seq:number},[string]>("SELECT coalesce(max(seq),0) AS seq FROM assistant_inputs WHERE conversation=?").get(conversation)!.seq;
  }

  private find(owner: string, id: string) {
    return this.db
      .query<Row, [string, string]>(
        `SELECT i.*,r.turn,t.status,d.state AS delivery ${joined}
      WHERE i.owner=? AND i.request=?`,
      )
      .get(owner, id);
  }

  /** Called in the same transaction as main ownership validation. */
  command(owner: string, cmd: MainInputCommand, now: string, route?:(value:MainInput,seq:number)=>void): MainInputPage {
    const { conversation, request_id } = cmd;
    const prior = request_id && this.find(owner, request_id);
    if (cmd.action === "accept") {
      const { action, ...value } = cmd;
      const input = JSON.stringify(MainInput.parse(value));
      if (prior) {
        if (prior.input !== input) conflict();
      } else {
        if (value.reply_to) {
          const target=value.reply_to;
          const pending=this.find(owner,target.request_id);
          const ref=this.db.query("SELECT 1 FROM assistant_requests r JOIN assistant_turns t ON t.id=r.turn WHERE r.owner=? AND r.request=? AND t.conversation=? AND ( ?='user' OR EXISTS(SELECT 1 FROM assistant_messages m WHERE m.turn=t.id AND json_extract(m.record,'$.role')='assistant'))")
            .get(owner,target.request_id,conversation,target.role);
          if(!ref && !(target.role==="user" && pending && !pending.withdrawn && JSON.parse(pending.input).conversation===conversation))
            throw new AssistantError("NOT_FOUND",{key:"index.conversation_not_found",args:[]});
        }
        if (this.db.query("SELECT 1 FROM assistant_requests WHERE owner=? AND request=?").get(owner, cmd.request_id))
          conflict();
        this.db
          .query(
            `INSERT INTO assistant_inputs(owner,request,conversation,seq,accepted,input)
          SELECT ?,?,?,coalesce(max(seq),0)+1,?,? FROM assistant_inputs WHERE conversation=?`,
          )
          .run(owner, cmd.request_id, conversation, now, input, conversation);
        if(value.route) {
          if(!route)conflict();
          route(value,this.highWater(conversation));
        }
      }
    } else if (cmd.action === "withdraw") {
      if (!prior || MainInput.parse(JSON.parse(prior.input)).conversation !== conversation)
        throw new AssistantError("NOT_FOUND", { key: "index.conversation_not_found", args: [] });
      if (prior.turn || (prior.delivery && !["pending","blocked","next"].includes(prior.delivery))) conflict();
      this.db.query("UPDATE assistant_delivery SET state='cancelled' WHERE conversation=? AND seq=?").run(conversation,prior.seq);
      this.db.query("UPDATE assistant_inputs SET withdrawn=1 WHERE owner=? AND request=?").run(owner, cmd.request_id);
    }
    const list = cmd.action === "list" ? cmd : undefined;
    const rows = this.db
      .query<Row, [string, string, number, string | null, string | null]>(
        `SELECT i.*,r.turn,t.status,d.state AS delivery ${joined}
      WHERE i.owner=? AND i.conversation=? AND i.seq>? AND (? IS NULL OR i.request=?)
      ${list?.pending ? `AND i.withdrawn=0 AND (r.turn IS NULL OR t.status='running') AND (d.state IS NULL OR d.state IN ('pending','sent','next','blocked'))` : ""}
      ORDER BY i.seq LIMIT 41`,
      )
      .all(owner, conversation, list?.after ?? 0, request_id ?? null, request_id ?? null);
    return MainInputPage.parse({
      more: rows.length > 40,
      items: rows.slice(0, 40).map((r) => {
        const input = MainInput.parse(JSON.parse(r.input));
        return {
          seq: r.seq,
          accepted: r.accepted,
          request_id: input.request_id,
          attachments: input.attachments,
          uploaded: Array.from({ length: input.attachments }, (_, i) => i).filter((i) => r.uploaded & (1 << i)),
          delivery:r.delivery??undefined,
          status: r.status ?? (r.withdrawn ? "withdrawn" : r.delivery&&r.delivery!=="next" ? "held":"waiting"),
          turn: r.turn ?? undefined,
          ...(list?.text && { input }),
        };
      }),
    });
  }

  checkSlot(owner: string, conversation: string, id: string, slot: number) {
    const row = this.find(owner, id);
    if (!row) return; // Older clients upload before sending a chat.
    const input = MainInput.parse(JSON.parse(row.input));
    if (input.conversation !== conversation || slot >= input.attachments || row.withdrawn) conflict();
  }

  uploaded(owner: string, id: string, slot: number) {
    this.db
      .query("UPDATE assistant_inputs SET uploaded=uploaded | ? WHERE owner=? AND request=?")
      .run(1 << slot, owner, id);
  }

  beforeStart(owner: string, id: string, raw: string) {
    const row = this.find(owner, id);
    if (!row) return;
    const input = MainInput.parse(JSON.parse(row.input));
    const expected = AssistantChatRequest.parse({
      conversation: input.conversation,
      request_id: id,
      message: input.message,
      ...(input.focus && { focus: input.focus }),
      keep_running: true,
      workbench_receipts: true,
      ...(input.reply_to && {reply_to:input.reply_to}),
    });
    if (row.withdrawn || (row.delivery && row.delivery!=="next") || JSON.stringify(expected) !== raw) conflict();
    if (
      row.uploaded !== (1 << input.attachments) - 1 ||
      this.db
        .query(
          `SELECT 1 ${joined}
      WHERE i.conversation=? AND i.seq<? AND i.withdrawn=0 AND r.turn IS NULL AND NOT ${routable} LIMIT 1`,
        )
        .get(input.conversation, row.seq)
    )
      throw new AssistantError("CONFLICT", { key: "index.this_conversation_already_has_an_active_turn", args: [] });
  }
}
