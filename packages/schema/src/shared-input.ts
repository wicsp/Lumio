import { z } from "zod";
import { Id, idOf, RequestId, Timestamp } from "./common.ts";
import { FileCitation } from "./device-files.ts";
import { KnowledgeRevision } from "./knowledge-editing.ts";

export const WritingRead = z.strictObject({ note: Id, evidence:z.literal(true).optional() });
const contribution = z.strictObject({
  kind: z.enum(["quote", "hypothesis", "interpretation", "decision"]),
  text: z.string().trim().min(1).max(16000),
  adopt: z.array(z.union([FileCitation, idOf("art")])).min(1).max(4).optional().describe("Keep independent copies in this note, embedding images. Exact file:, attachment: or art_ refs only."),
  sources: z.array(z.union([Id, FileCitation])).max(8).optional(),
});
const editTarget = {
  note: Id,
  revision: KnowledgeRevision,
  replace: z.string().min(1).max(32000).optional(),
};
export const WritingSave = z.discriminatedUnion("op", [
  contribution.extend({ op: z.literal("create"), title: z.string().trim().min(1).max(200) }),
  z.strictObject({
    op: z.literal("edit"),
    changes: z
      .array(
        z.discriminatedUnion("kind", [
          contribution.extend(editTarget),
          contribution.extend({ ...editTarget, kind: z.literal("body"), text: z.string().max(500000) }),
        ]),
      )
      .min(1)
      .max(8)
      .refine((a) => new Set(a.map((v) => v.note)).size === a.length),
  }),
]);
export type WritingSave = z.infer<typeof WritingSave>;
export const AttachmentRead = z.strictObject({
  index: z.number().int().min(0).max(7),
  offset: z.number().int().min(0).max(10000000).optional(),
});
export const CaptureReceiptQuery=z.strictObject({capture:idOf("cap")});
export const ImportLink = z.strictObject({ url: z.url({ protocol: /^https?$/ }).max(2048) });
export const SharedReading = z.strictObject({
  original: z.object({ body: z.string(), revision: KnowledgeRevision }).optional(),
  passages: z.array(
    z.strictObject({
      note: Id,
      title: z.string(),
      excerpt: z.string(),
      revision: KnowledgeRevision,
      kind: z.enum(["ai", "reference", "evidence"]),
      stale: z.boolean(),
    }),
  ),
});
export type SharedReading = z.infer<typeof SharedReading>;
export const DeskFile = z.strictObject({
  request_id: RequestId,
  index: z.number().int().min(0).max(7),
  name: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .regex(/^[^\x00-\x1f/\\]+$/),
  data: z
    .string()
    .min(1)
    .max(11200000)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type DeskFile = z.infer<typeof DeskFile>;
export const InputItem = z.strictObject({
  kind: z.enum(["file", "link", "note", "schedule", "task", "discussion", "collection"]),
  state: z.enum(["pending", "ready", "failed", "approval", "sync", "conflict", "unknown", "stored", "expired", "rejected"]),
  note: Id.optional(),
  capture: idOf("cap").optional(),
  name: z.string().optional(),
  file: z.number().int().nonnegative().optional(),
  proposal: idOf("prop").optional(),
  collection: idOf("col").optional(),
  detail: z.string().optional(),
});
export type InputItem = z.infer<typeof InputItem>;
export const InputProgress = z.array(
  z.strictObject({ request_id: RequestId, created: Timestamp, items: z.array(InputItem) }),
);
export type InputProgress = z.infer<typeof InputProgress>;
