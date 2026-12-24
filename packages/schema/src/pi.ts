import { z } from "zod";
import { TaskTopicIds } from "./work.ts";
import { AgentTarget, idOf } from "./common.ts";
import { DeviceOffset, FileSearch } from "./device-files.ts";
import { WorkspaceSave } from "./workspace.ts";
import { WritingSave } from "./shared-input.ts";
import { KnowledgeSearchArgs } from "./capabilities.ts";

// Expose only arguments valid for all public search paths. Existing typed
// note filters and longer queries remain valid for older callers.
export const PiSearchSurface = z.strictObject({
  query: z.string().trim().min(1).max(160),
  scope: z.enum(["files", "workspace"]).optional(),
});
export const PiFileSearch = FileSearch.extend({limit: KnowledgeSearchArgs.shape.limit});
export const PiDelegate = z.strictObject({
  title: z.string().trim().min(1).max(200),
  to: AgentTarget.refine(value => value.includes("@")),
  topic_ids: TaskTopicIds.optional(),
  brief: z.string().trim().max(2400).optional(),
  method: z.literal("typst").optional(),
});
export const PiHandoff = z.discriminatedUnion("kind", [
  z.strictObject({kind:z.literal("job"), task:idOf("task"), job:idOf("job"), to:AgentTarget}),
  z.strictObject({kind:z.literal("proposal"), task:idOf("task"), proposal:idOf("prop"), to:AgentTarget}),
]);

// Values are JSON, never re-tokenized as shell words or CLI flags.
export const PiInputs = {
  read: z.strictObject({
    ref: z.string().min(1).max(1024),
    offset: DeviceOffset,
    view: z.enum(["document", "original", "links", "evidence", "file"]).optional(),
  }),
  search: z.union([KnowledgeSearchArgs, PiFileSearch.extend({scope:z.literal("files")}), z.strictObject({scope:z.literal("workspace"),query:z.string().max(160)})]),
  write: z.union([WritingSave.options[0].omit({ op: true }), WorkspaceSave]),
  edit: WritingSave.options[1].omit({op:true}),
  exec: z.strictObject({
    command: z.string().min(1).max(128),
    args: z.record(z.string(), z.unknown()).optional(),
  }),
};
export const PiHelp = z.strictObject({ command: z.string().min(1).optional() });
