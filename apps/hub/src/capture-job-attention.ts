import type { Database } from "bun:sqlite";

export const transcriptionAuditPrefix = "transcription:";
const predicate = "operation = 'inbox.extract' AND authorization = 'allow'";

// Use the dispatch receipt, which survives capture failure and command path changes.
export function captureTranscriptionJobs(db: Database): string[] {
  return db.query<{ execution_result: string }, []>(
    `SELECT DISTINCT execution_result FROM audit
      WHERE ${predicate} AND execution_result GLOB '${transcriptionAuditPrefix}job_*'`,
  ).all().map(row => row.execution_result.slice(transcriptionAuditPrefix.length));
}

export function isCaptureTranscriptionJob(db: Database, id: string): boolean {
  return !!db.query(`SELECT 1 FROM audit WHERE ${predicate} AND execution_result = ? LIMIT 1`).get(transcriptionAuditPrefix + id);
}

export const retainedCaptureJobNotice = `NOT EXISTS (
  SELECT 1 FROM audit WHERE ${predicate}
    AND audit.execution_result = '${transcriptionAuditPrefix}' || substr(workbench_notices.event, 6)
)`;
