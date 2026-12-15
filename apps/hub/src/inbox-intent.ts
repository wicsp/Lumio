import { InboxIntentRequest, InboxIntentResult, type WorkProject } from "@lumio/schema";

export type InboxIntentEvaluator = (
  input: InboxIntentRequest,
  projects: readonly WorkProject[],
) => Promise<InboxIntentResult | undefined>;

function extractTitle(text: string, url?: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  const raw = firstLine || url || "Untitled capture";
  return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
}

export async function routeInboxIntent(
  raw: InboxIntentRequest,
  projects: readonly WorkProject[],
  customEvaluator?: InboxIntentEvaluator,
): Promise<InboxIntentResult> {
  const input = InboxIntentRequest.parse(raw);
  if (customEvaluator) {
    try {
      const custom = await customEvaluator(input, projects);
      if (custom?.evaluator === "model") return InboxIntentResult.parse(custom);
    } catch { /* Capture remains available without a classification. */ }
  }

  // Keep the legacy response shape. Zero confidence means no routing decision.
  return InboxIntentResult.parse({
    intent: input.url ? "reference" : "note",
    confidence: 0,
    suggested_title: extractTitle(input.text, input.url),
    reason: "Saved without classification.",
    evaluator: "heuristic",
  });
}
