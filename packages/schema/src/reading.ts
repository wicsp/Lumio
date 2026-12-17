import { z } from "zod";
import { idOf, Timestamp, RuntimeName } from "./common.ts";
import { NativeAccountBinding } from "./ai.ts";
import { JobStatus } from "./job.ts";

const targetKey = z.string().regex(/^rd_[0-9a-f]{20}$/);
export const ReadingSource = z.union([idOf("pap"), idOf("src")]);
export const ReadingStart = z.strictObject({
  sources: z
    .array(ReadingSource)
    .min(1)
    .max(2)
    .refine((a) => new Set(a).size === a.length),
  targets: z.array(targetKey).min(1).max(2).optional(),
  notify: z.boolean().optional(),
  follows: idOf("job").optional(),
  question: z.string().trim().min(1).max(1200),
});
export type ReadingStart = z.infer<typeof ReadingStart>;
export const ReadingLookup = z.strictObject({ job: idOf("job").optional(), targets: z.literal(true).optional() });
export const ReadingCancel = z.strictObject({ job: idOf("job") });
export const ReadingInvocation = ReadingCancel.extend({
  lease: z.string().min(16).max(128),
  output: z.string().min(1).max(24000).optional(),
});
const NativeRef = z.string().min(1).max(180);
export const ResearchControl=ReadingInvocation.omit({output:true}).extend({
  thread:NativeRef, turn:NativeRef,
  command:z.discriminatedUnion("op",[
    z.strictObject({op:z.literal("poll")}),
    z.strictObject({op:z.literal("ack"),seq:z.number().int().positive(),status:z.enum(["delivered","rejected","unknown"])}),
    z.strictObject({op:z.literal("tool"),call:NativeRef,name:z.string().min(1).max(100),args:z.string().max(40000)}),
  ])
});
export type ResearchControl=z.infer<typeof ResearchControl>;
export const ResearchControlResult=z.strictObject({
  input:z.strictObject({seq:z.number().int().positive(),text:z.string().max(4000)}).optional(),
  result:z.string().max(64000).optional(),
  ok:z.boolean()
});
export type ResearchControlResult=z.infer<typeof ResearchControlResult>;
export const ReadingAck = ReadingCancel.extend({ accepted: z.literal(true) });
export const ReadingReport = z.strictObject({
  basis: z.string().trim().min(1).max(2000).optional(),
  answer: z.string().trim().min(1).max(6000),
  evidence: z
    .array(z.strictObject({ source: ReadingSource, quote: z.string().trim().min(8).max(350) }))
    .min(1)
    .max(6),
});
export type ReadingReport = z.infer<typeof ReadingReport>;
const method = z.enum(["hub-api", "codex", "runtime-api"]);
export const ReadingTarget = z.strictObject({
  key: targetKey,
  runtime: RuntimeName,
  method,
  model: z.string(),
  seen: Timestamp,
  capacity: z.number().int().positive(),
  busy: z.number().int().nonnegative(),
  accountAvailable: z.boolean().optional(),
  unavailable: z.string().optional(),
});
export type ReadingTarget = z.infer<typeof ReadingTarget>;
export const ReadingWorker = z.strictObject({
  source: ReadingSource,
  job: idOf("job"),
  runtime: RuntimeName,
  method,
  model: z.string(),
  status: JobStatus,
  report: ReadingReport.optional(),
  error: z.string().optional(),
});
export type ReadingWorker = z.infer<typeof ReadingWorker>;
export const ReadingReceipt = ReadingStart.extend({
  job: idOf("job"),
  turn: idOf("turn"),
  created: Timestamp,
  desk: z.string().max(120).optional(),
  status: z.union([JobStatus, z.literal("cancelling"), z.literal("unavailable")]),
  runtime: z.string(),
  model: z.string(),
  report: ReadingReport.optional(),
  error: z.string().max(250).optional(),
  workers: z.array(ReadingWorker).min(1).max(2).optional(),
});
export type ReadingReceipt = z.infer<typeof ReadingReceipt>;
export const ReadingList = z.array(ReadingReceipt);
export const ReadingUpdate = ReadingReceipt.extend({
  subscribed: z.boolean(),
  event: z.string().regex(/^job_[0-9A-HJKMNP-TV-Z]{26}:(done|failed|unknown|waiting_for_human)$/).optional(),
  waiting: z.enum(["offline", "capacity", "dependency"]).optional(),
});
export type ReadingUpdate = z.infer<typeof ReadingUpdate>;
export const ReadingFeed = z.strictObject({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  items: z.array(ReadingUpdate).optional(),
});
export type ReadingFeed = z.infer<typeof ReadingFeed>;
export const ReadingCommand = z.union([
  ReadingCancel.extend({ subscribed: z.boolean() }),
  ReadingCancel.extend({ ack: ReadingUpdate.shape.event.unwrap() }),
]);
export type ReadingCommand = z.infer<typeof ReadingCommand>;
export const ReadingAPI = z.strictObject({
  runtime: idOf("act"),
  owner: idOf("act"),
  model: z.string().min(1).max(128),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ReadingAPI = z.infer<typeof ReadingAPI>;
export const ReadingWork = ReadingCancel.extend({
  interactive:z.strictObject({tools:z.boolean()}).optional(),
  system: z.string().max(2000),
  input: z.string().max(320000),
  model: z.string().min(1).max(256),
  route: z.discriminatedUnion("method", [
    z.strictObject({
      method: z.literal("codex"),
      owner: idOf("act"),
      connection: idOf("aic"),
      binding: NativeAccountBinding,
    }),
    z.strictObject({ method: z.literal("runtime-api"), fingerprint: ReadingAPI.shape.fingerprint }),
  ]),
});
export type ReadingWork = z.infer<typeof ReadingWork>;
