import { InboxIntentRequest, InboxIntentResult, type WorkProject } from "@lumio/schema";

export type InboxIntentEvaluator = (
  input: InboxIntentRequest,
  projects: readonly WorkProject[],
) => Promise<InboxIntentResult | undefined>;

const TASK_PATTERN = /(开会|会议|发言稿|待办|提醒|截止|明天|下周|本周|需要|准备|完成|修复|实现|提交|安排|实验|todo|fix|implement|prepare|meeting|deadline)/i;
const URL_PATTERN = /https?:\/\/\S+|arxiv\.org|doi\.org|\.pdf\b/i;
const IDEA_PATTERN = /(想法|灵感|也许|可以试试|突然想到|觉得|假设|构思|idea|maybe|what if)/i;

function extractTitle(text: string, url?: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  const raw = firstLine || url || "Untitled capture";
  return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
}

function matchProject(
  haystack: string,
  projects: readonly WorkProject[],
  currentDesk?: string,
): { id?: string; name?: string; matchedByText: boolean } {
  const lower = haystack.toLowerCase();
  let best: { project: WorkProject; score: number } | undefined;

  for (const project of projects) {
    if (project.status === "done") continue;
    let score = 0;
    const title = project.title.trim().toLowerCase();
    if (title.length >= 2 && lower.includes(title)) score += 4;
    const tokens = `${project.title} ${project.goal ?? ""} ${(project.tags ?? []).join(" ")}`
      .toLowerCase()
      .split(/[\s,，。、/|:：_-]+/)
      .filter(tok => tok.length >= 2);
    for (const tok of new Set(tokens)) {
      if (lower.includes(tok)) score += 1;
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { project, score };
    }
  }

  if (best) return { id: best.project.id, name: best.project.title, matchedByText: true };
  if (currentDesk && currentDesk !== "free") {
    const active = projects.find(p => p.id === currentDesk);
    if (active) return { id: active.id, name: active.title, matchedByText: false };
  }
  return { id: "free", name: "Free desk", matchedByText: false };
}

/**
 * Pluggable Inbox Intent Router (ADR 0104).
 * Uses `customEvaluator` when configured (e.g. fine-tuned discriminative model / Jev / LLM),
 * falling back to fast zero-latency heuristics so capture never blocks.
 */
export async function routeInboxIntent(
  raw: InboxIntentRequest,
  projects: readonly WorkProject[],
  customEvaluator?: InboxIntentEvaluator,
): Promise<InboxIntentResult> {
  const input = InboxIntentRequest.parse(raw);
  if (customEvaluator) {
    try {
      const custom = await customEvaluator(input, projects);
      if (custom) return InboxIntentResult.parse(custom);
    } catch { /* fall back to heuristic router */ }
  }

  const combined = `${input.text} ${input.url ?? ""}`.trim();
  const desk = matchProject(combined, projects, input.current_desk);
  const title = extractTitle(input.text, input.url);

  if (TASK_PATTERN.test(combined)) {
    return InboxIntentResult.parse({
      intent: "task",
      confidence: desk.matchedByText ? 0.86 : 0.78,
      suggested_title: title,
      suggested_desk: desk.id,
      suggested_desk_name: desk.name,
      reason: desk.matchedByText
        ? `Detected action/schedule cues matching project "${desk.name}". Suggested as a task.`
        : "Detected action or schedule cues. Suggested as a task.",
      evaluator: "heuristic",
    });
  }

  if (input.url || URL_PATTERN.test(combined)) {
    return InboxIntentResult.parse({
      intent: "reference",
      confidence: 0.84,
      suggested_title: title,
      suggested_desk: desk.id,
      suggested_desk_name: desk.name,
      reason: desk.matchedByText
        ? `Detected external reference matching project "${desk.name}". Suggested as reference material.`
        : "Detected external link or paper reference. Suggested as reference material.",
      evaluator: "heuristic",
    });
  }

  if (IDEA_PATTERN.test(combined)) {
    return InboxIntentResult.parse({
      intent: "idea",
      confidence: 0.76,
      suggested_title: title,
      suggested_desk: desk.id,
      suggested_desk_name: desk.name,
      reason: "Detected inspiration or concept note. Suggested as an idea note.",
      evaluator: "heuristic",
    });
  }

  return InboxIntentResult.parse({
    intent: "note",
    confidence: 0.68,
    suggested_title: title,
    suggested_desk: desk.id,
    suggested_desk_name: desk.name,
    reason: "No strong action or link cues detected. Suggested as a knowledge note.",
    evaluator: "heuristic",
  });
}
