import { z } from "zod";
import { Sha256 } from "./common.ts";

const part = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u;
const path = z
  .string()
  .min(1)
  .max(225)
  .refine(
    (p) =>
      p.split("/").every((s) => part.test(s) && !s.endsWith(" ") && !s.endsWith(".")) &&
      /\.(?:typ|md|txt|csv|json|bib|yaml|yml|xml|svg|png|jpe?g|otf|ttf|webp|pdf)$/i.test(p) &&
      !["typst.json", "build.json", "build.md"].includes(p.toLowerCase()),
  );
export const TypstInputs = z
  .strictObject({
    files: z.array(path).min(2).max(96),
  })
  .refine(
    ({ files }) =>
      files.includes("main.typ") &&
      files.includes("sources.md") &&
      new Set(files.map((p) => p.normalize().toLowerCase())).size === files.length,
  );

export const TypstEdition = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}_-]+$/u);
export const TypstDelivery = z
  .strictObject({
    format: z.literal("lumio-typst-1"),
    edition: TypstEdition,
    compiler: z
      .string()
      .min(1)
      .max(160)
      .regex(/^typst [^\r\n]+$/),
    entry: z.literal("main.typ"),
    pdf: Sha256,
    zip: Sha256,
    inputs: z
      .array(z.strictObject({ path, sha256: Sha256 }))
      .min(2)
      .max(96),
  })
  .refine((d) => TypstInputs.safeParse({ files: d.inputs.map((f) => f.path) }).success);
export type TypstDelivery = z.infer<typeof TypstDelivery>;

// An exported pair is a file receipt, not an assertion about reproducible compilation.
// Ignore descriptive metadata. Never accept paths or a malformed versioned manifest.
export const TypstFilePair = z.union([
  TypstDelivery,
  z.object({
    format: z.never().optional(),
    edition: TypstEdition,
    pdf: z.string(),
    source_zip: z.string(),
    pdf_sha256: Sha256,
    zip_sha256: Sha256,
  }).refine(d => d.pdf === d.edition + ".pdf" && d.source_zip === d.edition + ".zip")
    .transform(d => ({ edition: d.edition, pdf: d.pdf_sha256, zip: d.zip_sha256 })),
]);
