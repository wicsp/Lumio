import { z } from "zod";
import { idOf, Sha256, Timestamp } from "./common.ts";

export const DEVICE_CONTENT_FEATURE = "file-content-v1";
export const DEVICE_CONTENT_LIMIT = 8 * 1024 * 1024;
export const DeviceOffset = z.number().int().min(0).max(240000).optional();
export const DEVICE_FILES_FEATURE = "file-search-v1";
export const FileCitation = z.string().regex(/^(?:file:act_[0-9A-HJKMNP-TV-Z]{26}:[a-f0-9]{64}:[a-f0-9]{64}|attachment:[a-f0-9]{64})$/);
const label = z.string().regex(/^[\p{L}\p{N}_-]{1,48}$/u);
const count = z.number().int().nonnegative().safe();
export const FileRoots = z
  .strictObject({
    owner: idOf("act"),
    roots: z
      .array(z.strictObject({ label, path: z.string().min(1).max(4096) }))
      .min(1)
      .max(16),
  })
  .refine((v) => new Set(v.roots.map((x) => x.label)).size === v.roots.length);
export const Inventory = z.strictObject({
  owner: idOf("act"),
  revision: Sha256,
  scanned: Timestamp,
  roots: z.array(label).max(16),
  files: count,
  bytes: count,
  unreadable: count,
  truncated: z.boolean(),
  hashed: count,
  duplicateFiles: count,
  duplicateBytes: count,
  types: z.array(z.strictObject({ type: z.string().max(24), files: count, bytes: count })).max(24),
});
export const FileHit = z.strictObject({
  key: Sha256,
  revision: Sha256,
  name: z.string().max(512),
  source: label,
  bytes: count,
  modified: Timestamp,
  verification: z.enum(["content", "metadata"]),
  excerpt: z.string().max(400).optional(),
  text: z.string().max(12000).optional(),
  partial: z.boolean().optional(),
});
const operation = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("search"), query: z.string().trim().min(1).max(512) }),
  z.strictObject({ op: z.literal("content"), key: Sha256, revision: Sha256 }),
  z.strictObject({ op: z.literal("read"), offset: DeviceOffset, key: Sha256, revision: Sha256 }),
]);
export const DeviceFileQuery = z.strictObject({
  id: z.uuid(),
  owner: idOf("act"),
  revision: Sha256,
  expires: Timestamp,
  operation,
});
export const DeviceFileReply = z.strictObject({
  id: z.uuid(),
  state: z.enum(["ok", "changed", "missing", "unavailable"]),
  hits: z.array(FileHit).max(8),
  content: z.string().max(4 * Math.ceil(DEVICE_CONTENT_LIMIT / 3)).optional(),
});
export const FileHeartbeat = z.strictObject({
  inventory: Inventory.nullable(),
  replies: z.array(DeviceFileReply).max(1),
});
export type Inventory = z.infer<typeof Inventory>;
export type FileHit = z.infer<typeof FileHit>;
export type DeviceFileQuery = z.infer<typeof DeviceFileQuery>;
export type DeviceFileReply = z.infer<typeof DeviceFileReply>;
export type FileHeartbeat = z.infer<typeof FileHeartbeat>;
export const FileRead = z.strictObject({ offset: DeviceOffset, ref: z.string().min(1).max(1024) });
export const FileSearch = z.strictObject({ query: z.string().trim().min(1).max(512) });

export const DeviceFileRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("inventory") }),
  FileSearch.extend({ op: z.literal("search") }),
  z.strictObject({ op: z.literal("read"), device: idOf("act"), key: Sha256, revision: Sha256 }),
]);
export type DeviceFileRequest = z.infer<typeof DeviceFileRequest>;
export const DeviceFileResult = z.strictObject({
  devices: z.array(Inventory.extend({ device: idOf("act"), online: z.boolean() })),
  coverage: z.array(
    z.strictObject({
      device: idOf("act"),
      roots: z.array(label),
      scanned: Timestamp,
      partial: z.boolean(),
      state: z.enum(["offline", "incomplete", "ok", "changed", "missing", "unavailable"]),
    }),
  ),
  files: z.array(FileHit.extend({ ref: z.string(), copies: z.array(z.string()).optional() })),
});
