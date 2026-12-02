import { z } from "zod";
import { idOf, RequestId, Timestamp } from "./common.ts";
import { CAPTURE_LIMITS, CaptureContent } from "./inbox.ts";
import { GlanceBrowserPage } from "./glance.ts";
import { PersonalCommandResult, PersonalEventSchedule } from "./personal.ts";
import { ResourceRef } from "./work.ts";

const SourceUrl = z.url({ protocol: /^https?$/ }).max(CAPTURE_LIMITS.max_url_chars).refine(value => {
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password;
});
const Title = z.string().trim().min(1).max(500);
const Text = z.string().trim().min(1).max(CAPTURE_LIMITS.max_content_chars);
const source = { url: SourceUrl, title: Title.optional() };

export const CollectionSource = z.discriminatedUnion("kind", [
  z.strictObject({ ...source, kind: z.literal("link") }),
  z.strictObject({ ...source, kind: z.enum(["page", "paper", "repository", "post"]), content: CaptureContent.optional() }),
  z.strictObject({
    ...source, kind: z.literal("video"), description: Text.optional(),
    subtitles: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("unavailable") }),
      z.strictObject({ state: z.literal("available"), text: Text, language: z.string().max(32).optional() }),
    ]).optional(),
  }),
]);
export type CollectionSource = z.infer<typeof CollectionSource>;

export const CollectionBrowserPage = GlanceBrowserPage.extend({ source: CollectionSource.optional() });
export type CollectionBrowserPage = z.infer<typeof CollectionBrowserPage>;

export const CollectionEntry = z.enum(["extension", "desktop-tap", "desktop-hold", "iphone-save", "iphone-ask"]);
/** POST /v2/collections. GET /v2/collections/<id> returns the current Collection. */
export const CollectionSubmit = z.strictObject({
  request_id: RequestId,
  entry: CollectionEntry,
  glance: idOf("gln").optional(),
  source: CollectionSource.optional(),
  instruction: z.string().trim().min(1).max(50_000).optional(),
}).superRefine((value, context) => {
  if (value.entry === "extension" ? !value.source : !value.glance)
    context.addIssue({ code: "custom", path: [value.entry === "extension" ? "source" : "glance"], message: "Missing captured content" });
  if (value.instruction && value.entry !== "desktop-hold" && value.entry !== "iphone-ask")
    context.addIssue({ code: "custom", path: ["instruction"], message: "This entry does not carry speech" });
});
export type CollectionSubmit = z.infer<typeof CollectionSubmit>;

export const CollectionMaterial = z.strictObject({
  url: SourceUrl.optional(),
  title: Title.optional(),
  kind: z.enum(["page", "paper", "repository", "post", "video", "screen"]),
  text: Text.optional(),
  subtitles: z.enum(["platform", "transcribed", "unavailable"]).optional(),
  warnings: z.array(z.enum(["source_unavailable", "subtitles_unavailable", "transcription_failed"])).max(3),
});
export type CollectionMaterial = z.infer<typeof CollectionMaterial>;

export const CollectionIntent = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("save") }),
  z.strictObject({ kind: z.literal("answer"), text: Text }),
  z.strictObject({ kind: z.enum(["note", "task"]), title: Title, text: Text }),
  z.strictObject({ kind: z.literal("schedule"), title: Title, text: Text, schedule: PersonalEventSchedule.optional() }),
]);
export type CollectionIntent = z.infer<typeof CollectionIntent>;

export const CollectionOutcome = z.strictObject({
  intent: CollectionIntent,
  state: z.enum(["ready", "pending", "failed"]),
  resource: ResourceRef.optional(),
  capture: idOf("cap").optional(),
  personal: PersonalCommandResult.optional(),
});
export type CollectionOutcome = z.infer<typeof CollectionOutcome>;

export const Collection = z.strictObject({
  id: idOf("col"),
  entry: CollectionEntry,
  state: z.enum(["queued", "collecting", "interpreting", "completed", "failed"]),
  material: CollectionMaterial.optional(),
  answer: Text.optional(),
  outcomes: z.array(CollectionOutcome).max(10),
  error: z.enum(["collect_failed", "interpret_failed", "apply_failed"]).optional(),
  created: Timestamp,
  updated: Timestamp,
});
export type Collection = z.infer<typeof Collection>;
