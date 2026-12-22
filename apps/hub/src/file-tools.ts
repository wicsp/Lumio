import { FileRead, PiFileSearch, type AssistantChatRequest } from "@lumio/schema";
import type { AssistantTool } from "@lumio/assistant";
import type { HubStore } from "./store.ts";
import type { Inbox } from "./inbox.ts";
import type { SqliteArtifacts } from "@lumio/storage";
import { Id } from "@lumio/schema";
import { denied } from "./revisions.ts";
import { deviceFiles } from "./device-files.ts";
import { containsSensitiveText } from "@lumio/foundation";
import { typstGuide } from "./typst-delivery.ts";
import { imageType } from "./image-hosting.ts";
import { getDocumentProxy } from "unpdf";

type SharedModules = { inbox: Inbox; artifacts: SqliteArtifacts };

export async function pdfText(bytes: Uint8Array) {
  const doc = await getDocumentProxy(Uint8Array.from(bytes));
  try {
    let text = "";
    for (let i = 1; i <= Math.min(doc.numPages, 120) && text.length < 240000; i++) {
      const page = await doc.getPage(i);
      const data = await page.getTextContent();
      const body = data.items.flatMap((item) => ("str" in item ? [item.str] : [])).join(" ");
      if (body.trim()) text += "\n[" + i + "] " + body;
      page.cleanup();
    }
    return text.slice(0, 240000);
  } finally {
    await doc.cleanup();
  }
}

export function attachmentHits(
  hub: HubStore,
  owner: string,
  conversation: string,
  query: string,
  request?: string,
) {
  const rows = hub.db
    .query<
      { name: string; slot: number; digest: string; created: string },
      [string, string, string, string | null]
    >("SELECT name,slot,digest,created FROM desk_files WHERE owner=? AND conversation=? AND (instr(lower(name),lower(?))>0 OR request=?) ORDER BY created DESC LIMIT 8")
    .all(owner, conversation, query, request ?? null);
  return rows.map(({ digest, ...row }) => ({ ...row, ref: "attachment:" + digest }));
}

export function fileTools(
  hub: HubStore,
  m: SharedModules,
  input: AssistantChatRequest,
  owner: string,
  conversation: string,
  turn: string,
  check: (
    ctx: Parameters<AssistantTool["execute"]>[1],
    op: "inbox.read" | "execution.read" | "knowledge.document",
  ) => Promise<void>,
  evidence: Map<string, string>,
  note: (id: string) => Promise<{ revision: string; document: { note: { title: string; type: string } } }>,
): AssistantTool[] {
  const files = deviceFiles(hub);
  const inventory = () => files.inventory(owner);
  const read: AssistantTool = {
    effect: "read",
    transient: true,
    spec: {
      name: "files__read",
      description:
        "Read a returned file: or attachment: reference. files:inventory returns authorized read-only inventories.",
      input_schema: FileRead.toJSONSchema(),
    },
    async execute(raw, ctx) {
      await check(ctx, "inbox.read");
      const { ref, offset = 0 } = FileRead.parse(raw);
      const describe = async (digest: string, load: () => Promise<Buffer | undefined>) => {
        const key = owner + ":" + digest;
        const cached = files.descriptions.get(key);
        if (cached) return cached;
        const bytes = await load();
        const mime = bytes && imageType(bytes);
        if (!bytes || !mime || !["image/png", "image/jpeg", "image/webp"].includes(mime)) return;
        const value = (await m.inbox.attachmentDescription(owner, bytes, mime.slice(6), ctx.signal))
          ?.trim()
          .slice(0, 12000);
        await check(ctx, "inbox.read");
        if (!value || containsSensitiveText(value)) return;
        files.descriptions.set(key, value);
        if (files.descriptions.size > 64) files.descriptions.delete(files.descriptions.keys().next().value!);
        return value;
      };
      if (ref === "typst:guide") return typstGuide;
      if (ref === "files:inventory")
        return {
          devices: inventory(),
          attachments: attachmentHits(hub, owner, conversation, "", input.request_id),
        };
      const [, device, key, revision] = /^file:(act_[A-Z0-9]{26}):([a-f0-9]{64}):([a-f0-9]{64})$/.exec(ref) ?? [];
      if (device && key && revision) {
        const result = await files.run(
          owner,
          { op: "read", key, revision, ...(offset && { offset }) },
          device,
          ctx.signal,
          turn,
        );
        await check(ctx, "inbox.read");
        const hit = result.files.find((file) => file.ref === ref && file.verification === "content");
        if (hit && !hit.text && /\.(png|jpe?g|webp)$/i.test(hit.name)) {
          const description = await describe(
            revision,
            async () => (await files.content(owner, ref, ctx.signal))?.bytes,
          );
          if (!description)
            return {
              ...result,
              unavailable: "image_or_vision_unavailable",
              action: "delegate to a capable Runtime with access to this source",
            };
          files.citations.record(owner, turn, [{ ...hit, text: description }]);
          evidence.set(ref, hit.source + " / " + hit.name);
          return { ...result, description, generated_by: "vision" };
        }
        if (hit?.text?.trim()) evidence.set(ref, hit.source + " / " + hit.name);
        if (hit?.text && hit.name.endsWith(".lumio.json")) return {...result, save_hint:"Use adopt:[this manifest ref] on a note to keep the verified PDF and source ZIP together. See read typst:guide."};
        if (hit?.partial && hit.text?.length === 12000) return { ...result, next_offset: offset + 12000 };
        if (result.files.length && !hit?.text)
          return {
            ...result,
            unavailable: "no_extracted_text",
            action: "delegate to a capable Runtime if needed",
          };
        return result.coverage.length ? result : { state: "unavailable" };
      }
      if (/^https?:\/\//i.test(ref)) {
        const url = URL.parse(ref);
        if (!url || url.username || url.password || containsSensitiveText(ref)) return denied();
        return { ref, source: "link", state: "unverified", actions: ["capture"] };
      }
      if (Id.safeParse(ref).success) {
        if (ref.startsWith("cap_")) {
          const item = m.inbox.collectionCapture(ref, owner);
          if (item.triage === "discard") return denied();
          return {
            ref,
            source: "capture",
            revision: item.revision,
            state: item.state,
            note: item.entity?.id,
            original: !!item.original,
            actions: ["read"],
          };
        }
        if (ref.startsWith("art_") || ref.startsWith("job_")) {
          await check(ctx, "execution.read");
          const item = ref.startsWith("art_") ? m.artifacts.get(ref) : undefined;
          if (item?.owner.module === "library") {
            if (item.status !== "ready" || item.owner.id !== owner) return denied();
            const path = await m.artifacts.path(ref);
            const info = {
              ref,
              source: "library",
              name: item.owner.name,
              type: item.media_type,
              bytes: item.size,
              revision: item.sha256,
            };
            const load = async () => Buffer.from(await Bun.file(path).arrayBuffer());
            if (item.media_type.startsWith("image/")) {
              const description = await describe(item.sha256, load);
              return description
                ? { ...info, description, generated_by: "vision" }
                : { ...info, unavailable: "vision_unavailable" };
            }
            let body: string | undefined;
            if (item.media_type === "application/pdf") body = await pdfText(await load()).catch(() => undefined);
            else if (/\.(md|txt|csv|typ|tex|json|bib)$/i.test(info.name)) body = (await load()).toString("utf8");
            if (!body || containsSensitiveText(body)) return { ...info, unavailable: "no_extracted_text" };
            return {
              ...info,
              text: body.slice(offset, offset + 6000),
              next_offset: body.length > offset + 6000 ? offset + 6000 : undefined,
            };
          }
          if (item && item.owner.module !== "execution") return denied();
          const job = item?.owner.id ?? ref;
          if (!hub.executionStore.get(job)) return denied();
          const items = item ? [item] : m.artifacts.list({ module: "execution", id: job });
          const files = items
            .filter((x) => x.status === "ready")
            .map(({ id, media_type, sha256, size }) => ({
              ref: id,
              source: "artifact",
              job,
              revision: sha256,
              bytes: size,
              type: media_type,
              state: "ready",
              actions: ["download", "adopt"],
            }));
          if (item && !files.length) return denied();
          return { ref, source: "execution", job, files };
        }
        await check(ctx, "knowledge.document");
        const { revision, document } = await note(ref);
        return {
          ref,
          source: "vault",
          revision,
          title: document.note.title,
          type: document.note.type,
          state: "ready",
          actions: ["read"],
        };
      }
      const digest = /^attachment:([a-f0-9]{64})$/.exec(ref)?.[1];
      if (!digest) return denied();
      const row = hub.db
        .query<
          { name: string; bytes: Uint8Array; capture: string | null },
          [string, string, string]
        >("SELECT name,bytes,capture FROM desk_files WHERE owner=? AND conversation=? AND digest=? ORDER BY created DESC LIMIT 1")
        .get(owner, conversation, digest);
      if (!row) return denied();
      const content = await readAttachment(m, owner, row, offset, ctx.signal);
      await check(ctx, "inbox.read");
      if (content.text?.trim()) evidence.set(ref, row.name);
      return { ...content, ref };
    },
  };
  return [
    read,
    {
      effect: "read",
      transient: true,
      spec: {
        name: "files__search",
        description:
          "Search devices and attachments. Results include coverage. A missing or offline device does not imply absence.",
        input_schema: PiFileSearch.toJSONSchema(),
      },
      async execute(raw, ctx) {
        await check(ctx, "inbox.read");
        const { query, limit } = PiFileSearch.parse(raw);
        if (containsSensitiveText(query)) return denied();
        const result = await files.run(owner, { op: "search", query }, undefined, ctx.signal, turn, limit);
        await check(ctx, "inbox.read");
        const attachments = attachmentHits(hub, owner, conversation, query, input.request_id);
        if (limit === undefined) return { ...result, attachments };
        return { ...result, attachments: attachments.slice(0, limit - result.files.length),
          truncated: result.truncated || result.files.length + attachments.length > limit };
      },
    },
  ];
}
export async function readAttachment(
  m: SharedModules,
  owner: string,
  row: { name: string; bytes: Uint8Array; capture: string | null },
  offset: number,
  signal?: AbortSignal,
) {
  const { name, bytes, capture } = row;
  let body: string | undefined;
  if (capture) {
    if (m.inbox.collectionCapture(capture, owner).triage === "discard") return denied();
    body = Buffer.from(bytes).toString("utf8");
  } else if (/\.pdf$/i.test(name)) {
    body = await pdfText(bytes).catch(() => undefined);
    if (!body) return { name, unavailable: "pdf_text_unavailable" };
  } else if (/\.(png|jpe?g)$/i.test(name)) {
    body = await m.inbox.attachmentDescription(
      owner,
      Buffer.from(bytes),
      /\.png$/i.test(name) ? "png" : "jpeg",
      signal,
    );
    if (!body) return { name, unavailable: "vision_model_unavailable" };
  }
  if (body === undefined || containsSensitiveText(body)) return denied();
  return {
    name,
    text: body.slice(offset, offset + 6000),
    next_offset: offset + 6000 < body.length ? offset + 6000 : undefined,
  };
}
