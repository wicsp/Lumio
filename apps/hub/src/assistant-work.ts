import { WorkReply, type Job } from "@lumio/schema";
import type { HubStore } from "./store.ts";
import type { HubConfig } from "./config.ts";

type Source = { owner: string; turn: string };
type Route = Source & { task: string; direct: boolean };
type Link = { job: string; turn: string; request: string; task: string; title: string; round: number };

/** A synchronous Work command owns the dispatch scope. No model-supplied permission flags. */
export class AssistantWork {
  private active?: Route;
  constructor(private hub: HubStore, private config: HubConfig) {
    hub.db.exec(`CREATE TABLE IF NOT EXISTS assistant_work_jobs(
      job TEXT PRIMARY KEY, turn TEXT NOT NULL REFERENCES assistant_turns(id) ON DELETE CASCADE,
      task TEXT NOT NULL, title TEXT NOT NULL, round INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS assistant_work_turn ON assistant_work_jobs(turn);
      CREATE TABLE IF NOT EXISTS assistant_work_proposals(
      proposal TEXT PRIMARY KEY REFERENCES proposals(id) ON DELETE CASCADE,
      turn TEXT NOT NULL REFERENCES assistant_turns(id) ON DELETE CASCADE);`);
  }

  // Only the internal tool closure supplies a turn. Check its ownership before binding.
  route(source: Source | undefined, task: string, direct: boolean): Route | undefined {
    if (!source?.turn || !this.hub.db.query(
      "SELECT 1 FROM assistant_requests WHERE owner=? AND turn=?").get(source.owner, source.turn)) return;
    return { ...source, task, direct };
  }

  proposed(id: string, route?: Route) {
    if (route) this.hub.db.query("INSERT INTO assistant_work_proposals VALUES(?,?)").run(id, route.turn);
  }

  approved(id: string, task: string, owner: string) {
    const saved = this.hub.db.query<{turn:string},[string]>(
      "SELECT turn FROM assistant_work_proposals WHERE proposal=?").get(id);
    return saved ? this.route({ owner, turn: saved.turn }, task, false) : undefined;
  }

  follow(job?: string, owner?: string): Route | undefined {
    if (!job) return;
    const source = this.hub.db.query<Source & {task: string},[string]>(`
      SELECT c.owner,w.turn,w.task FROM assistant_work_jobs w JOIN assistant_turns t ON t.id=w.turn
      JOIN assistant_conversations c ON c.id=t.conversation WHERE w.job=?`).get(job);
    // A continuation inherits the destination of its report, never a capability.
    if (source && (!owner || source.owner === owner)) return { ...source, direct:false };
  }

  dispatch<T>(route: Route | undefined, command: () => T): T {
    const prior = this.active;
    this.active = route;
    try { return command(); } finally { this.active = prior; }
  }

  trusted(task: string, runtime: string, engine: string) {
    const origin = this.active;
    return origin?.direct && origin.owner === this.config.assistantWorkOwner && origin.task === task &&
      this.config.assistantWorkRuntime === runtime && this.config.assistantWorkEngine === engine;
  }

  bind(job: Job, task: string, title: string, round: number) {
    if (this.active?.task !== task) return;
    this.hub.db.query("INSERT INTO assistant_work_jobs VALUES(?,?,?,?,?)")
      .run(job.spec.id, this.active.turn, task, title.slice(0,160), round);
  }

  /** One projection per Job. Preserve chat and tool receipts verbatim, even on replay. */
  replies(owner: string, conversation: string, turns?: string[]): WorkReply[] {
    if (turns && !turns.length) return [];
    const rows = this.hub.db.query<Link, [string,string,string|null]>(`
      SELECT w.*, r.request FROM assistant_work_jobs w
      JOIN assistant_turns t ON t.id=w.turn
      JOIN assistant_requests r ON r.turn=t.id AND r.request=json_extract(t.record,'$.request_id')
      WHERE r.owner=? AND t.conversation=? AND NOT EXISTS
        (SELECT 1 FROM assistant_trash WHERE id=t.conversation)
      AND (?3 IS NULL OR w.turn IN (SELECT value FROM json_each(?3)))
      ORDER BY w.rowid DESC LIMIT 40`).all(owner, conversation, turns ? JSON.stringify(turns) : null);
    return rows.flatMap(row => {
      const job = this.hub.executionStore.get(row.job);
      if (!job) return [];
      const result = job.result;
      const text = result?.question?.trim() || result?.error?.trim() || result?.report?.trim();
      const summary = text && text.length > 480 ? text.slice(0,479) + "…" : text;
      return [WorkReply.parse({ task: row.task, job: row.job, round: row.round, title: row.title,
        request_id: row.request, status: job.status, finished: result?.finished, summary })];
    });
  }
}
