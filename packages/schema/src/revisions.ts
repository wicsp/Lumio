import { z } from "zod";
import { Id, RequestId, Timestamp } from "./common.ts";
import { KnowledgeRevision } from "./knowledge-editing.ts";

const image = z.strictObject({ revision: KnowledgeRevision, title: z.string(), body: z.string() });
const sequence = z.number().int().positive();
const count = z.number().int().nonnegative();
export const RetentionInventory = z.strictObject({
  versions: count,
  bytes: count,
  originals: count,
  human: count,
  links: count,
  requests: count,
  request_bytes: count,
  duplicate_bytes: count,
});
export type RetentionInventory = z.infer<typeof RetentionInventory>;
export const Contribution = z.strictObject({
  before: z.string(),
  after: z.string(),
  prefix: z.string(),
  suffix: z.string(),
  line: count,
  title_before: z.string(),
  title_after: z.string(),
});
export type Contribution = z.infer<typeof Contribution>;
export const NoteVersion = z.strictObject({
  seq: sequence,
  contribution: Contribution.optional(),
  note: Id,
  group: RequestId,
  at: Timestamp,
  writer: z.enum(["human", "ai", "external", "capture"]),
  can_undo: z.boolean(),
  actor: Id.optional(),
  model: z.string().optional(),
  reason: z.string(),
  original: z.boolean(),
  before: image.nullable(),
  after: image,
  gap: z.boolean(),
  evidence: z.array(
    z.strictObject({
      id: Id,
      revision: KnowledgeRevision.optional(),
      text: z.string().optional(),
      page: Id.optional(),
      excerpt: z.string().optional(),
      at: Timestamp.optional(),
    }),
  ),
});
export type NoteVersion = z.infer<typeof NoteVersion>;
export const VersionPage = z.strictObject({
  versions: z.array(NoteVersion),
  older: sequence.optional(),
  gap: z.boolean(),
});
export type VersionPage = z.infer<typeof VersionPage>;
export const VersionLinks = z.array(z.strictObject({ note: Id, title: z.string(), seq: sequence, at: Timestamp }));
export type VersionLinks = z.infer<typeof VersionLinks>;
const edit = z.strictObject({
  note: Id,
  revision: KnowledgeRevision,
  title: z.string().trim().min(1).max(500),
  body: z.string().max(500000),
});
const changes = z
  .array(edit)
  .min(1)
  .max(20)
  .refine((a) => new Set(a.map((e) => e.note)).size === a.length);
export const RevisionCommand = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("apply"),
    request_id: RequestId,
    changes,
    basis: sequence.optional(),
    evidence_hash: KnowledgeRevision.optional(),
  }),
  z.strictObject({ op: z.literal("resume"), request_id: RequestId }),
  z.strictObject({
    op: z.literal("restore"),
    request_id: RequestId,
    seq: sequence,
    side: z.enum(["before", "after"]),
    revision: KnowledgeRevision,
  }),
  z.strictObject({ op: z.literal("undo"), request_id: RequestId, group: RequestId }),
  z.strictObject({ op: z.literal("preview"), seq: sequence, evidence: z.literal(true).optional() }),
]);
export type RevisionCommand = z.infer<typeof RevisionCommand>;
export const RevisionResult = z.strictObject({
  group: RequestId.optional(),
  items: z.array(
    z.strictObject({
      note: Id,
      evidence_hash: KnowledgeRevision.optional(),
      state: z.enum(["applied", "conflict", "pending", "preview", "trashed"]),
      before: image.optional(),
      after: image.optional(),
    }),
  ),
});
export type RevisionResult = z.infer<typeof RevisionResult>;

export const MemoryPolicy = z.strictObject({
  mode: z.enum(["always", "conditional", "index", "off"]),
  priority: z.number().int().min(0).max(100),
  topics: z.array(z.string().trim().min(1).max(60)).max(8),
  resources: z.array(Id).max(8),
  until: Timestamp.optional(),
  locked: z.boolean(),
});
export type MemoryPolicy = z.infer<typeof MemoryPolicy>;
export const MemorySetting = MemoryPolicy.extend({ note: Id, revision: KnowledgeRevision });
export type MemorySetting = z.infer<typeof MemorySetting>;
export const MemoryCatalog = z.strictObject({
  enabled: z.boolean(),
  rules: z.array(
    MemorySetting.extend({
      title: z.string(),
      stale: z.boolean(),
      writer: z.enum(["human", "ai"]),
    }),
  ),
});
export type MemoryCatalog = z.infer<typeof MemoryCatalog>;

// Internal plan. Models only see numbered candidates, never paths or executable commands.
export const MaintenancePlan = z
  .strictObject({
    create: z
      .strictObject({
        title: z.string().trim().min(1).max(180),
        body: z.string().trim().min(1).max(12000),
      })
      .optional(),
    edits: z
      .array(
        z.strictObject({
          index: z.number().int().nonnegative(),
          replace: z.string().min(1).max(12000).optional(),
          text: z.string().trim().min(1).max(12000),
        }),
      )
      .max(8)
      .default([]),
  })
  .refine((p) => !!p.create || !!p.edits.length);
export type MaintenancePlan = z.infer<typeof MaintenancePlan>;
