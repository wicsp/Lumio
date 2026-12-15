import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  type AssistantModelRequest, AssistantTurn, TurnDiagnostics, ContextTimeline,
  ContextInspectorResponse,
  type ContextInspectorBlock,
  type ContextInspectorEntry,
} from "@lumio/schema";
import { contextSnapshots, type ContextSnapshot, type SqliteAssistantStore } from "@lumio/storage";
import { en as hubEn, zh as hubZh } from "./messages.ts";

import { estimateRequestTokens as estimateTokens } from "@lumio/assistant";
export { estimateTokens };

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function commonPrefixLength(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function parseSystemBlocks(systemText: string): { stablePrefix: string; blocks: ContextInspectorBlock[] } {
  const blocks: ContextInspectorBlock[] = [];
  const lines = systemText.split("\n");
  const lastLine = lines.at(-1) ?? "";
  let tailJson: Record<string, unknown> | undefined;
  let stablePrefix = systemText;

  if (lastLine.startsWith("{") && lastLine.endsWith("}")) {
    try {
      const parsed = JSON.parse(lastLine);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        tailJson = parsed as Record<string, unknown>;
        stablePrefix = lines.slice(0, -1).join("\n");
      }
    } catch { /* treat full system text as static */ }
  }

  // Split user explicit memories if present inside the stable prefix (supports both EN and ZH headers)
  const memMarkers = [
    hubEn["\n\nMemories explicitly saved by the user:\n${0}"](""),
    hubZh["\n\nMemories explicitly saved by the user:\n${0}"](""),
  ];
  const matchedMarker = memMarkers.find(m => stablePrefix.includes(m));
  const memIdx = matchedMarker ? stablePrefix.indexOf(matchedMarker) : -1;
  if (memIdx >= 0 && matchedMarker) {
    const basePart = stablePrefix.slice(0, memIdx);
    const rest = stablePrefix.slice(memIdx + matchedMarker.length);
    const nextIdx = ["\n\nRuntime rules", "\n\nRuntime capabilities", "\n\nCurrent runtime facts"]
      .map(marker => rest.indexOf(marker))
      .filter(i => i >= 0)
      .sort((a, b) => a - b)[0];
    const memPart = nextIdx !== undefined ? rest.slice(0, nextIdx) : rest;
    const afterMem = nextIdx !== undefined ? rest.slice(nextIdx) : "";
    const staticText = basePart + afterMem;
    blocks.push({
      id: "system:static",
      label: "System Static Instructions",
      source: "system",
      cache_zone: "stable_prefix",
      tokens: estimateTokens(staticText),
      bytes: byteLen(staticText),
      content: staticText,
    });
    if (memPart.trim()) {
      blocks.push({
        id: "system:memory",
        label: "User Explicit Memories",
        source: "memory",
        cache_zone: "stable_prefix",
        tokens: estimateTokens(memPart),
        bytes: byteLen(memPart),
        content: memPart,
      });
    }
  } else if (stablePrefix.trim()) {
    blocks.push({
      id: "system:static",
      label: "System Static Instructions",
      source: "system",
      cache_zone: "stable_prefix",
      tokens: estimateTokens(stablePrefix),
      bytes: byteLen(stablePrefix),
      content: stablePrefix,
    });
  }

  if (tailJson) {
    const remaining = { ...tailJson };
    function add(id: string, label: string, source: ContextInspectorBlock["source"], value: unknown) {
      if (value == null || (Array.isArray(value) && !value.length)) return;
      const compact = JSON.stringify(value);
      blocks.push({ id: "tail:" + id, label, source, cache_zone: "dynamic_tail",
        tokens: estimateTokens(compact), bytes: byteLen(compact), content: JSON.stringify(value, null, 2) });
    }
    for (const [key, label, source, id] of [
      ["desk_index", "L0 Desk & Project Index", "l0_desk", "l0_desk"],
      ["desk_brief", "L2 Project Working Memory", "l2_brief", "l2_brief"],
      ["skill_plan", "Skill selection", "focus"], ["working_notes", "Working notes", "memory"],
      ["context_plan", "Context budget", "focus"], ["recall", "Read-only recall", "history"],
      ["observed_revisions", "Observed revisions", "focus"], ["displayed_suggestions", "Displayed suggestions", "focus"],
      ["topic_candidates", "Historical topics", "history"], ["compact_turns", "Compact turns", "history"],
      ["summaries", "Summaries", "history"], ["notices", "Notifications", "focus"],
      ["anchors", "Active resources", "focus"], ["related", "Related resources", "focus"],
    ] as const) {
      add(id ?? key, label, source, remaining[key]);
      delete remaining[key];
    }
    const { focus, focus_observation, ...turn } = remaining;
    if (focus || focus_observation) add("focus", "Page & selection", "focus", { focus, focus_observation });
    if (Object.keys(turn).length) add("turn", "Turn metadata", "focus", turn);
  }

  return { stablePrefix, blocks };
}

/**
 * Inspects persisted `assistant_contexts` snapshots for a conversation, breaking down
 * every turn/step by source, cache zone, token estimate, and consecutive prefix cache hit rate.
 */
export function inspectConversationContext(
  db: Database,
  owner: string,
  conversationId: string | undefined,
  limit = 12,
  activity?: (turn: string) => ContextInspectorEntry["activity"],
): ContextInspectorResponse {
  if (!conversationId) return ContextInspectorResponse.parse({ entries: [] });

  // Verify conversation belongs to owner
  const convRow = db
    .query<{ record: string }, [string]>("SELECT record FROM assistant_conversations WHERE id = ?")
    .get(conversationId);
  if (!convRow) return ContextInspectorResponse.parse({ conversation: conversationId, entries: [] });
  try {
    const conv = JSON.parse(convRow.record) as { owner?: string };
    if (conv.owner !== owner) return ContextInspectorResponse.parse({ entries: [] });
  } catch {
    return ContextInspectorResponse.parse({ entries: [] });
  }

  const rows = db
    .query<{ turn: string; step: number }, [string, number]>(
      `SELECT c.turn, c.step
       FROM assistant_contexts c
       JOIN assistant_turns t ON t.id = c.turn
       WHERE t.conversation = ?
       ORDER BY t.rowid DESC, c.step DESC
       LIMIT ?`,
    )
    .all(conversationId, Math.max(1, Math.min(30, limit)));

  // A legacy request window may start in the middle of an append chain.
  const selected = new Map<string, Set<number>>();
  for (const row of rows.reverse()) {
    const steps = selected.get(row.turn) ?? new Set<number>();
    selected.set(row.turn, steps.add(row.step));
  }
  function* window() {
    for (const [turn, steps] of selected) {
      for (const row of contextSnapshots(db, turn)) if (steps.has(row.step)) yield row;
    }
  }
  const entries = [...inspectRows(window())].map(({entry}) => entry).reverse();
  if (activity) {
    const seen = new Set<string>();
    for (const entry of entries) if (!seen.has(entry.turn)) {
      entry.activity = activity(entry.turn);
      seen.add(entry.turn);
    }
  }
  return ContextInspectorResponse.parse({ conversation: conversationId, entries });
}

type TimelineStep = ContextTimeline["turns"][number]["steps"][number];
type Comparison = TimelineStep["comparison"];

function comparable({ tools, messages, ...settings }: AssistantModelRequest) {
  // Compare the logical input order, not a provider-specific serialization.
  // Strip only the closing array delimiter so a message append matches in full.
  const header = JSON.stringify(settings);
  const definitions = JSON.stringify(tools);
  const text = header + "\n" + definitions + "\n" + JSON.stringify(messages).slice(0, -1);
  return { header, definitions, text };
}

interface Previous {
  turn: string;
  step: number;
  input: ReturnType<typeof comparable>;
  total: number;
  blocks: ContextInspectorBlock[];
}

function compare(previous: Previous | undefined, row: ContextSnapshot, input: ReturnType<typeof comparable>,
  total: number, blocks: ContextInspectorBlock[]): { matched: number; comparison: Comparison } {
  const within = previous?.turn === row.turn;
  if (!previous || (within ? row.step !== previous.step + 1 : row.step !== 0))
    return { matched: 0, comparison: { scope:"initial", change:"base", lost_tokens:0 } };
  const scope = within ? "within_turn" : "cross_turn";
  const sameSettings = input.header === previous.input.header;
  const n = sameSettings ? commonPrefixLength(previous.input.text, input.text) : 0;
  const appended = n === previous.input.text.length;
  const matched = Math.min(previous.total, total, appended ? previous.total :
    n === input.text.length ? total : estimateTokens(input.text.slice(0,n)));
  // The last user message can change block labels even if the wire prefix matches.
  const preserve = within && appended && previous.blocks.every((b,i) =>
    b.id === blocks[i]?.id && b.content === blocks[i]?.content && b.label === blocks[i]?.label);
  const change = !sameSettings ? "settings" : input.definitions !== previous.input.definitions ? "tools" :
    preserve ? "append" : "messages";
  return { matched, comparison:{scope, change, lost_tokens:previous.total - matched} };
}

function* inspectRows(chronological: Iterable<ContextSnapshot>,
  observe?: (row: ContextSnapshot, call: string, content: string) => void) {
  let previous: Previous | undefined;
  let prevPrefixHash = "";
  for (const row of chronological) {
    const parsed = row.request;
    if (!parsed) {
      previous = undefined;
      prevPrefixHash = "";
      continue;
    }

    const blocks: ContextInspectorBlock[] = [];
    const toolsText = parsed.tools.length > 0 ? JSON.stringify(parsed.tools) : "";
    const toolsTokens = estimateTokens(toolsText);
    if (toolsText) {
      blocks.push({
        id: "tools:schema",
        label: `Tool Schemas (${parsed.tools.length})`,
        source: "tools",
        cache_zone: "stable_prefix",
        tokens: toolsTokens,
        bytes: byteLen(toolsText),
        content: toolsText,
      });
    }

    const sysMsg = parsed.messages[0]?.role === "system" ? parsed.messages[0].content : "";
    const { stablePrefix, blocks: sysBlocks } = parseSystemBlocks(sysMsg);
    blocks.push(...sysBlocks);

    const nonSys = parsed.messages[0]?.role === "system" ? parsed.messages.slice(1) : parsed.messages;
    const lastUserIdx = nonSys.findLastIndex(m => m.role === "user");
    let userPreview = "";

    nonSys.forEach((msg, idx) => {
      const content = msg.content || (msg.tool_calls ? JSON.stringify(msg.tool_calls) : "");
      if (msg.role === "tool") {
        if (msg.tool_call_id) observe?.(row, msg.tool_call_id, content);
        blocks.push({
          id: `msg:${idx}:tool`,
          label: `L1 Tool Result (${msg.tool_call_id ?? idx})`,
          source: "tool_result",
          cache_zone: "dynamic_tail",
          tokens: estimateTokens(content),
          bytes: byteLen(content),
          content,
        });
      } else if (idx === lastUserIdx && msg.role === "user") {
        userPreview = content.replace(/\s+/g, " ").trim().slice(0, 180);
        blocks.push({
          id: `msg:${idx}:user`,
          label: "Current User Prompt",
          source: "user",
          cache_zone: "dynamic_tail",
          tokens: estimateTokens(content),
          bytes: byteLen(content),
          content,
        });
      } else {
        blocks.push({
          id: `msg:${idx}:history`,
          label: msg.role === "user" ? "History · User" : "History · Assistant",
          source: "history",
          cache_zone: "append_history",
          tokens: estimateTokens(content),
          bytes: byteLen(content),
          content,
        });
      }
    });

    const totalTokens = estimateTokens(JSON.stringify(parsed));
    const stablePrefixTokens = blocks
      .filter(b => b.cache_zone === "stable_prefix")
      .reduce((sum, b) => sum + b.tokens, 0);

    const prefixFingerprint = toolsText + "\n---\n" + stablePrefix;
    const prefixHash = shortHash(JSON.stringify([parsed.model, prefixFingerprint]));
    const input = comparable(parsed);
    const { matched: matchedTokens, comparison } = compare(previous, row, input, totalTokens, blocks);
    const hitRate = totalTokens > 0 ? matchedTokens / totalTokens : 0;
    const entry: ContextInspectorEntry = {
      turn: row.turn,
      step: row.step,
      created: row.created,
      ...(parsed.model ? { model: parsed.model } : {}),
      user_preview: userPreview || "(turn)",
      total_tokens: totalTokens,
      tools_tokens: toolsTokens,
      stable_prefix_tokens: stablePrefixTokens,
      matched_prefix_tokens: matchedTokens,
      estimated_cache_hit_rate: Number(hitRate.toFixed(3)),
      prefix_hash: prefixHash,
      prefix_matched: Boolean(prevPrefixHash && prevPrefixHash === prefixHash),
      blocks,
    };

    yield { entry, comparison, skip: comparison.change === "append" ? previous!.blocks.length : 0 };
    previous = { turn:row.turn, step:row.step, input, total:totalTokens, blocks };
    prevPrefixHash = prefixHash;
  }
}

type DiagnosticTurn = TurnDiagnostics["turns"][number];
const callSchema = TurnDiagnostics.shape.turns.element.shape.calls.element.shape;

type CallIndex = Map<string, DiagnosticTurn["calls"][number]>;

function turnActivity(store: SqliteAssistantStore, turn: string, index: CallIndex): DiagnosticTurn["calls"] {
  const records = store.calls(turn);
  return store.inspectorActivity(turn).map((entry, i) => {
    const record = records[i]!;
    const timing = { created: record.created, finished: record.finished };
    if (entry.name === "private") return { ...entry, ...timing };
    const skill = entry.name === "skill__load" ? callSchema.skill.safeParse(record.args.skill).data : undefined;
    const code = entry.status === "failed"
      ? callSchema.code.safeParse((record.result as { code?: unknown } | null)?.code).data : undefined;
    const summary = { ...entry, ...timing, skill, code };
    index.set(record.id, summary);
    return summary;
  });
}

function blockMetrics({ content, label, ...metrics }: ContextInspectorBlock) {
  if (metrics.id === "tail:recall") {
    try {
      const value = JSON.parse(content);
      if (Array.isArray(value?.entries) && value.entries.every((v: { first_message?: unknown }) =>
        typeof v?.first_message === "string" && v.first_message.startsWith("amsg_")))
        return { ...metrics, recall_count: value.entries.length };
    } catch { /* A malformed index can still be measured. */ }
  }
  return metrics;
}

export function exportTurnDiagnostics(db: Database, store: SqliteAssistantStore, owner: string,
  conversation: string | undefined, count: number, text: boolean, timeline?: Map<string, TimelineStep[]>): TurnDiagnostics {
  const turns = new Map<string, DiagnosticTurn>();
  const indices = new Map<string, CallIndex>();
  const eligible = new Set<string>();
  const result = { format: "lumio.turn-diagnostics" as const, version: 1 as const, turns: [] as DiagnosticTurn[] };
  if (!conversation || store.conversation(conversation)?.owner !== owner || store.trash(conversation)) return result;
  const recent = db.query<{record:string}, [string, number]>(
    "SELECT record FROM assistant_turns WHERE conversation=? ORDER BY rowid DESC LIMIT ?"
  ).all(conversation, count).reverse();
  for (const row of recent) {
    const { id, status, created, finished, request_id } = AssistantTurn.parse(JSON.parse(row.record));
    const index: CallIndex = new Map();
    indices.set(id, index);
    if (text && status !== "running") {
      const receipt = store.receipt(owner, request_id);
      if (receipt?.turn === id) {
        try {
          const input = JSON.parse(receipt.input);
          if (input?.conversation === conversation && !input.glance && !input.capture &&
              !input.journal_range && !input.personal_edit && !input.record_idea) eligible.add(id);
        } catch { /* Unrecognized request receipts cannot authorize transcript export. */ }
      }
    }
    turns.set(id, { turn: id, status, created, finished, snapshots: 0, calls: turnActivity(store, id, index),
      steps: [], transcript: text ? "omitted" : "off" });
  }
  function* snapshots() {
    for (const turn of turns.values()) {
      for (const row of contextSnapshots(db, turn.turn)) {
        turn.snapshots++;
        yield row;
      }
    }
  }
  const observed = inspectRows(snapshots(), (row, id, content) => {
    const call = indices.get(row.turn)?.get(id);
    if (!call || call.first_result_step !== undefined) return;
    call.first_result_step = row.step;
    if (call.name === "history__recall") {
      try {
        const value = JSON.parse(content);
        if (Array.isArray(value?.entries) && !value.see) call.recall_count = value.entries.length;
      } catch { /* No count for an unavailable result. */ }
    }
  });
  for (const { entry, comparison, skip } of observed) {
    const { turn, user_preview, blocks, ...step } = entry;
    if (timeline) {
      const steps = timeline.get(turn) ?? [];
      steps.push({ ...entry, comparison, blocks:blocks.slice(skip) });
      timeline.set(turn,steps);
    }
    turns.get(turn)!.steps.push({ ...step, blocks: blocks.map(blockMetrics) });
  }
  for (const turn of turns.values()) {
    if (eligible.has(turn.turn) && !turn.calls.some(c => c.name === "private") &&
        turn.steps.length === turn.snapshots && turn.steps.every(s => s.blocks.some(b => b.source === "user"))) {
      turn.question = store.userMessage(conversation, turn.turn)?.content;
      if (turn.status === "done") turn.answer = store.answerForTurn(conversation, turn.turn)?.content;
      turn.transcript = "included";
    }
    result.turns.push(turn);
  }
  return TurnDiagnostics.parse(result);
}

// The export projection always discards block text. Only the explicit inspector
// view receives the same content as the older per-request inspector.
export function inspectTurns(db: Database, store: SqliteAssistantStore, owner: string,
  conversation: string | undefined, count: number): ContextTimeline {
  const steps = new Map<string, TimelineStep[]>();
  const report = exportTurnDiagnostics(db, store, owner, conversation, count, true, steps);
  return ContextTimeline.parse({ turns:report.turns.map(turn => ({
    ...turn, steps:steps.get(turn.turn) ?? [],
  })) });
}
