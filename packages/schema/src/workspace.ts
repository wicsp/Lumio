import { z } from "zod";
import { RuntimeName, Revision } from "./common.ts";

// Virtual keys only. They are never joined to a host filesystem path.
const segment = String.raw`[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,63}`;
const file = (root: string, suffix: string) => z.string().max(240)
  .regex(new RegExp(`^${root}/(?:${segment}/){0,5}${segment}\\.${suffix}$`, "u"));
const script = file("scripts", "js");
const scratch = file("scratch", "(?:txt|json|md)");
export const SkillPath = file("skills","md");
export const WorkspacePath = z.union([script, SkillPath, scratch]);
const content = z.string().min(1).max(12000);
const input = z.string().max(8192);
const sample = z.strictObject({ input, expected: z.unknown() });
const path = WorkspacePath;
const revision = Revision;
const observed = { path, revision };
export const WorkspaceSave = z.strictObject({
  path, revision: revision.optional().describe("Omit only for a new path"),
  summary: z.string().trim().min(1).max(240), content,
  samples: z.array(sample).min(1).max(6).optional().describe("Required for scripts. String input, expected JSON value."),
}).refine(v => v.path.startsWith("scripts/") === !!v.samples, {path:["samples"],message:"Only scripts require samples"});
export const WorkspaceCommands = {
  list: z.strictObject({ query:z.string().max(160).optional(), prefix:z.string().max(240).optional(),
    offset:z.number().int().nonnegative().optional(), include_disabled:z.boolean().optional() }),
  read: z.strictObject({ path, version: revision.optional() }),
  save: WorkspaceSave,
  history: z.strictObject({ path, before:revision.optional() }),
  disable: z.strictObject(observed),
  restore: z.strictObject({ ...observed, version:revision }),
  clear: z.strictObject({ path:scratch, revision }),
  run: z.strictObject({ path:script, revision, input, runtime:RuntimeName.optional() }),
};
export type WorkspaceSave = z.infer<typeof WorkspaceSave>;
export type WorkspaceArgs = {[K in keyof typeof WorkspaceCommands]:
  {op:K} & z.infer<(typeof WorkspaceCommands)[K]>}[keyof typeof WorkspaceCommands];

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const WorkspaceProgram = z.strictObject({ content, digest, input });
export type WorkspaceProgram = z.infer<typeof WorkspaceProgram>;
export const WorkspaceResult = z.discriminatedUnion("ok",[
  z.strictObject({ok:z.literal(true), digest, json:z.string().min(1).max(8192)}),
  z.strictObject({ok:z.literal(false), digest, error:z.enum(["digest_mismatch","execution_failed","limit","invalid_result","busy"])}),
]);
export type WorkspaceResult = z.infer<typeof WorkspaceResult>;
export const WorkspaceRequest = z.strictObject({
  type:z.literal("workspace"), command:z.string().uuid(), program:WorkspaceProgram,
});
export const WorkspaceResponse = z.strictObject({
  type:z.literal("workspace_result"), command:z.string().uuid(), result:WorkspaceResult,
});
