import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  AssistantModelRequest,
  ContextInspectorResponse,
  type ContextInspectorBlock,
  type ContextInspectorEntry,
} from "@lumio/schema";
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
    if (tailJson.desk_index) {
      const text = JSON.stringify(tailJson.desk_index, null, 2);
      blocks.push({
        id: "tail:l0_desk",
        label: "L0 Desk & Project Index",
        source: "l0_desk",
        cache_zone: "dynamic_tail",
        tokens: estimateTokens(text),
        bytes: byteLen(text),
        content: text,
      });
    }
    if (tailJson.desk_brief) {
      const text = JSON.stringify(tailJson.desk_brief, null, 2);
      blocks.push({
        id: "tail:l2_brief",
        label: "L2 Project Working Memory",
        source: "l2_brief",
        cache_zone: "dynamic_tail",
        tokens: estimateTokens(text),
        bytes: byteLen(text),
        content: text,
      });
    }
    for (const [key, label] of [["skill_plan","Skill selection"],["working_notes","Working notes"],["context_plan", "Context budget"], ["recall", "Read-only recall"], ["observed_revisions", "Observed revisions"], ["displayed_suggestions", "Displayed suggestions"]] as const) {
      if (tailJson[key] === undefined || (Array.isArray(tailJson[key]) && !tailJson[key].length)) continue;
      const text = JSON.stringify(tailJson[key], null, 2);
      blocks.push({ id: "tail:" + key, label, source: key === "working_notes" ? "memory" : key === "recall" ? "history" : "focus",
        cache_zone: "dynamic_tail", tokens: estimateTokens(JSON.stringify(tailJson[key])), bytes: byteLen(JSON.stringify(tailJson[key])), content: text });
      delete tailJson[key];
    }
    const restFocus: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tailJson)) {
      if (k !== "desk_index" && k !== "desk_brief") restFocus[k] = v;
    }
    if (Object.keys(restFocus).length > 0) {
      const text = JSON.stringify(restFocus, null, 2);
      blocks.push({
        id: "tail:focus",
        label: "Focus, Selection & Turn Metadata",
        source: "focus",
        cache_zone: "dynamic_tail",
        tokens: estimateTokens(text),
        bytes: byteLen(text),
        content: text,
      });
    }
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
    .query<{ turn: string; step: number; request: string; created: string }, [string, number]>(
      `SELECT c.turn, c.step, c.request, c.created
       FROM assistant_contexts c
       JOIN assistant_turns t ON t.id = c.turn
       WHERE t.conversation = ?
       ORDER BY c.created DESC, c.step DESC
       LIMIT ?`,
    )
    .all(conversationId, Math.max(1, Math.min(30, limit)));

  // Process chronologically so we can compare each request against the immediately preceding one
  const chronological = [...rows].reverse();
  const entries: ContextInspectorEntry[] = [];
  let previousModel: string | undefined;
  let previousPrefix = "";
  let prevPrefixHash = "";

  const latest = new Map(chronological.map(row => [row.turn, row.step]));
  for (const row of chronological) {
    let parsed: AssistantModelRequest;
    try {
      parsed = AssistantModelRequest.parse(JSON.parse(row.request));
    } catch {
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
    // Measure only the comparable static prefix, once. The dynamic system
    // tail precedes history and the provider's actual cache state is unknown.
    const matchedChars = previousModel === parsed.model ? commonPrefixLength(previousPrefix, prefixFingerprint) : 0;
    const matchedTokens = matchedChars === prefixFingerprint.length ? stablePrefixTokens
      : Math.min(stablePrefixTokens, estimateTokens(prefixFingerprint.slice(0, matchedChars)));
    const hitRate = totalTokens > 0 ? Math.min(1, matchedTokens / totalTokens) : 0;

    entries.push({
      turn: row.turn,
      ...(activity && latest.get(row.turn) === row.step && { activity: activity(row.turn) }),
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
    });

    previousModel = parsed.model;
    previousPrefix = prefixFingerprint;
    prevPrefixHash = prefixHash;
  }

  return ContextInspectorResponse.parse({
    conversation: conversationId,
    entries: entries.reverse(),
  });
}
