import { FileCitation, DeviceFileResult, type AssistantToolCall, type FileHit, type MaintenancePlan } from "@lumio/schema";
import { contextSnapshots } from "@lumio/storage";
import type { Database } from "bun:sqlite";
import { containsSensitiveText } from "./security-review.ts";
import { conflict } from "./revisions.ts";

export type FileSource = Pick<FileHit, "source" | "name"> & { ref: string; read: boolean };

// Only the broker creates these records. Keep no file contents or search strings.
export class TurnFiles {
  private turns = new Map<string, Map<string, FileSource>>();

  record(owner: string, turn: string, hits: (FileHit & { ref: string })[]) {
    const key = owner + ":" + turn;
    const files = this.turns.get(key) ?? new Map<string, FileSource>();
    for (const { source, name, ref, text, verification } of hits) {
      if (verification !== "content" || !FileCitation.safeParse(ref).success ||
          /[\x00-\x1f`]|\{\{|\}\}/.test(name) || containsSensitiveText(name) || containsSensitiveText(source)) continue;
      if (files.size >= 96 && !files.has(ref)) continue;
      files.set(ref, { source, name, ref, read: !!text?.trim() || !!files.get(ref)?.read });
    }
    if (!files.size) return;
    this.turns.set(key, files);
    if (this.turns.size > 128) this.turns.delete(this.turns.keys().next().value!);
  }

  // After a restart use only successful file tool receipts for this exact turn.
  // Never infer evidence from assistant prose, chat history, or user-provided IDs.
  recover(db: Database, owner: string, turn: string, calls: AssistantToolCall[]) {
    if (this.turns.has(owner + ":" + turn)) return;
    const pending = new Set(calls.filter(c => c.turn === turn && c.status === "succeeded" &&
      ["knowledge__note__search", "files__search", "files__read"].includes(c.name)).map(c => c.id));
    if (!pending.size) return;
    for (const { request } of contextSnapshots(db, turn)) {
      for (const msg of request?.messages ?? []) {
        if (msg.role !== "tool" || !msg.tool_call_id || !pending.delete(msg.tool_call_id)) continue;
        try {
          const { files, coverage } = JSON.parse(msg.content);
          const result = DeviceFileResult.safeParse({ devices: [], coverage, files });
          if (result.success) this.record(owner, turn, result.data.files);
        } catch { /* A truncated or non-file response supplies no provenance. */ }
      }
      if (!pending.size) break;
    }
  }

  list(owner: string, turns: string[]) {
    const unique = new Map<string, FileSource>();
    for (const turn of turns) {
      for (const [ref, hit] of this.turns.get(owner + ":" + turn) ?? []) {
        if (!unique.get(ref)?.read) unique.set(ref, hit);
      }
    }
    return [...unique.values()];
  }
}

export function citeFile(file: FileSource) {
  return "`" + file.source + " / " + file.name + "` · `" + file.ref + "`";
}

// The model selects evidence, but never constructs a device ID, key or revision.
// A path is an exact identifier within this set, never a fuzzy filename match.
export function bindFiles(text: string, files: FileSource[], previous = "") {
  const index = new Map<string, FileSource | null>();
  for (const file of files) {
    for (const key of [file.name, file.source + " / " + file.name]) {
      index.set(key, index.has(key) ? null : file);
    }
  }
  const existing = new Map<string, string | null>();
  for (const [pair, label, ref] of previous.matchAll(/`([^`\n]+)` · `(file:[^`\n]+)`/g)) {
    if (!FileCitation.safeParse(ref).success) continue;
    const name = label!.replace(/^[^/]+ \/ /, "");
    for (const key of new Set([label!, name])) {
      existing.set(key, existing.has(key) && existing.get(key) !== pair ? null : pair);
    }
  }
  return text.replace(/^```[^\n]*\n[\s\S]*?^```\s*$|\{\{file:(\d+)\}\}|`([^`\n]+)`(?: · `(file:[^`\n]+)`)?/gm,
    (whole, slot: string | undefined, label: string | undefined, ref: string | undefined) => {
      if (slot !== undefined) return citeFile(files[Number(slot)] ?? conflict());
      if (!label) return whole;
      if (ref) {
        if (previous.includes(whole)) return whole;
        return citeFile(files.find(f => f.ref === ref && (f.name === label || f.source + " / " + f.name === label)) ?? conflict());
      }
      if (existing.has(label)) return existing.get(label) ?? whole;
      const match = index.get(label);
      return match ? citeFile(match) : whole;
    });
}

export function bindPlanFiles(plan: MaintenancePlan, files: FileSource[]) {
  if (plan.create) plan.create.body = bindFiles(plan.create.body, files);
  for (const edit of plan.edits) edit.text = bindFiles(edit.text, files, edit.replace);
}
