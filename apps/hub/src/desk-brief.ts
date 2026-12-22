import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { AssistantModelResponse, DeskBrief, type DeskPaperRef, type Job, type WorkProject, type WorkTask } from "@lumio/schema";
import type { AIConfigurationService } from "./ai-config.ts";

export interface DeskBriefInputs {
  project?: WorkProject;
  tasks: readonly WorkTask[];
  jobs: readonly Job[];
  papers: readonly DeskPaperRef[];
}

/** Select before limiting. Explicit project snapshots (including null) take
 * precedence over a task's current project. Unknown task ownership fails closed. */
export function scopeDeskBrief(deskId: string, input: DeskBriefInputs): DeskBriefInputs {
  const { project, papers } = input;
  if ((project?.id ?? "free") !== deskId) throw new Error("Invalid desk scope");
  const tasks = input.tasks.filter(t => (t.project ?? "free") === deskId);
  const ids = new Set(tasks.map(t => t.id));
  const jobs = input.jobs.filter(job => {
    if (job.project !== undefined) return (job.project ?? "free") === deskId;
    const task = job.spec.source?.task;
    return task ? ids.has(task) : deskId === "free";
  });
  const time = (job: Job) => Date.parse(job.result?.finished ?? job.spec.created);
  jobs.sort((a, b) => time(b) - time(a) || b.spec.id.localeCompare(a.spec.id));
  return { project, tasks, jobs: jobs.slice(0, 5), papers };
}

export function briefInputsFor(desk: string, work: { projects(): readonly WorkProject[]; tasks(): readonly WorkTask[] },
  runs: { list(): readonly Job[] }, papers: readonly DeskPaperRef[]) {
  const project = desk === "free" ? undefined : work.projects().find(p => p.id === desk);
  if (!project && desk !== "free") return;
  return scopeDeskBrief(desk, { project, tasks: work.tasks(), jobs: runs.list(), papers });
}

export function readDeskBrief(store: import("./desk-store.ts").DeskStore, owner: string, desk: string, input: DeskBriefInputs, cache = true) {
  const key = briefFingerprint(input);
  const current = store.getBrief(owner, desk, key);
  if (current) return current;
  const fresh = buildHeuristicBrief(desk, input);
  return cache ? store.putBrief(owner, fresh, key) : fresh;
}

export function briefFingerprint(input: DeskBriefInputs) {
  const { project, tasks, jobs, papers } = input;
  return createHash("sha256").update(JSON.stringify([
    project?.revision, papers, tasks.map(t => [t.id, t.revision, t.blocked_by]),
    jobs.map(j => [j.spec.id, j.status, j.result?.finished, j.result?.report?.slice(0, 180)]),
  ])).digest("hex");
}

export function buildHeuristicBrief(
  deskId: string,
  inputs: DeskBriefInputs,
  now = new Date().toISOString(),
): DeskBrief {
  const { project, tasks: scopedTasks, jobs, papers } = scopeDeskBrief(deskId, inputs);
  const open = scopedTasks.filter(t => t.outcome === "open" && t.turn.reason !== "idle");
  const needs = open.filter(t => t.turn.holder === "human" && (t.turn.reason === "answer" || t.turn.reason === "review" || t.turn.reason === "failed"));
  const blocked = open.filter(t => Boolean(t.blocked_by?.length));
  const ready = open.filter(t => !t.blocked_by?.length && !needs.includes(t));

  const recentJobs = jobs.slice(0, 3);
  const completedJobs = recentJobs.filter(j => j.status === "done" || j.status === "failed");

  const deskLabel = project ? project.title : "Free Desk";
  const paperNames = papers.map(p => p.title || p.id).slice(0, 4);

  const summary = project?.goal?.trim()
    ? `${deskLabel}: ${project.goal.trim()} (${open.length} open tasks, ${papers.length} papers on desk).`
    : `${deskLabel}: ${open.length} open tasks and ${papers.length} open papers${paperNames.length ? ` (${paperNames.join(", ")})` : ""}.`;

  const recentParts: string[] = [];
  if (completedJobs.length > 0) {
    recentParts.push(`${completedJobs.length} recent agent run(s) finished (${completedJobs.map(j => j.status).join(", ")}).`);
  }
  if (needs.length > 0) {
    recentParts.push(`${needs.length} task(s) waiting for your review/reply: ${needs.slice(0, 2).map(t => t.title).join("; ")}.`);
  }
  if (blocked.length > 0) {
    recentParts.push(`${blocked.length} task(s) waiting on prerequisites.`);
  }
  const recent_changes = recentParts.length > 0 ? recentParts.join(" ") : "No recent background runs or pending reviews.";

  const suggested_next = needs[0]
    ? `Review or answer "${needs[0].title}".`
    : ready[0]
      ? `Continue "${ready[0].title}" or delegate it to an agent.`
      : papers[0]
        ? `Continue reading "${papers[0].title || papers[0].id}".`
        : "Bring a note or task onto this desk to begin.";

  return DeskBrief.parse({
    desk_id: deskId,
    summary: summary.slice(0, 600),
    recent_changes: recent_changes.slice(0, 600),
    suggested_next: suggested_next.slice(0, 400),
    evaluator: "heuristic",
    updated: now,
  });
}

function summaryProfileId(db: Database, owner: string): string | undefined {
  try {
    const row = db
      .query<{ profile: string }, [string]>("SELECT profile FROM knowledge_ai_bindings WHERE owner = ? AND purpose = 'knowledge.summary'")
      .get(owner);
    return row?.profile;
  } catch {
    return undefined;
  }
}

/**
 * Generates an L2 working-memory DeskBrief using the user's configured lightweight summary model
 * (`knowledge.summary`), falling back cleanly to deterministic rule synthesis when unconfigured.
 */
export async function generateDeskBrief(
  owner: string,
  deskId: string,
  inputs: DeskBriefInputs,
  deps: { db: Database; ai?: AIConfigurationService },
  now = new Date().toISOString(),
): Promise<DeskBrief> {
  inputs = scopeDeskBrief(deskId, inputs);
  const fallback = buildHeuristicBrief(deskId, inputs, now);
  const profileId = deps.ai ? summaryProfileId(deps.db, owner) : undefined;
  if (!profileId || !deps.ai) return fallback;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const provider = deps.ai.model(owner, profileId);
    const contextJson = JSON.stringify({
      desk: inputs.project ? { title: inputs.project.title, goal: inputs.project.goal, status: inputs.project.status } : { title: "Free Desk" },
      open_papers: inputs.papers.map(p => ({ kind: p.kind, title: p.title || p.id })),
      tasks: inputs.tasks
        .filter(t => (inputs.project ? t.project === inputs.project.id : !t.project) && t.outcome === "open")
        .slice(0, 10)
        .map(t => ({ title: t.title, turn: t.turn, blocked: Boolean(t.blocked_by?.length) })),
      recent_runs: inputs.jobs.slice(0, 5).map(j => ({ status: j.status, report: j.result?.report?.slice(0, 180) })),
    });
    const reply = AssistantModelResponse.parse(
      await provider.model.complete(
        {
          ...provider.settings,
          tools: [],
          messages: [
            {
              role: "system",
              content:
                "You maintain a concise working-memory handoff card for a research desk. Reply ONLY with a JSON object having keys summary, recent_changes, suggested_next (each 1-2 short sentences, matching the language of the project titles/tasks).",
            },
            { role: "user", content: contextJson },
          ],
        },
        { signal: controller.signal, token() {} },
      ),
    );
    const raw = reply.content.trim().replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(raw) as Partial<{ summary: string; recent_changes: string; suggested_next: string }>;
    if (parsed.summary && typeof parsed.summary === "string") {
      return DeskBrief.parse({
        desk_id: deskId,
        summary: parsed.summary.trim().slice(0, 600),
        recent_changes: (parsed.recent_changes ?? fallback.recent_changes).trim().slice(0, 600),
        suggested_next: (parsed.suggested_next ?? fallback.suggested_next).trim().slice(0, 400),
        evaluator: "model",
        updated: now,
      });
    }
  } catch {
    // Fallback gracefully to deterministic brief
  } finally {
    clearTimeout(timer);
  }
  return fallback;
}
