import { text as msg } from "./messages.ts";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { JobAccess, JobAccount, JobResult, JobSpec, RuntimeHeartbeat } from "@lumio/schema";
import { RuntimeError } from "./config.ts";

export type LocalJob = { spec: JobSpec; state: "queued" | "running" | "finished"; acked: number; pid: number | null; started: string | null };
export class Queue {
  readonly db: Database;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "runtime.sqlite");
    this.db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS queue (id TEXT PRIMARY KEY, spec TEXT NOT NULL, state TEXT NOT NULL, acked INTEGER NOT NULL DEFAULT 0, pid INTEGER, started TEXT);
      CREATE TABLE IF NOT EXISTS job_accounts (job TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS job_access (job TEXT PRIMARY KEY, access TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY REFERENCES queue(id), result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reading_outputs (job TEXT PRIMARY KEY, output TEXT NOT NULL);`);
  }
  jobs(): LocalJob[] {
    return this.db.query<{ spec: string; state: LocalJob["state"]; acked: number; pid: number | null; started: string | null }, []>("SELECT * FROM queue ORDER BY rowid").all()
      .map((r) => ({ ...r, spec: JobSpec.parse(JSON.parse(r.spec)) }));
  }
  receive(specs: JobSpec[], access: JobAccess[] = [], accounts: JobAccount[] = []) {
    this.db.transaction(() => {
      for (const value of access) {
        const credential = JobAccess.parse(value);
        if (!specs.some(spec => spec.id === credential.job && spec.run.kind === "agent")) throw new RuntimeError(msg("queue.invalid_access"));
        const existing = this.jobs().find(job => job.spec.id === credential.job);
        if (!existing || existing.state === "queued") this.db.query("INSERT OR REPLACE INTO job_access VALUES(?,?)").run(credential.job, JSON.stringify(credential));
      }
      const bindings = new Map<string, JobAccount>();
      for (const value of accounts) {
        const binding = JobAccount.parse(value);
        const spec = specs.find(job => job.id === binding.job);
        if (bindings.has(binding.job) || spec?.run.kind !== "agent" || spec.run.engine !== "codex" || !spec.run.interaction)
          throw new RuntimeError(msg("queue.invalid_access"));
        bindings.set(binding.job, binding);
      }
      for (const spec of specs) {
        const existing = this.jobs().find((j) => j.spec.id === spec.id);
        const binding = bindings.get(spec.id);
        if (existing && existing.state !== "finished" && JSON.stringify(this.account(spec.id)) !== JSON.stringify(binding))
          throw new RuntimeError(msg("queue.invalid_access"));
        if (!existing && binding) this.db.query("INSERT INTO job_accounts VALUES (?,?)").run(spec.id, JSON.stringify(binding));
        if (existing && JSON.stringify(existing.spec) !== JSON.stringify(spec)) throw new RuntimeError(msg("queue.hub_redelivered_a_different_job"));
        this.db.query("INSERT OR IGNORE INTO queue(id,spec,state) VALUES (?,?,'queued')").run(spec.id, JSON.stringify(spec));
      }
    })();
  }
  account(id: string): JobAccount | undefined {
    const row = this.db.query<{ record: string }, [string]>("SELECT record FROM job_accounts WHERE job=?").get(id);
    return row ? JobAccount.parse(JSON.parse(row.record)) : undefined;
  }
  access(id: string): JobAccess | undefined {
    const row = this.db.query<{ access: string }, [string]>("SELECT access FROM job_access WHERE job=?").get(id);
    return row ? JobAccess.parse(JSON.parse(row.access)) : undefined;
  }
  clearAccess(id: string) { this.db.query("DELETE FROM job_access WHERE job=?").run(id); }
  ack(ids: string[]) { this.db.transaction(() => { for (const id of ids) this.db.query("UPDATE queue SET acked=1 WHERE id=?").run(id); })(); }
  start(id: string, started: string) { this.db.query("UPDATE queue SET state='running', started=? WHERE id=?").run(started, id); }
  pid(id: string, pid: number) { this.db.query("UPDATE queue SET pid=? WHERE id=?").run(pid, id); }
  finish(result: JobResult, readingOutput?: string) {
    const parsed = JobResult.parse(result);
    this.db.transaction(() => {
      if (readingOutput && parsed.status === "done")
        this.db.query("INSERT INTO reading_outputs VALUES(?,?)").run(parsed.job,readingOutput);
      this.db.query("INSERT INTO outbox VALUES (?,?)").run(parsed.job, JSON.stringify(parsed));
      this.db.query("UPDATE queue SET state='finished',pid=NULL WHERE id=?").run(parsed.job);
      this.clearAccess(parsed.job);
      this.db.query("DELETE FROM job_accounts WHERE job=?").run(parsed.job);
    })();
  }
  readingOutput(job: string) {
    return this.db.query<{output:string},[string]>("SELECT output FROM reading_outputs WHERE job=?").get(job)?.output;
  }
  settleReading(result: JobResult) {
    this.db.transaction(() => {
      this.db.query("UPDATE outbox SET result=? WHERE id=?").run(JSON.stringify(JobResult.parse(result)),result.job);
      this.db.query("DELETE FROM reading_outputs WHERE job=?").run(result.job);
    })();
  }
  outbox(): JobResult[] { return this.db.query<{ result: string }, []>("SELECT result FROM outbox ORDER BY rowid").all().map((r) => JobResult.parse(JSON.parse(r.result))); }
  delivered(id: string) { this.db.query("DELETE FROM outbox WHERE id=?").run(id); }
  heartbeat() { const jobs = this.jobs(); return RuntimeHeartbeat.parse({ running: jobs.filter((j) => j.state === "running").map((j) => j.spec.id), queued: jobs.filter((j) => j.state === "queued").map((j) => j.spec.id), outbox: this.outbox().length }); }
  close() { this.db.close(); }
}
