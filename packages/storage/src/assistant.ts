import { MainInputs } from "./main-inputs.ts";
import { encodeContext } from "./context-snapshots.ts";
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { DiscussionPage, type DiscussionQuery, FocusSnapshot, KnowledgeOriginal, ContextInspectorEntry, WorkbenchReceipt, AssistantEvaluation, AssistantConversation, AssistantMessage, type AssistantMessagePage, AssistantTurn, AssistantToolCall, AssistantMemory, AssistantMemoryCommandResult, AssistantModelRequest, ResourceRef, TrashItem, Timestamp, idOf } from "@lumio/schema";
import { ASSISTANT_FRAGMENT_MAX_ATTEMPTS, AssistantError, type AssistantFragment, type AssistantFragmentSource, type AssistantStore } from "@lumio/assistant";
import { StorageError } from "./errors.ts";

const conversationAnchors = `
  SELECT id FROM assistant_conversations WHERE id=$id
  UNION ALL SELECT id FROM assistant_messages WHERE conversation=$id
  UNION ALL SELECT id FROM assistant_turns WHERE conversation=$id
  UNION ALL SELECT id FROM assistant_calls WHERE turn IN (SELECT id FROM assistant_turns WHERE conversation=$id)
`;

interface FragmentRow {
  conversation: string;
  first_message: string;
  last_message: string;
  anchors: string;
  attempts: number;
  summary: string | null;
}

function fragmentFromRow(row: FragmentRow): AssistantFragment {
  return {
    conversation: row.conversation, firstMessage: row.first_message, lastMessage: row.last_message,
    anchors: ResourceRef.array().parse(JSON.parse(row.anchors)), attempts: row.attempts, summary: row.summary ?? undefined,
  };
}

/** Typed Assistant persistence; indexed ownership and lifecycle fields are committed with validated records. */
export class SqliteAssistantStore implements AssistantStore {
  readonly inputs: MainInputs;
  constructor(private readonly db: Database) {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    db.transaction(() => db.exec(`
      CREATE TABLE IF NOT EXISTS platform_migrations(name TEXT PRIMARY KEY,applied TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assistant_conversations(id TEXT PRIMARY KEY,owner TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)));
      CREATE TABLE IF NOT EXISTS assistant_trash(id TEXT PRIMARY KEY REFERENCES assistant_conversations(id),owner TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)));
      CREATE TABLE IF NOT EXISTS assistant_purged_anchors(id TEXT PRIMARY KEY,owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assistant_purged_requests(owner TEXT NOT NULL,request TEXT NOT NULL,PRIMARY KEY(owner,request));
      CREATE INDEX IF NOT EXISTS assistant_conversations_owner ON assistant_conversations(owner);
      CREATE TABLE IF NOT EXISTS assistant_turns(id TEXT PRIMARY KEY,conversation TEXT NOT NULL REFERENCES assistant_conversations(id),
        status TEXT NOT NULL CHECK(status IN ('running','done','failed','unknown','cancelled')),record TEXT NOT NULL CHECK(json_valid(record)));
      CREATE INDEX IF NOT EXISTS assistant_turns_conversation ON assistant_turns(conversation);
      CREATE TABLE IF NOT EXISTS assistant_calls(id TEXT PRIMARY KEY,turn TEXT NOT NULL REFERENCES assistant_turns(id),
        status TEXT NOT NULL CHECK(status IN ('prepared','running','succeeded','failed','unknown')),record TEXT NOT NULL CHECK(json_valid(record)));
      CREATE TABLE IF NOT EXISTS assistant_presentations(
        tool TEXT NOT NULL REFERENCES assistant_calls(id) ON DELETE CASCADE, client TEXT NOT NULL, outcome TEXT NOT NULL,
        PRIMARY KEY(tool,client,outcome)
      );
      CREATE INDEX IF NOT EXISTS assistant_calls_turn ON assistant_calls(turn);
      CREATE TABLE IF NOT EXISTS assistant_messages(id TEXT PRIMARY KEY,conversation TEXT NOT NULL REFERENCES assistant_conversations(id),
        turn TEXT REFERENCES assistant_turns(id),record TEXT NOT NULL CHECK(json_valid(record)));
      CREATE INDEX IF NOT EXISTS assistant_messages_conversation ON assistant_messages(conversation);
      CREATE INDEX IF NOT EXISTS assistant_messages_turn ON assistant_messages(turn);
      CREATE TABLE IF NOT EXISTS assistant_message_anchors(
        message TEXT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK(position>=0),
        resource TEXT NOT NULL CHECK(json_valid(resource)),
        PRIMARY KEY(message,position)
      );
      CREATE TABLE IF NOT EXISTS assistant_fragments(
        conversation TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
        first_message TEXT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
        last_message TEXT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
        anchors TEXT NOT NULL CHECK(json_valid(anchors)),
        retry_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        PRIMARY KEY(first_message,last_message)
      );
      CREATE INDEX IF NOT EXISTS assistant_fragments_conversation ON assistant_fragments(conversation);
      CREATE INDEX IF NOT EXISTS assistant_fragments_pending ON assistant_fragments(retry_at) WHERE summary IS NULL;
      CREATE TABLE IF NOT EXISTS assistant_fragment_requests(
        first_message TEXT NOT NULL,
        last_message TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        request TEXT NOT NULL CHECK(json_valid(request)),
        created TEXT NOT NULL,
        tool_actor TEXT NOT NULL,
        PRIMARY KEY(first_message,last_message,attempt),
        FOREIGN KEY(first_message,last_message) REFERENCES assistant_fragments(first_message,last_message) ON DELETE CASCADE
      );
      INSERT OR IGNORE INTO platform_migrations(name,applied) VALUES('assistant-4',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      CREATE TABLE IF NOT EXISTS assistant_requests(owner TEXT NOT NULL,request TEXT NOT NULL,input TEXT NOT NULL,
        turn TEXT NOT NULL REFERENCES assistant_turns(id),PRIMARY KEY(owner,request));
      CREATE TABLE IF NOT EXISTS assistant_memories(id TEXT PRIMARY KEY,owner TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)));
      CREATE INDEX IF NOT EXISTS assistant_memories_owner ON assistant_memories(owner);
      CREATE TABLE IF NOT EXISTS assistant_contexts(turn TEXT NOT NULL REFERENCES assistant_turns(id),step INTEGER NOT NULL CHECK(step>=0),
        request TEXT NOT NULL CHECK(json_valid(request)),created TEXT NOT NULL,tool_actor TEXT,PRIMARY KEY(turn,step));
      INSERT OR IGNORE INTO platform_migrations(name,applied) VALUES('assistant-3',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      CREATE TABLE IF NOT EXISTS assistant_model_states(message TEXT PRIMARY KEY,record TEXT NOT NULL CHECK(json_valid(record)));
      CREATE TABLE IF NOT EXISTS assistant_memory_requests(owner TEXT NOT NULL,request TEXT NOT NULL,operation_hash TEXT NOT NULL,
        result TEXT NOT NULL CHECK(json_valid(result)),PRIMARY KEY(owner,request));
      INSERT OR IGNORE INTO platform_migrations(name,applied) VALUES('assistant-2',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      INSERT OR IGNORE INTO platform_migrations(name,applied) VALUES('assistant-1',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    `))();
    this.inputs = new MainInputs(db);
  }
  transaction<T>(action: () => T): T { return this.db.transaction(action)(); }
  putModelState(message:string,state:NonNullable<import("@lumio/schema").AssistantModelResponse["continuation"]>):void {this.db.query("INSERT INTO assistant_model_states VALUES(?,?)").run(message,JSON.stringify(state));}
  memory(id: string): AssistantMemory | undefined {
    const row = this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_memories WHERE id=?").get(id);
    return row ? AssistantMemory.parse(JSON.parse(row.record)) : undefined;
  }
  modelState(message:string):import("@lumio/schema").AssistantModelResponse["continuation"] {const r=this.db.query<{record:string},[string]>("SELECT record FROM assistant_model_states WHERE message=?").get(message);return r?JSON.parse(r.record):undefined;}
  trash(id: string): TrashItem | undefined {
    const row = this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_trash WHERE id=?").get(id);
    return row ? TrashItem.parse(JSON.parse(row.record)) : undefined;
  }
  trashed(owner?: string): TrashItem[] {
    const rows = owner === undefined ? this.db.query<{ record: string }, []>("SELECT record FROM assistant_trash").all()
      : this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_trash WHERE owner=?").all(owner);
    return rows.map(row => TrashItem.parse(JSON.parse(row.record)));
  }
  putTrash(item: TrashItem): void {
    this.db.query("INSERT INTO assistant_trash VALUES (?,?,?)").run(item.id, item.deleted_by, JSON.stringify(TrashItem.parse(item)));
  }
  removeTrash(id: string): void { this.db.query("DELETE FROM assistant_trash WHERE id=?").run(id); }
  purgedAnchorOwner(id: string): string | undefined {
    return this.db.query<{ owner: string }, [string]>("SELECT owner FROM assistant_purged_anchors WHERE id=?").get(id)?.owner;
  }
  anchorIds(id: string): string[] {
    return this.db.query<{ id: string }, { id: string }>(conversationAnchors).all({ id }).map(row => row.id);
  }
  userMessage(conversation: string, turn: string): AssistantMessage | undefined {
    const row = this.db.query<{ record: string }, [string, string]>(`
      SELECT record FROM assistant_messages WHERE conversation=? AND turn=? AND json_extract(record,'$.role')='user' LIMIT 1
    `).get(conversation, turn);
    return row ? AssistantMessage.parse(JSON.parse(row.record)) : undefined;
  }
  purge(id: string): void {
    // Retain only the owner and IDs needed to distinguish broken anchors from inaccessible ones.
    this.db.query(`INSERT OR IGNORE INTO assistant_purged_anchors
      SELECT anchors.id, conversation.owner FROM assistant_conversations AS conversation JOIN (${conversationAnchors}) AS anchors WHERE conversation.id=$id`).run({ id });
    this.db.query("INSERT OR IGNORE INTO assistant_purged_requests SELECT owner,request FROM assistant_inputs WHERE conversation=?").run(id);
    this.db.query(`INSERT OR IGNORE INTO assistant_purged_requests SELECT owner,request FROM assistant_requests
      WHERE turn IN (SELECT id FROM assistant_turns WHERE conversation=?)`).run(id);
    for (const table of ["assistant_requests", "assistant_calls", "assistant_contexts"]) {
      this.db.query(`DELETE FROM ${table} WHERE turn IN (SELECT id FROM assistant_turns WHERE conversation=?)`).run(id);
    }
    this.db.query("DELETE FROM assistant_model_states WHERE message IN (SELECT id FROM assistant_messages WHERE conversation=?)").run(id);
    this.db.query("DELETE FROM assistant_messages WHERE conversation=?").run(id);
    this.db.query("DELETE FROM assistant_turns WHERE conversation=?").run(id);
    this.removeTrash(id);
    this.db.query("DELETE FROM assistant_conversations WHERE id=?").run(id);
  }
  conversation(id: string): AssistantConversation | undefined {
    const row = this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_conversations WHERE id=?").get(id);
    return row ? AssistantConversation.parse(JSON.parse(row.record)) : undefined;
  }
  conversations(owner: string): AssistantConversation[] {
    return this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_conversations WHERE owner=? ORDER BY rowid").all(owner).map((row) => AssistantConversation.parse(JSON.parse(row.record)));
  }
  putConversation(input: AssistantConversation): void {
    const value = AssistantConversation.parse(input);
    this.db.query("INSERT INTO assistant_conversations(id,owner,record) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,record=excluded.record")
      .run(value.id, value.owner, JSON.stringify(value));
  }
  /** Plain, completed API exchanges outside the active conversation. Exclude native,
   * private/delegated, capture and tool turns before any text leaves the store. */
  otherExchanges(owner: string, active: string, query: string, message?: string) {
    const matches = this.db.query<{ question: string; answer: string }, [string, string, string, string, string, string]>(`
      SELECT q.record AS question, a.record AS answer FROM assistant_conversations c
      JOIN assistant_turns t ON t.conversation=c.id AND t.status='done'
      JOIN assistant_messages q ON q.turn=t.id AND q.conversation=c.id AND json_extract(q.record,'$.role')='user'
      JOIN assistant_messages a ON a.turn=t.id AND a.conversation=c.id AND json_extract(a.record,'$.role')='assistant'
      JOIN assistant_requests r ON r.turn=t.id AND r.owner=c.owner
      WHERE c.owner=? AND c.id<>? AND json_extract(c.record,'$.native_session') IS NULL
      AND NOT EXISTS (SELECT 1 FROM assistant_trash WHERE id=c.id)
      AND NOT EXISTS (SELECT 1 FROM assistant_calls WHERE turn=t.id)
      AND json_valid(r.input) AND json_extract(r.input,'$.glance') IS NULL
      AND json_extract(r.input,'$.personal_edit') IS NULL AND json_extract(r.input,'$.journal_range') IS NULL
      AND json_extract(r.input,'$.focus') IS NULL
      AND (q.id=? OR a.id=? OR instr(lower(json_extract(q.record,'$.content')),?)>0
           OR instr(lower(json_extract(a.record,'$.content')),?)>0)
      ORDER BY q.rowid DESC LIMIT 24`).all(owner, active, message ?? "", message ?? "", query, query);
    return matches.map(row => [AssistantMessage.parse(JSON.parse(row.question)), AssistantMessage.parse(JSON.parse(row.answer))]);
  }
  message(id: string): AssistantMessage | undefined {
    const row = this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_messages WHERE id=?").get(id);
    return row ? AssistantMessage.parse(JSON.parse(row.record)) : undefined;
  }
  hasRunningTurn(conversation: string): boolean {
    return !!this.db.query("SELECT 1 FROM assistant_turns WHERE conversation=? AND status='running' LIMIT 1").get(conversation);
  }
  recentChat(conversation: string, before: string, archived: readonly string[], limit: number) {
    // Read the small routing fields before loading any messages or tool bodies.
    return this.db.query<{record:string; desk:string|null},[string,string,string,number]>(`
      SELECT t.record,coalesce(
        (SELECT json_extract(c.record,'$.result.id') FROM assistant_calls c
         WHERE c.turn=t.id AND c.status='succeeded' AND json_extract(c.record,'$.name')='topic__manage'
           AND json_extract(c.record,'$.args.op')='open' ORDER BY c.rowid DESC LIMIT 1),
        (SELECT CASE WHEN json_valid(r.input) THEN json_extract(r.input,'$.focus.scene.desk') END
         FROM assistant_requests r WHERE r.turn=t.id)
      ) AS desk FROM assistant_turns t WHERE t.conversation=? AND t.rowid < (SELECT rowid FROM assistant_turns WHERE id=?)
        AND t.id NOT IN (SELECT value FROM json_each(?)) ORDER BY t.rowid DESC LIMIT ?
    `).all(conversation,before,JSON.stringify(archived),limit).reverse()
      .map(row => ({turn: AssistantTurn.parse(JSON.parse(row.record)), desk: row.desk ?? undefined}));
  }
  messages(conversation: string, turns?: readonly string[]): AssistantMessage[] {
    if (turns) return this.db.query<{record:string},[string,string]>(`
      SELECT record FROM assistant_messages WHERE conversation=? AND turn IN (SELECT value FROM json_each(?)) ORDER BY rowid
    `).all(conversation,JSON.stringify(turns)).map(row => AssistantMessage.parse(JSON.parse(row.record)));
    return this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_messages WHERE conversation=? ORDER BY rowid").all(conversation).map((row) => AssistantMessage.parse(JSON.parse(row.record)));
  }
  /** Owner-authenticated timeline. Never project model requests, tool bodies or private selections. */
  discussion(owner:string, query:DiscussionQuery) {
    const {conversation,before,desk,materials=[]}=query;
    const boundary=before?this.db.query<{n:number},[string,string]>(
      "SELECT rowid AS n FROM assistant_turns WHERE id=? AND conversation=?").get(before,conversation)?.n:undefined;
    if(before&&!boundary) throw new AssistantError("INVALID",{key:"v2.invalid_assistant_request_parameters",args:[]});
    const rows=this.db.query<{id:string;request:string;status:string;focus:string|null;reply:string|null;sent:string|null;linked:string|null;presentation:string|null},
      [string,string,number,string|null,string|null,string|null,string,string]>(`
      SELECT t.id, r.request, t.status,
        (SELECT p.outcome FROM assistant_calls c JOIN assistant_presentations p ON p.tool=c.id
          WHERE c.turn=t.id AND p.outcome IN ('stale','deferred') ORDER BY p.rowid DESC LIMIT 1) AS presentation,
        json_extract(r.input,'$.focus') AS focus,
        json_extract(r.input,'$.reply_to') AS reply,coalesce(json_extract(i.input,'$.sent'),json_extract(r.input,'$.glasses.sent')) AS sent,
        (SELECT json_extract(c.record,'$.result.id') FROM assistant_calls c WHERE c.turn=t.id
         AND c.status='succeeded' AND json_extract(c.record,'$.name')='topic__manage'
         AND json_extract(c.record,'$.args.op')='open' ORDER BY c.rowid DESC LIMIT 1) AS linked
      FROM assistant_turns t JOIN assistant_requests r ON r.turn=t.id AND r.owner=? AND r.request=json_extract(t.record,'$.request_id')
      LEFT JOIN assistant_inputs i ON i.owner=r.owner AND i.request=r.request
      WHERE t.conversation=? AND t.rowid<? AND
        (? IS NULL OR json_extract(r.input,'$.focus.scene.desk')=? OR linked=?
          OR json_extract(r.input,'$.focus.primary.id') IN (SELECT value FROM json_each(?))
          OR json_extract(r.input,'$.focus.scene.right.id') IN (SELECT value FROM json_each(?)))
      ORDER BY t.rowid DESC LIMIT 21`).all(owner,conversation,boundary??Number.MAX_SAFE_INTEGER,
        desk??null,desk??null,desk??null,JSON.stringify(materials),JSON.stringify(materials));
    const visible=(m:AssistantMessage)=>({id:m.id,content:m.content,created:m.created});
    const items=rows.slice(0,20).reverse().flatMap(row=>{
      const question=this.userMessage(conversation,row.id);
      if(!question) return [];
      const answer=this.answerForTurn(conversation,row.id);
      const focus=row.focus && FocusSnapshot.safeParse(JSON.parse(row.focus)).data || undefined;
      return [{turn:row.id,request_id:row.request,status:row.status,question:visible(question),
        ...(answer?.content.trim() && {answer:visible(answer)}),desk:focus?.scene?.desk,
        primary:focus?.primary,right:focus?.scene?.right,linked_desk:row.linked??undefined,presentation:row.presentation??undefined,
        reply_to:row.reply?JSON.parse(row.reply):undefined,sent:row.sent??undefined}];
    });
    return DiscussionPage.parse({items,...(rows.length>20 && {before:rows[19]!.id})});
  }
  messagePage(conversation: string, limit: number, before?: string): AssistantMessagePage | undefined {
    const visible = "json_extract(record,'$.role') IN ('user','assistant')";
    let boundary: number | undefined;
    if (before) {
      const cursor = this.db.query<{ rowid: number; content: string }, [string, string]>(`
        SELECT rowid, json_extract(record,'$.content') AS content FROM assistant_messages
        WHERE id=? AND conversation=? AND ${visible}`).get(before, conversation);
      if (!cursor?.content.trim()) return undefined;
      boundary = cursor.rowid;
    }
    type Message = AssistantMessagePage["messages"][number];
    const messages: Message[] = [];
    const rows = this.db.query<Message, [string] | [string, number]>(`
      SELECT id, json_extract(record,'$.role') AS role, json_extract(record,'$.content') AS content
      FROM assistant_messages WHERE conversation=? ${boundary === undefined ? "" : "AND rowid < ?"}
        AND ${visible} ORDER BY rowid DESC`);
    const candidates = boundary === undefined ? rows.iterate(conversation) : rows.iterate(conversation, boundary);
    for (const row of candidates) {
      if (!row.content.trim()) continue;
      if (messages.length === limit) {
        messages.reverse();
        return { messages, next_before: messages[0]!.id };
      }
      messages.push(row);
    }
    return { messages: messages.reverse() };
  }
  putMessage(input: AssistantMessage): void {
    const value = AssistantMessage.parse(input);
    this.db.query("INSERT INTO assistant_messages(id,conversation,turn,record) VALUES(?,?,?,?)").run(value.id, value.conversation, value.turn ?? null, JSON.stringify(value));
  }
  anchorsForMessage(id:string):ResourceRef[] {
    return this.db.query<{resource:string},[string]>("SELECT resource FROM assistant_message_anchors WHERE message=? ORDER BY position").all(id)
      .map(row=>ResourceRef.parse(JSON.parse(row.resource)));
  }
  answerForTurn(conversation:string,turn:string) {
    const row=this.db.query<{record:string},[string,string]>(
      "SELECT record FROM assistant_messages WHERE conversation=? AND turn=? AND json_extract(record,'$.role')='assistant' ORDER BY rowid DESC LIMIT 1"
    ).get(conversation,turn);
    return row ? AssistantMessage.parse(JSON.parse(row.record)) : undefined;
  }
  messageAnchors(conversation: string, turns?: readonly string[]): ReadonlyMap<string, readonly ResourceRef[]> {
    const result = new Map<string, ResourceRef[]>();
    const rows = this.db.query<{ message: string; resource: string }, [string, string|null]>(`
      SELECT anchor.message,anchor.resource FROM assistant_messages AS message
      JOIN assistant_message_anchors AS anchor ON anchor.message=message.id
      WHERE message.conversation=?1 AND (?2 IS NULL OR message.turn IN (SELECT value FROM json_each(?2)))
      ORDER BY message.rowid,anchor.position
    `).all(conversation,turns ? JSON.stringify(turns) : null);
    for (const row of rows) {
      const refs = result.get(row.message) ?? [];
      refs.push(ResourceRef.parse(JSON.parse(row.resource)));
      result.set(row.message, refs);
    }
    return result;
  }
  replaceMessageAnchors(message: string, anchors: readonly ResourceRef[]): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM assistant_message_anchors WHERE message=?").run(message);
      this.putMessageAnchors(message, anchors);
    })();
  }
  putMessageAnchors(message: string, anchors: readonly ResourceRef[]): void {
    if (!anchors.length) return;
    this.db.transaction(() => {
      const query = this.db.query("INSERT INTO assistant_message_anchors(message,position,resource) VALUES(?,?,?)");
      anchors.forEach((ref, index) => query.run(message, index, JSON.stringify(ResourceRef.parse(ref))));
    })();
  }
  enqueueFragment(source: AssistantFragmentSource, now: string): void {
    this.db.query(`
      INSERT INTO assistant_fragments(conversation,first_message,last_message,anchors,retry_at)
      SELECT conversation,?,?,?,? FROM assistant_messages AS first
      WHERE first.id=? AND first.conversation=?
        AND EXISTS (SELECT 1 FROM assistant_messages AS last WHERE last.id=? AND last.conversation=first.conversation AND last.rowid>=first.rowid)
      ON CONFLICT(first_message,last_message) DO NOTHING
    `).run(source.firstMessage, source.lastMessage, JSON.stringify(ResourceRef.array().parse(source.anchors)), Timestamp.parse(now),
      source.firstMessage, source.conversation, source.lastMessage);
  }
  recentFragments(conversation: string, anchors: readonly ResourceRef[]): AssistantFragment[] {
    if (!anchors.length) return [];
    return this.db.query<FragmentRow, [string, string]>(`
      SELECT fragment.* FROM assistant_fragments AS fragment
      JOIN assistant_messages AS last ON last.id=fragment.last_message
      WHERE fragment.conversation=? AND fragment.summary IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(fragment.anchors) WHERE json_extract(value,'$.id') IN (SELECT value FROM json_each(?)))
      ORDER BY last.rowid DESC LIMIT 24
    `).all(conversation, JSON.stringify(anchors.map(ref => ref.id))).map(fragmentFromRow);
  }
  nextFragment(now: string): AssistantFragment | undefined {
    const row = this.db.query<FragmentRow, [string, number]>(`
      SELECT fragment.* FROM assistant_fragments AS fragment
      WHERE fragment.summary IS NULL AND fragment.retry_at<=? AND fragment.attempts<?
        AND NOT EXISTS (SELECT 1 FROM assistant_trash WHERE id=fragment.conversation)
      ORDER BY fragment.retry_at,fragment.rowid LIMIT 1
    `).get(Timestamp.parse(now), ASSISTANT_FRAGMENT_MAX_ATTEMPTS);
    return row ? fragmentFromRow(row) : undefined;
  }
  deferFragment(fragment: AssistantFragment, retryAt: string): void {
    this.db.query(`
      UPDATE assistant_fragments SET retry_at=?
      WHERE first_message=? AND last_message=? AND attempts=? AND summary IS NULL AND retry_at<? AND attempts<?
    `).run(Timestamp.parse(retryAt), fragment.firstMessage, fragment.lastMessage, fragment.attempts, retryAt, ASSISTANT_FRAGMENT_MAX_ATTEMPTS);
  }
  startFragment(fragment: AssistantFragment, request: AssistantModelRequest, actor: string, now: string, retryAt: string): boolean {
    return this.db.transaction(() => {
      const result = this.db.query(`
        UPDATE assistant_fragments SET attempts=attempts+1,retry_at=?
        WHERE first_message=? AND last_message=? AND attempts=? AND summary IS NULL AND retry_at<=? AND attempts<?
          AND NOT EXISTS (SELECT 1 FROM assistant_trash WHERE id=assistant_fragments.conversation)
      `).run(Timestamp.parse(retryAt), fragment.firstMessage, fragment.lastMessage, fragment.attempts, Timestamp.parse(now), ASSISTANT_FRAGMENT_MAX_ATTEMPTS);
      if (!result.changes) return false;
      this.db.query(`
        INSERT INTO assistant_fragment_requests(first_message,last_message,attempt,request,created,tool_actor)
        VALUES(?,?,?,?,?,?)
      `).run(fragment.firstMessage, fragment.lastMessage, fragment.attempts + 1, JSON.stringify(AssistantModelRequest.parse(request)), now, idOf("act").parse(actor));
      return true;
    })();
  }
  finishFragment(fragment: AssistantFragment, summary: string): void {
    this.db.query(`
      UPDATE assistant_fragments SET summary=?
      WHERE first_message=? AND last_message=? AND attempts=? AND summary IS NULL
        AND NOT EXISTS (SELECT 1 FROM assistant_trash WHERE id=assistant_fragments.conversation)
    `).run(summary, fragment.firstMessage, fragment.lastMessage, fragment.attempts + 1);
  }
  latestTurn(conversation: string): AssistantTurn | undefined {
    const row = this.db.query<{ record: string }, [string]>(
      "SELECT record FROM assistant_turns WHERE conversation=? ORDER BY rowid DESC LIMIT 1"
    ).get(conversation);
    return row ? AssistantTurn.parse(JSON.parse(row.record)) : undefined;
  }
  turn(id: string): AssistantTurn | undefined {
    const row = this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_turns WHERE id=?").get(id);
    return row ? AssistantTurn.parse(JSON.parse(row.record)) : undefined;
  }
  recordPresentation(input: WorkbenchReceipt) {
    this.db.query("INSERT OR IGNORE INTO assistant_presentations(tool,client,outcome) VALUES(?,?,?)")
      .run(input.tool, input.client, input.outcome);
  }

  private researchEvidence(call: AssistantToolCall) {
    if (call.status !== "succeeded") return {};
    if (call.name === "knowledge__note__search" || call.name === "web__search")
      return { evidence: "searched" as const };
    if (call.name !== "knowledge__original__show") return {};
    const original = KnowledgeOriginal.safeParse(call.result);
    if (!original.success || !original.data.body.trim()) return {};
    // A tool can finish after the last model request. Match the exact tool payload,
    // not a mention of the id, truncated body, or a model's claim about reading.
    const sent = this.turn(call.turn)?.status === "done" && this.db.query(
      "SELECT 1 FROM assistant_contexts c, json_each(c.request,'$.messages') m WHERE c.turn=? " +
      "AND json_extract(m.value,'$.role')='tool' AND json_extract(m.value,'$.tool_call_id')=? " +
      "AND json_extract(m.value,'$.content')=? LIMIT 1"
    ).get(call.turn, call.id, JSON.stringify(call.result));
    return { evidence: sent ? "read" as const : "retrieved" as const, source_id: original.data.note.id };
  }

  inspectorActivity(turn: string): NonNullable<ContextInspectorEntry["activity"]> {
    const outcomes = new Map<string, WorkbenchReceipt["outcome"][]>();
    for (const row of this.db.query<Pick<WorkbenchReceipt, "tool" | "outcome">, [string]>(
      "SELECT DISTINCT tool,outcome FROM assistant_presentations JOIN assistant_calls ON tool=id WHERE turn=?"
    ).all(turn)) {
      const values = outcomes.get(row.tool) ?? [];
      values.push(row.outcome);
      outcomes.set(row.tool, values);
    }
    // Never expose arbitrary model keys, raw errors, tool output, or private action names.
    const fields = new Set(["title","description","status","project","task","id","tags","patch","expected_revision",
      "request_id","requestId","operation","args","name","query","ref","note","op","revision","changes","limit",
      "day","offset","message","domain","skill","url","kind","sources","target","slot","section","text","to"]);
    return this.calls(turn).map(call => {
      const { status } = call;
      if (call.private_read || call.name.startsWith("personal_")) return { name: "private", status, fields: [] };
      const result = call.result as { code?: unknown; validation?: { path?: unknown; kind?: unknown }; attempt?: unknown } | undefined;
      const issue = result?.validation;
      const validation = status === "failed" && result?.code === "INVALID" && issue &&
        typeof issue.path === "string" && /^[a-zA-Z0-9_.$]{1,256}$/.test(issue.path)
        ? ContextInspectorEntry.shape.activity.unwrap().element.shape.validation.safeParse({
            path: issue.path, kind: issue.kind, attempt: result.attempt,
          }).data : undefined;
      return { name: /^[a-zA-Z0-9_]{1,96}$/.test(call.name) ? call.name : "unknown", status,
        fields: Object.keys(call.args).filter(key => fields.has(key)), validation, ...this.researchEvidence(call), presentations: outcomes.get(call.id) };
    });
  }

  evaluation(conversation: string, withPresentations = false): AssistantEvaluation {
    // Select metadata at the SQLite boundary. Message bodies, raw errors and tool arguments never enter this result.
    const rows = this.db.query<AssistantEvaluation["rows"][number], [string]>(`
      WITH attempts AS (
        SELECT id, ROW_NUMBER() OVER (ORDER BY rowid) AS ordinal, status, record
        FROM assistant_turns WHERE conversation=?
      )
      SELECT t.ordinal AS turn, c.step, t.status,
        MAX(0,ROUND((julianday(json_extract(t.record,'$.finished'))-julianday(json_extract(t.record,'$.created')))*86400000)) AS duration_ms,
        json_extract(c.request,'$.model') AS requested_model, json_extract(c.request,'$.reasoning_effort') AS requested_effort,
        NULL AS effective_model, NULL AS effective_effort, NULL AS cost
      FROM attempts t LEFT JOIN assistant_contexts c ON c.turn=t.id ORDER BY t.ordinal,c.step`).all(conversation);
    const presentations = withPresentations ? this.db.query<NonNullable<AssistantEvaluation["presentations"]>[number], [string]>(`
      WITH turns AS (SELECT id,ROW_NUMBER() OVER (ORDER BY rowid) AS seq FROM assistant_turns WHERE conversation=?),
      actions AS (SELECT c.id,t.seq AS turn,ROW_NUMBER() OVER(PARTITION BY t.id ORDER BY c.rowid) AS tool,
        substr(json_extract(c.record,'$.name'),5) AS action FROM assistant_calls c JOIN turns t ON c.turn=t.id
        WHERE json_extract(c.record,'$.name') IN ('ui__navigate','ui__highlight','ui__show','ui__clear'))
      SELECT a.turn,a.tool,a.action,p.outcome FROM actions a LEFT JOIN assistant_presentations p ON a.id=p.tool
      ORDER BY a.turn,a.tool,p.rowid`).all(conversation) : undefined;
    return AssistantEvaluation.parse({ ...(presentations ? { presentations } : {}), format: "lumio.assistant-evaluation", version: 1, fields: {
      turn: "Ordinal inside this conversation export. Count distinct turns for the outcome denominator.",
      step: "Recorded pre-call snapshot ordinal. Null means no observable request snapshot.",
      status: "Turn outcome at export time. A snapshot alone does not confirm a provider call.",
      duration_ms: "Elapsed time of the whole turn, repeated across its steps. Null while unfinished.",
      requested_model: "Model identifier visible in the prepared request; null if unavailable.",
      requested_effort: "Reasoning effort visible in the prepared request; null if unavailable.",
      effective_model: "Provider confirmation unavailable.", effective_effort: "Provider confirmation unavailable.",
      ...(withPresentations ? { presentations: "Browser reports per display request. Null means no receipt. Outcomes record a client observation; they cannot confirm understanding or approval." } : {}),
      cost: "Per-call billing unavailable.",
    }, rows });
  }
  turns(conversation?: string): AssistantTurn[] {
    const rows = conversation === undefined ? this.db.query<{ record: string }, []>("SELECT record FROM assistant_turns ORDER BY rowid").all()
      : this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_turns WHERE conversation=? ORDER BY rowid").all(conversation);
    return rows.map((row) => AssistantTurn.parse(JSON.parse(row.record)));
  }
  putTurn(input: AssistantTurn): void {
    const value = AssistantTurn.parse(input);
    this.db.query("INSERT INTO assistant_turns(id,conversation,status,record) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,record=excluded.record")
      .run(value.id, value.conversation, value.status, JSON.stringify(value));
  }
  calls(turn: string): AssistantToolCall[] {
    return this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_calls WHERE turn=? ORDER BY rowid").all(turn).map((row) => AssistantToolCall.parse(JSON.parse(row.record)));
  }
  call(id: string): AssistantToolCall | undefined {
    const row = this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_calls WHERE id=?").get(id);
    return row ? AssistantToolCall.parse(JSON.parse(row.record)) : undefined;
  }
  putCall(input: AssistantToolCall): void {
    const value = AssistantToolCall.parse(input);
    this.db.query("INSERT INTO assistant_calls(id,turn,status,record) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,record=excluded.record")
      .run(value.id, value.turn, value.status, JSON.stringify(value));
  }
  // The page observed at creation is evidence, never an ownership edge.
  taskOrigins(owner:string,conversation:string){
    return this.db.query<{task:string;page:string},[string,string]>(
     `SELECT json_extract(c.record,'$.change.target') task,json_extract(r.input,'$.focus.primary.id') page
      FROM assistant_turns t JOIN assistant_requests r ON r.turn=t.id JOIN assistant_calls c ON c.turn=t.id
      WHERE r.owner=? AND t.conversation=? AND t.status='done' AND c.status='succeeded'
      AND json_extract(c.record,'$.name')='work__task__create'
      AND NOT EXISTS(SELECT 1 FROM assistant_trash WHERE id=t.conversation)
      AND NOT EXISTS(SELECT 1 FROM assistant_calls p WHERE p.turn=t.id AND json_extract(p.record,'$.private_read')=1)
      AND json_extract(r.input,'$.focus.primary.id') IS NOT NULL AND json_extract(c.record,'$.change.target') IS NOT NULL`
    ).all(owner,conversation);
  }
  requestCost(owner:string){
    return this.db.query<{requests:number;request_bytes:number},[string]>(
      "SELECT count(*) requests,coalesce(sum(length(cast(input AS BLOB))),0) request_bytes FROM assistant_requests WHERE owner=?"
    ).get(owner)!;
  }
  receipt(owner: string, request: string): { input: string; turn: string } | undefined {
    if (this.db.query("SELECT 1 FROM assistant_purged_requests WHERE owner=? AND request=?").get(owner, request)) {
      throw new AssistantError("NOT_FOUND", { key: "index.conversation_not_found", args: [] });
    }
    return this.db.query<{ input: string; turn: string }, [string,string]>("SELECT input,turn FROM assistant_requests WHERE owner=? AND request=?").get(owner, request) ?? undefined;
  }
  putReceipt(owner: string, request: string, input: string, turn: string): void {
    this.inputs.beforeStart(owner,request,input);
    this.db.query("INSERT INTO assistant_requests(owner,request,input,turn) VALUES(?,?,?,?)").run(owner, request, input, turn);
  }
  putContext(turn: string, step: number, input: AssistantModelRequest, created: string, toolActor?: string): void {
    if (!Number.isSafeInteger(step) || step < 0) throw new StorageError("INVALID", { key: "assistant.invalid_model_request_sequence_number", args: [] });
    this.db.query("INSERT INTO assistant_contexts(turn,step,request,created,tool_actor) VALUES(?,?,?,?,?)")
      .run(idOf("turn").parse(turn), step, encodeContext(this.db, turn, step, toolActor ?? null, AssistantModelRequest.parse(input)), Timestamp.parse(created), toolActor === undefined ? null : idOf("act").parse(toolActor));
  }
  memories(owner: string): AssistantMemory[] {
    return this.db.query<{ record: string }, [string]>("SELECT record FROM assistant_memories WHERE owner=? ORDER BY rowid").all(owner).map((row) => AssistantMemory.parse(JSON.parse(row.record)));
  }
  putMemory(input: AssistantMemory): void {
    const value = AssistantMemory.parse(input);
    this.db.query("INSERT INTO assistant_memories(id,owner,record) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record")
      .run(value.id, value.owner, JSON.stringify(value));
  }
  memoryReceipt(owner: string, request: string, operation: string): { matches: boolean; result: AssistantMemoryCommandResult } | undefined {
    const row = this.db.query<{ operation_hash: string; result: string }, [string, string]>("SELECT operation_hash,result FROM assistant_memory_requests WHERE owner=? AND request=?").get(owner, request);
    return row ? { matches: row.operation_hash === createHash("sha256").update(operation).digest("hex"), result: AssistantMemoryCommandResult.parse(JSON.parse(row.result)) } : undefined;
  }
  putMemoryReceipt(owner: string, request: string, operation: string, result: AssistantMemoryCommandResult): void {
    this.db.query("INSERT INTO assistant_memory_requests(owner,request,operation_hash,result) VALUES(?,?,?,?)")
      .run(owner, request, createHash("sha256").update(operation).digest("hex"), JSON.stringify(AssistantMemoryCommandResult.parse(result)));
  }
  removeMemory(owner: string, id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM assistant_memories WHERE owner=? AND id=?").run(owner, id);
      const result = AssistantMemoryCommandResult.parse({ kind: "forgotten", memory: id });
      this.db.query("UPDATE assistant_memory_requests SET result=? WHERE owner=? AND json_extract(result,'$.kind')='memory' AND json_extract(result,'$.memory.id')=?")
        .run(JSON.stringify(result), owner, id);
    })();
  }

}
