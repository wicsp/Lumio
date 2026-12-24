import { TypstFilePair, type StoredArtifact } from "@lumio/schema";
import { conflict } from "./revisions.ts";
import type { DeviceFiles } from "./device-files.ts";

// On-demand guide. The model decides when to consult it; no natural-language routing.
export const typstBuildInstructions = [
  "Work on the requested device. Locate and verify the source notes and files there. Preserve earlier work. Use Typst 0.15+, zip and unzip.",
    'Use an isolated source folder with main.typ, sources.md (evidence, input versions and presenter notes), and typst.json containing e.g. {"files":["main.typ","sources.md","data.csv","fonts/body.otf","fonts/OFL.txt"]}. List every dependency. Use relative paths, embedded or redistributable bundled fonts only. No remote packages or system fonts.',
    "Run lumio runtime typst SOURCE NEW_DIRECTORY under a registered root (on Mac check ~/.local/bin and /opt/homebrew/bin). Use a distinct short edition directory name (letters, digits, dash or underscore), never overwrite. Keep the generated manifest unchanged. Do not author a manifest or a separate AI note. Review the rendered slides, counts, labels, font coverage and source claims. Return a separate line containing only the exact filename in backticks, e.g. `Deck-v2.lumio.json`, then one short plain-text line describing the changes without paths or links. Hub saves the PDF, ZIP and delivery note. Do not create a separate report note or claim upload.",
];
export const typstGuide = {
  format: "lumio-typst-1",
  instructions: [
    "For new work use exec delegate with method=typst and a listed target. The device receives the current request and these build instructions. For a revision continue the existing task.",
    ...typstBuildInstructions,
    "The Hub publishes typed handoffs automatically. Do not create additional requirement or result notes. Only for manual builds search scope=files for the unique .lumio.json name. If still indexing, wait for a later refresh. Read its file: ref and verify edition. Use write or edit with adopt:[that one file: ref] to retain both the PDF and editable ZIP. Do not paste guessed links. A changed file or failed build does not replace a delivery. Link the saved note to the user.",
  ],
};

export async function publishPair(
  files: DeviceFiles,
  owner: string,
  ref: string,
  file: { hit: { name: string; source: string }; bytes: Buffer },
  save: (name: string, bytes: Buffer) => Promise<StoredArtifact>,
  signal?: AbortSignal,
) {
  let receipt: unknown;
  try {
    receipt = JSON.parse(file.bytes.toString("utf8"));
  } catch {
    return conflict();
  }
  const parsed = TypstFilePair.safeParse(receipt);
  if (!parsed.success) return conflict();
  const { edition, pdf, zip } = parsed.data;
  const { name, source } = file.hit;
  if (name.split("/").at(-1) !== edition + ".lumio.json") return conflict();
  const stem = name.slice(0, -".lumio.json".length);
  const device = ref.split(":")[1]!;
  const get = async (ext: string, revision: string) => {
    const target = stem + ext;
    const part = await files.sibling(owner, device, source, target, revision, signal);
    if (!part) return conflict();
    return part;
  };
  // Heartbeats carry at most one reply. Never hand out half an edition.
  const document = await get(".pdf", pdf);
  const archive = await get(".zip", zip);
  if (document.subarray(0, 5).toString() !== "%PDF-" || archive.subarray(0, 4).toString("hex") !== "504b0304")
    return conflict();
  signal?.throwIfAborted();
  const result = await save(edition + ".pdf", document);
  const bundle = await save(edition + ".zip", archive);
  return { edition, pdf: result.id, zip: bundle.id };
}

export async function retainTypstPair(...args: Parameters<typeof publishPair>) {
  const { edition, pdf, zip } = await publishPair(...args);
  const ref = args[2];
  return (
    "[" +
    edition +
    ".pdf](lumio:" +
    pdf +
    ") · [" +
    edition +
    ".zip](lumio:" +
    zip +
    ")\n`" +
    ref +
    "`"
  );
}
