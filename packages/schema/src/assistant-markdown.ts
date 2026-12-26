import { z } from "zod";
import { SkillPath } from "./workspace.ts";

export const PromptPath = z.enum(["prompts/report.md", "prompts/coordination.md", "prompts/knowledge.md"]);
export const MethodPath = z.enum([
  "methods/desk.md",
  "methods/dispatch.md",
  "methods/read.md",
  "methods/write.md",
  "methods/recall.md",
]);
export type BuiltinPath = z.infer<typeof PromptPath> | z.infer<typeof MethodPath>;
export const AssistantPath = z.union([PromptPath, MethodPath, SkillPath]);
export type AssistantPath = z.infer<typeof AssistantPath>;
const revision = z.number().int().nonnegative();
const draft = z.string().uuid();
const summary = z.string().trim().min(1).max(240);
const path = AssistantPath;
const observed = { path, revision, draft: draft.nullable() };
export function markdownLimit(path: string) {
  return PromptPath.safeParse(path).success ? 4000 : 12000;
}
export const AssistantMarkdown = z
  .string()
  .max(12000)
  .regex(/\S/)
  .refine((s) => !s.includes("\0"));
export const MarkdownCommand = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({ op: z.literal("read"), path, version: revision.optional() }),
  z
    .strictObject({ op: z.literal("save"), ...observed, summary, content: AssistantMarkdown })
    .refine((v) => v.content.length <= markdownLimit(v.path)),
  z.strictObject({ op: z.literal("rewrite"), ...observed, instruction: z.string().trim().min(1).max(2000) }),
  z.strictObject({ op: z.literal("apply"), ...observed, draft }),
  z.strictObject({ op: z.literal("discard"), ...observed, draft }),
  z.strictObject({ op: z.literal("restore"), ...observed, version: revision }),
  z.strictObject({ op: z.literal("disable"), ...observed, path: SkillPath }),
]);
export type MarkdownCommand = z.infer<typeof MarkdownCommand>;
const version = z.strictObject({
  revision,
  summary: z.string(),
  source: z.string(),
  created: z.string().nullable(),
  restored: revision.nullable(),
  state: z.enum(["enabled", "disabled", "invalid"]),
});
const document = version.extend({ content: z.string() });
export const MarkdownResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("list"),
    files: z.array(z.strictObject({ path, revision, summary: z.string(), pending: z.boolean() })),
  }),
  z.strictObject({
    kind: z.literal("file"),
    path,
    active: document.nullable(),
    history: z.array(version),
    selected: document.optional(),
    pending: z.strictObject({ id: draft, summary, content: AssistantMarkdown, ai: z.boolean() }).nullable(),
  }),
]);
export type MarkdownResult = z.infer<typeof MarkdownResult>;
