import { z } from "zod";
import { idOf, Timestamp } from "./common.ts";
import { JobStatus } from "./job.ts";

export const ReadingSource = z.union([idOf("pap"), idOf("src")]);
export const ReadingStart = z.strictObject({
  sources: z.array(ReadingSource).min(1).max(2).refine(a => new Set(a).size === a.length),
  follows: idOf("job").optional(),
  question: z.string().trim().min(1).max(1200),
});
export type ReadingStart = z.infer<typeof ReadingStart>;
export const ReadingLookup = z.strictObject({ job: idOf("job").optional() });
export const ReadingCancel = z.strictObject({ job: idOf("job") });
export const ReadingInvocation = ReadingCancel.extend({ lease: z.string().min(16).max(128) });
export const ReadingAck = ReadingCancel.extend({ accepted: z.literal(true) });
export const ReadingReport = z.strictObject({
  answer: z.string().trim().min(1).max(6000),
  evidence: z.array(z.strictObject({ source: ReadingSource, quote: z.string().trim().min(8).max(350) })).min(1).max(6),
});
export type ReadingReport = z.infer<typeof ReadingReport>;
export const ReadingReceipt = ReadingStart.extend({
  job: idOf("job"), turn: idOf("turn"), created: Timestamp, desk: z.string().max(120).optional(),
  status: z.union([JobStatus, z.literal("cancelling"), z.literal("unavailable")]),
  runtime: z.string(), model: z.string(), report: ReadingReport.optional(), error: z.string().max(250).optional(),
});
export type ReadingReceipt = z.infer<typeof ReadingReceipt>;
export const ReadingList = z.array(ReadingReceipt);
