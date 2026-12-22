import { SECURITY_REVIEW_MAX_FINDINGS, SecurityReviewRequest, SecurityReviewResult, type SecurityFinding } from "@lumio/schema";
import { readNoteForReview, showOriginal } from "@lumio/storage";
import type { WorkService } from "@lumio/work";
import type { HubConfig } from "./config.ts";
import type { HubStore } from "./store.ts";
import { assertNoteVisible } from "./trash.ts";
import { HubError } from "./errors.ts";
import { boundedText } from "./bounded-body.ts";
import { Jobs } from "./jobs.ts";

import { scanSensitive as scan, type SensitiveSection as Section } from "@lumio/foundation";
export { containsSensitiveText } from "@lumio/foundation";

async function* readSections(resource: SecurityReviewRequest, { vault, stateDir }: HubConfig, work: WorkService, store: HubStore): AsyncGenerator<Section> {
  if (resource.kind === "task") {
    const { task, comments } = work.detail(resource.ref);
    yield { field: "title", text: task.title };
    yield { field: "description", text: task.description };
    for (const comment of comments) yield { field: "comment", comment: comment.id, text: comment.body };
    return;
  }
  if (resource.kind === "job") {
    const { result } = new Jobs(store).get(resource.ref);
    for (const field of ["report", "question", "error"] as const) {
      const text = result?.[field];
      if (text) yield { field, text };
    }
    if (result?.engine) yield { field: "engine_version", text: result.engine.version };
    return;
  }
  if (!vault) throw new HubError("INVALID", { key: "knowledge.no_vault", args: [] });
  assertNoteVisible(store.db, resource.ref);
  if (resource.kind === "note") {
    const text = await readNoteForReview(vault, resource.ref, { stateDir, includePrivate: resource.include_private });
    assertNoteVisible(store.db, resource.ref);
    yield { field: "file", text };
    return;
  }
  const detail = await showOriginal(vault, resource.ref, { stateDir, readOnly: true });
  if (detail.note.id !== resource.ref) throw new HubError("NOT_FOUND", { key: "query.note_not_found_candidates_none", args: [] });
  assertNoteVisible(store.db, resource.ref);
  yield { field: "frontmatter", text: JSON.stringify(detail.frontmatter, null, 2) };
  yield { field: "body", text: detail.body };
}

export async function reviewSecurity(request: Request, config: HubConfig, work: WorkService, store: HubStore): Promise<Response> {
  const invalid = () => new HubError("INVALID", { key: "capability.invalid", args: [] });
  let input: unknown;
  try { input = JSON.parse(await boundedText(request.body, 4096)); }
  catch { throw invalid(); }
  const resource = SecurityReviewRequest.safeParse(input);
  if (!resource.success) throw invalid();
  const findings: SecurityFinding[] = [];
  let truncated = false;
  scanResource: for await (const section of readSections(resource.data, config, work, store)) {
    for (const finding of scan(section)) {
      if (findings.length === SECURITY_REVIEW_MAX_FINDINGS) {
        truncated = true;
        break scanResource;
      }
      findings.push(finding);
    }
  }
  return Response.json(SecurityReviewResult.parse({ resource: resource.data, findings, truncated }),
    { headers: { "Cache-Control": "no-store" } });
}
