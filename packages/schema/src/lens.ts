import { z } from "zod";

const counter = z.number().int().nonnegative();
const session = z.string().regex(/^[a-zA-Z0-9_-]{22}$/);
const line = z
  .string()
  .min(1)
  .max(22)
  .regex(/^[^\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/)
  .refine((s) => !!s.trim());
const page = z
  .object({
    number: z.number().int().positive(),
    total: z.number().int().positive().max(999999),
    rows: z.array(line).min(1).max(4),
  })
  .strict()
  .refine((p) => p.number <= p.total);
export const LensCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("invite") }).strict(),
  z.object({ action: z.literal("status"), session }).strict(),
  z.object({ action: z.literal("show"), session, seq: counter, page }).strict(),
  z.object({ action: z.literal("clear"), session, seq: counter }).strict(),
  z.object({ action: z.literal("stop"), session }).strict(),
]);
export type LensCommand = z.infer<typeof LensCommand>;
export const LensStatus = z
  .object({
    session,
    code: session.optional(),
    paired: z.boolean(),
    online: z.boolean(),
    seq: counter,
    applied: counter,
    showing: z.boolean(),
  })
  .strict();
export type LensStatus = z.infer<typeof LensStatus>;

const ticket = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const LensReceive = z.union([
  z.object({ code: session }).strict(),
  z.object({ ticket, applied: counter }).strict(),
]);
const block = z
  .object({ kind: z.literal("text"), bind: z.enum(["a", "b", "c", "d"]), label: z.literal("") })
  .strict();
const card = z.object({ id: z.literal("lumio"), rev: counter });
export const LensFrame = z
  .object({
    ticket: ticket.optional(),
    mark: z.string().regex(/^[A-Za-z0-9_-]{6}$/),
    seq: counter,
    remaining: counter.max(90000),
    card: z.discriminatedUnion("type", [
      card.extend({ type: z.literal("ui.unmount") }).strict(),
      card
        .extend({
          type: z.literal("ui.mount"),
          title: z.string().min(1).max(17),
          seq: z.literal(0),
          blocks: z.array(block).min(1).max(4),
          data: z.record(z.string(), line),
          actions: z.array(z.never()).max(0),
        })
        .strict(),
    ]),
  })
  .strict();
export type LensFrame = z.infer<typeof LensFrame>;
