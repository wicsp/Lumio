import { z } from "zod";
import { DeviceOffset } from "./device-files.ts";
import { WorkspaceSave } from "./workspace.ts";
import { WritingSave } from "./shared-input.ts";
import { KnowledgeSearchArgs } from "./capabilities.ts";

// Values are JSON, never re-tokenized as shell words or CLI flags.
export const PiInputs = {
  read: z.strictObject({
    ref: z.string().min(1).max(1024),
    offset: DeviceOffset,
    view: z.enum(["document", "original", "links", "evidence", "file"]).optional(),
  }),
  search: z.union([KnowledgeSearchArgs, z.strictObject({scope:z.literal("files"),query:z.string().trim().min(1).max(512)}), z.strictObject({scope:z.literal("workspace"),query:z.string().max(160)})]),
  write: z.union([WritingSave.options[0].omit({ op: true }), WorkspaceSave]),
  edit: WritingSave.options[1].omit({op:true}),
  exec: z.strictObject({
    command: z.string().min(1).max(128),
    args: z.record(z.string(), z.unknown()).optional(),
  }),
};
export const PiHelp = z.strictObject({ command: z.string().min(1).optional() });
