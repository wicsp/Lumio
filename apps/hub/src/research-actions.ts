import { createHash } from "node:crypto";
import { ToolInputError, type AssistantTool } from "@lumio/assistant";
import type { ActionReceipt, ResearchControl } from "@lumio/schema";
import { HubError } from "./errors.ts";
import type { HubStore } from "./store.ts";
import { canonicalPaper } from "./research-import.ts";

type Row = { turn: string; owner: string; conversation: string; request: string; job: string };
type Factory = (row: Row, previous: (offset?: number) => Promise<string | undefined>) => AssistantTool[];
type Role = ActionReceipt["role"];
const workActions = new Set(["work__delegate", "work__task__create", "work__task__plan__set", "work__task__dispatch"]);
const permitted = new Set([
  "files__read",
  "files__search",
  "capture__read_attachment",
  "knowledge__note__search",
  "knowledge__note__show",
  "knowledge__note__links",
  "knowledge__original__show",
  "writing__read",
  "writing__save",
  "capture__import_link",
  "web__search",
  "execution__target__list",
  "work__task__list",
  "work__task__show",
  "work__task__create",
  "work__task__dispatch",
]);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
// These foreground-only tools can save the same material through a different implementation.
const otherNoteWrites = new Set([
  "knowledge__idea__save_discussion",
  "knowledge__ainote__create",
  "knowledge__ainote__update",
  "knowledge__note__update",
]);
function family(name: string, args: Record<string, unknown>) {
  if (otherNoteWrites.has(name)) return "writing__save";
  if (name === "capture__import_link" && typeof args.url === "string")
    return name + ":" + (canonicalPaper(args.url) ?? digest(args.url));
  // Both assistants can act on the same instruction via different task IDs.
  // Keep the whole create/plan/dispatch sequence with its first writer.
  if (workActions.has(name)) return "work-handoff";
  return name;
}
const conflict = () => new HubError("CONFLICT", { key: "ai.conflict", args: [] });
const fail = (reason: string) => ({ ok: false, result: reason });
type Running = { tools: AssistantTool[]; urls: string[]; abort: AbortController };

/** No provider-specific calls. The same capability checks and version guards serve both roles. */
export class ResearchActions {
  private live = new Map<string, Running>();
  constructor(
    private store: HubStore,
    private build: Factory,
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS assistant_actions(
      turn TEXT NOT NULL REFERENCES assistant_turns(id) ON DELETE CASCADE,
      role TEXT NOT NULL,call TEXT NOT NULL,name TEXT NOT NULL,family TEXT,key TEXT NOT NULL,state TEXT NOT NULL,
      PRIMARY KEY(turn,role,call));
      CREATE TABLE IF NOT EXISTS research_action_scope(
        turn TEXT NOT NULL REFERENCES assistant_turns(id) ON DELETE CASCADE,
        question TEXT NOT NULL, PRIMARY KEY(turn,question));
      CREATE INDEX IF NOT EXISTS action_scope ON research_action_scope(question);
      CREATE INDEX IF NOT EXISTS action_claims ON assistant_actions(turn,family,key);
      UPDATE assistant_actions SET state='unknown' WHERE state='running';`);
  }
  link(turn:string, question:string) {
    this.store.db.query("INSERT OR IGNORE INTO research_action_scope VALUES(?,?)").run(turn,question);
  }
  close(job: string) {
    this.live.get(job)?.abort.abort();
    this.live.delete(job);
  }
  receipts(turn: string) {
    return this.store.db
      .query<
        ActionReceipt,
        [string]
      >("SELECT role,name,state FROM assistant_actions WHERE turn=? ORDER BY rowid")
      .all(turn);
  }
  async execute(
    turn: string,
    role: Role,
    call: string,
    tool: AssistantTool,
    args: Record<string, unknown>,
    run: () => Promise<unknown>,
  ) {
    // An unresolved write guards its own arguments, even across foreground
    // engines and turns. A different write or a read can still proceed.
    if (role === "fast" && tool.effect === "write") {
      const prior = this.store.db.query<{args:string},[string,string,string]>(`
        SELECT json_extract(c.record,'$.args') AS args FROM assistant_calls c
        JOIN assistant_turns t ON t.id=c.turn
        WHERE c.status IN ('unknown','running') AND c.id<>? AND json_extract(c.record,'$.name')=?
        AND t.conversation=(SELECT conversation FROM assistant_turns WHERE id=?)`
      ).all(call,tool.spec.name,turn);
      if (prior.some(row => canonical(JSON.parse(row.args)) === canonical(args)))
        throw new HubError("CONFLICT", {key:"native.write_uncertain", args:[]});
    }
    if (
      role === "fast" &&
      (tool.effect === "read" ||
        (!permitted.has(tool.spec.name) && !workActions.has(tool.spec.name) && !otherNoteWrites.has(tool.spec.name)) ||
        !this.store.db.query(`SELECT 1 FROM assistant_turns t
          WHERE t.id=? AND EXISTS(SELECT 1 FROM parallel_binding b WHERE b.conversation=t.conversation)`).get(turn))
    )
      return run();
    const name = tool.spec.name,
      group = tool.effect === "write" ? family(name, args) : null;
    const key = name === "capture__import_link" && group ? digest(group) : digest(canonical([name, args]));
    const owned = this.store.db.transaction(() => {
      const same = this.store.db
        .query("SELECT 1 FROM assistant_actions WHERE turn=? AND role=? AND call=?")
        .get(turn, role, call);
      if (same) throw conflict();
      // A handoff can cross multiple frontend turns. Do not retry an identical
      // effect or let parallel workers race on the same operation family.
      const related = group && this.store.db.query(
        `SELECT 1 FROM research_action_scope here
         JOIN research_action_scope other ON other.question=here.question AND other.turn<>here.turn
         JOIN assistant_actions a ON a.turn=other.turn
         WHERE here.turn=? AND a.family=? AND
           (a.state IN ('running','unknown') OR (a.state='done' AND a.key=?)) LIMIT 1`
      ).get(turn,group,key);
      const occupied = related ||
        group &&
        this.store.db
          .query(
            `SELECT 1 FROM assistant_actions WHERE turn=? AND family=?
        AND (role<>? OR key=? OR state IN ('running','unknown')) AND state IN ('running','done','unknown') LIMIT 1`,
          )
          .get(turn, group, role, key);
      this.store.db
        .query("INSERT INTO assistant_actions VALUES(?,?,?,?,?,?,?)")
        .run(turn, role, call, name, group, key, occupied ? "shared" : "running");
      return !occupied;
    })();
    if (!owned)
      return {
        submitted: false,
        coordinated: true,
        instruction:
          "Already claimed for this input. Never retry or report success without a verified receipt.",
      };
    const finish = (state: string) =>
      this.store.db
        .query("UPDATE assistant_actions SET state=? WHERE turn=? AND role=? AND call=?")
        .run(state, turn, role, call);
    try {
      const value = await run();
      finish("done");
      return value;
    } catch (error) {
      const code = error instanceof HubError ? error.code : undefined;
      finish(
        code === "CONFLICT"
          ? "conflict"
          : !group ||
              error instanceof ToolInputError ||
              code === "INVALID" ||
              code === "FORBIDDEN" ||
              code === "NOT_FOUND"
            ? "failed"
            : "unknown",
      );
      throw error;
    }
  }
  async invoke(row: Row, command: Extract<ResearchControl["command"], { op: "tool" }>, check: () => void) {
    const { turn, job } = row;
    if (this.receipts(turn).filter((a) => a.role === "research").length >= 16)
      return fail("Tool budget exhausted. Finish using verified evidence.");
    let entry = this.live.get(job);
    if (!entry) {
      const urls: string[] = [];
      entry = {
        urls,
        abort: new AbortController(),
        tools: this.build(row, async (offset) => (!offset ? urls.join("\n") : undefined)).filter(
          (tool) => !tool.ownerPrivate && permitted.has(tool.spec.name),
        ),
      };
      this.live.set(job, entry);
    }
    const { tools, abort, urls } = entry;
    if (command.name === "list")
      return { ok: true, result: JSON.stringify(tools.map((t) => t.spec)).slice(0, 60000) };
    const tool = tools.find((t) => t.spec.name === command.name);
    if (!tool) return fail("Unsupported tool. Call list for allowed tools.");
    try {
      const args = JSON.parse(command.args);
      if (!args || typeof args !== "object" || Array.isArray(args) || args.include_private)
        return fail("Expected public arguments object.");
      check();
      const request = "research:" + digest(canonical([turn, command.call]));
      const ctx = {
        actor: this.store.assistantActor().id,
        owner: row.owner,
        request,
        signal: abort.signal,
      };
      const value = await this.execute(turn, "research", command.call, tool, args, async () =>
        tool.execute(args, ctx),
      );
      check();
      if (command.name === "web__search") {
        for (const item of (value as { results?: { url: string }[] }).results ?? []) urls.push(item.url);
      }
      const text = JSON.stringify(value ?? null);
      return { ok: true, result: text.length > 60000 ? text.slice(0, 60000) + " [truncated]" : text };
    } catch (e) {
      if (e instanceof ToolInputError)
        return fail(JSON.stringify({ error: "INVALID", problem: e.problem }).slice(0, 2000));
      return fail(
        e instanceof HubError && e.code === "CONFLICT"
          ? "Conflict. Read current state and recompute. Never overwrite or repeat an uncertain write."
          : "Tool denied, invalid, or outcome unavailable. Never assume success.",
      );
    }
  }
}
