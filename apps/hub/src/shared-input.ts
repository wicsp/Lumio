import {
  DeviceFileRequest, DeviceFileResult, AssistantTurn,
  WritingSave,
  CaptureCreate,
  DeskFile,
  InputProgress,
  SharedReading,
  type InputItem,
  type Capture,
  type PersonalCommandResult,
  Id,
  RequestId,
} from "@lumio/schema";
import {
  readKnowledgeDocument,
  noteLinks,
  showOriginal,
  versionEvidence,
  revisionHash,
  type VersionRow,
} from "@lumio/storage";
import {deviceFiles} from "./device-files.ts";
import { extractKnowledgeLinks } from "@lumio/knowledge";
import type { HubStore, Identity } from "./store.ts";
import type { HubConfig } from "./config.ts";
import type { authorize } from "./authorize.ts";
import { conflict, denied } from "./revisions.ts";
import { invalid, writingRequestId, type SharedModules } from "./shared-writing.ts";
import { boundedText } from "./bounded-body.ts";
import { containsSensitiveText } from "./security-review.ts";

interface FileRow {
  request: string;
  slot: number;
  name: string;
  digest: string;
  capture: string | null;
  created: string;
  conversation: string;
}
const personalState = {
  pending_approval: "approval",
  confirmed: "ready",
  conflict: "conflict",
  pending_sync: "sync",
  unverified: "unknown",
} as const;
function personalItem(result: PersonalCommandResult): InputItem {
  return {
    kind: "schedule",
    state: personalState[result.status],
    proposal: result.status === "pending_approval" ? result.proposal_id : undefined,
  };
}
function captured(c: Capture): InputItem {
  return {
    kind: "link",
    capture: c.id,
    name: c.title ?? (c.kind==="paper" && c.url?.startsWith("https://arxiv.org/abs/") ? "arXiv "+c.url.slice("https://arxiv.org/abs/".length) : undefined),
    state: c.state === "ready" || c.state === "failed" ? c.state : "pending",
    note: c.entity?.id,
    detail: c.error?.code,
  };
}

export class SharedInput {
  constructor(
    private config: HubConfig,
    private hub: HubStore,
    private m: SharedModules,
    private decide: typeof authorize,
    private now: () => Date,
  ) {
    hub.db.exec(`CREATE TABLE IF NOT EXISTS desk_files(
 owner TEXT NOT NULL, request TEXT NOT NULL,slot INTEGER NOT NULL, name TEXT NOT NULL,digest TEXT NOT NULL,
 bytes BLOB NOT NULL,capture TEXT,created TEXT NOT NULL,conversation TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
 PRIMARY KEY(owner,request,slot));
 CREATE TABLE IF NOT EXISTS capture_files(
 owner TEXT NOT NULL, request TEXT NOT NULL, slot INTEGER NOT NULL, name TEXT NOT NULL, bytes BLOB NOT NULL,
 capture TEXT NOT NULL REFERENCES inbox_captures(id) ON DELETE CASCADE, created TEXT NOT NULL,
 PRIMARY KEY(owner,request,slot));
 CREATE TRIGGER IF NOT EXISTS preserve_submitted_material BEFORE DELETE ON desk_files
 WHEN OLD.capture IS NOT NULL AND EXISTS(SELECT 1 FROM inbox_captures WHERE id=OLD.capture AND owner=OLD.owner)
 BEGIN
   INSERT OR IGNORE INTO capture_files VALUES(OLD.owner,OLD.request,OLD.slot,OLD.name,OLD.bytes,OLD.capture,OLD.created);
 END;`);
  }
  private async reading(id: string, identity: Identity) {
    const { vault, stateDir } = this.config;
    if (!vault || this.decide(identity.actor, { operation: "knowledge.document" }).result !== "allow") denied();
    const visible = async (note: string) =>
      (await this.m.resources.resolve(note, identity, { readOnly: true })).status === "visible";
    if (this.decide(identity.actor, { operation: "show" }).result !== "allow") denied();
    const result: SharedReading = { passages: [] };
    const links = await noteLinks(vault, id, { stateDir });
    if (!(await visible(id))) denied();
    const current = await readKnowledgeDocument(vault, id, { stateDir, readOnly: true });
    if (["paper", "source"].includes(links.note.type)) {
      const original = await showOriginal(vault, id, { stateDir, readOnly: true }).catch(() => undefined);
      if (original) result.original = { body: original.body, revision: original.frontmatter.sha256 };
    }
    const journal = this.m.revisions?.journal;
    const sources = new Map<string, VersionRow>();
    if (journal && this.decide(identity.actor, { operation: "knowledge.history" }).result === "allow") {
      for (const row of journal.linked(id, identity.actor.id))
        if (!sources.has(row.note) && versionEvidence(row).some((ref) => ref.id === id && ref.revision))
          sources.set(row.note, row);
    }
    const cited = new Map<string, string>();
    if (journal && this.decide(identity.actor, { operation: "knowledge.history" }).result === "allow") {
      for (const version of journal.list(id)) {
        if (version.owner !== identity.actor.id || version.state !== "applied") continue;
        for (const ref of versionEvidence(version)) if (ref.revision && !cited.has(ref.id)) cited.set(ref.id, ref.revision);
      }
    }
    const seen = new Set<string>();
    const incoming = [...links.incoming, ...(links.ai_incoming ?? [])];
    const candidates = new Set([
      ...incoming.map((link) => link.note?.id),
      ...sources.keys(),
      ...cited.keys(),
      ...links.outgoing.map((link) => link.note?.id),
      ...(links.ai_outgoing ?? []).map((link) => link.note?.id),
    ]);
    for (const note of [...candidates].slice(0, 32)) {
      if (!note || note === id || !(await visible(note))) continue;
      const doc = await readKnowledgeDocument(vault, note, { stateDir, readOnly: true }).catch(() => undefined);
      if (!doc) continue;
      const { body, frontmatter, note: ref } = doc.document;
      const row = sources.get(note);
      const revision = row && versionEvidence(row).find((e) => e.id === id)?.revision;
      const targets = incoming.filter((l) => l.note?.id === note).map((l) => l.target);
      const add = (excerpt: string, kind: "reference" | "ai" | "evidence", stale: boolean) => {
        const key = JSON.stringify([note, excerpt]);
        if (!excerpt.trim() || seen.has(key) || result.passages.length >= 60) return;
        seen.add(key);
        result.passages.push({
          note,
          title: ref.title,
          revision: doc.revision,
          kind,
          excerpt: excerpt.trim().slice(0, 1500),
          stale,
        });
      };
      if (Array.isArray(frontmatter.evidence))
        for (const claim of frontmatter.evidence) {
          const source = claim.sources?.find((s: { id: string }) => s.id === id);
          if (source) add(claim.claim, "ai", source.revision !== current.revision);
        }
      let matched = false;
      for (const para of body.split(/\n\s*\n/)) {
        if (targets.length && extractKnowledgeLinks(para, ref.path).links.some((link) => targets.includes(link.target))) {
          matched = true;
          add(para, ref.type === "ai-note" ? "ai" : "reference", !!revision && revision !== current.revision);
        }
      }
      if (
        !matched &&
        (targets.length || row || cited.has(note) || ref.type === "ai-note" || ["paper", "source"].includes(ref.type))
      ) {
        add(
          body,
          ref.type === "ai-note" ? "ai" : "evidence",
          (!!revision && (revision !== current.revision || !targets.length)) ||
            (cited.has(note) && cited.get(note) !== doc.revision),
        );
      }
    }
    return SharedReading.parse(result);
  }
  private async upload(file: DeskFile, identity: Identity) {
    const owner = identity.actor.id;
    if (
      process.env.LUMIO_SHARED_INTAKE === "0" ||
      this.decide(identity.actor, { operation: "inbox.create" }).result !== "allow"
    )
      denied();
    const { request_id: request, index, name } = file;
    const bytes = Buffer.from(file.data, "base64");
    if (bytes.length > 8 * 1024 * 1024 || bytes.toString("base64") !== file.data || containsSensitiveText(name)) invalid();
    const binary = /\.(pdf|png|jpe?g)$/i.test(name);
    if (!binary && !/\.(md|markdown|txt|html?)$/i.test(name)) invalid();
    const key = "file:" + revisionHash(JSON.stringify([owner, request, index]));
    const digest = revisionHash(file.data);
    let captureInput;
    if (!binary) {
      const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!body.trim() || body.includes("\0") || containsSensitiveText(body)) invalid();
      captureInput = CaptureCreate.parse({
        channel: "web",
        title: name,
        request_id: key,
        content: { body, format: /\.html?$/i.test(name) ? "html" : /\.txt$/i.test(name) ? "text" : "markdown" },
      });
    }
    if (this.decide(identity.actor, { operation: "assistant.main" }).result !== "allow") denied();
    const conversation = this.m.assistantMain.ensure(owner, this.now()).conversation;
    this.m.assistantStore.inputs.checkSlot(owner,conversation,request,index);
    const prior = this.m.assistantStore.receipt(owner, request);
    if (prior && this.m.assistantStore.turn(prior.turn)?.conversation !== conversation) conflict();
    const db = this.hub.db;
    if (db.query("SELECT 1 FROM assistant_purged_requests WHERE owner=? AND request=?").get(owner, request)) denied();
    db.query("INSERT OR IGNORE INTO desk_files VALUES(?,?,?,?,?,?,NULL,?,?)").run(
      owner,
      request,
      index,
      name,
      digest,
      bytes,
      this.now().toISOString(),
      conversation,
    );
    const row = db
      .query<
        FileRow,
        [string, string, number]
      >("SELECT name,digest,capture,conversation FROM desk_files WHERE owner=? AND request=? AND slot=?")
      .get(owner, request, index);
    if (!row || row.digest !== digest || row.name !== name || row.conversation !== conversation) conflict();
    if (!captureInput) {
      this.m.assistantStore.inputs.uploaded(owner,request,index);
      return { kind: "file", name, file: index, state: "stored" };
    }
    const cap = row.capture
      ? this.m.inbox.collectionCapture(row.capture, owner)
      : await this.m.inbox.submitMaterial(owner, captureInput);
    db.query("UPDATE desk_files SET capture=? WHERE owner=? AND request=? AND slot=?").run(cap.id, owner, request, index);
    this.m.assistantStore.inputs.uploaded(owner,request,index);
    return { ...captured(cap), name, file: index, kind: "file" };
  }
  private async progress(identity: Identity) {
    const { actor } = identity,
      owner = actor.id,
      m = this.m;
    const main = m.assistantMain.mainConversation(owner);
    const groups = new Map<string, InputProgress[number]>(),
      seen = new Set<string>();
    const inbox = this.decide(actor, { operation: "inbox.read" }).result === "allow";
    const personal =
      m.personal?.owner === owner && this.decide(actor, { operation: "personal.read" }).result === "allow"
        ? m.personal
        : undefined;
    const action = (turn: string, result: PersonalCommandResult) => {
      const item = personalItem(result);
      if (item.proposal) {
        const proposal = personal?.proposalsForTurn(turn).find((p) => p.id === item.proposal);
        if (proposal?.status === "expired" || proposal?.status === "rejected")
          return { ...item, state: proposal.status, proposal: undefined };
      }
      return item;
    };
    const findCapture = (id: string): InputItem => {
      try {
        const cap = m.inbox.collectionCapture(id, owner);
        if (cap.triage !== "discard") return captured(cap);
      } catch {
        /* Deleted captures cannot be retried. */
      }
      return { kind: "link", state: "unknown" };
    };
    const add = (request_id: string, created: string, item: InputItem) => {
      if (item.capture) seen.add(item.capture);
      const group = groups.get(request_id) ?? { request_id, created, items: [] };
      group.items.push(item);
      groups.set(request_id, group);
    };
    if(inbox)for(const file of this.hub.db.query<FileRow,[string]>(
      "SELECT request,slot,name,capture,created FROM capture_files WHERE owner=? ORDER BY created DESC LIMIT 64").all(owner)){
      if(!file.capture)continue;
      const item=findCapture(file.capture);
      if(item.capture)add(file.request,file.created,{...item,kind:"file",name:file.name,file:file.slot});
    }
    if (main) {
      if (inbox)
        for (const f of this.hub.db
          .query<
            FileRow,
            [string, string]
          >("SELECT request,slot,name,capture,created FROM desk_files WHERE owner=? AND conversation=? ORDER BY created DESC LIMIT 64")
          .all(owner, main)) {
          const item: InputItem = f.capture
            ? findCapture(f.capture)
            : { kind: "file", state: /\.(pdf|png|jpe?g)$/i.test(f.name) ? "stored" : "failed" };
          add(f.request, f.created, { ...item, kind: "file", name: f.name, file: f.slot });
        }
      const rows = this.hub.db
        .query<
          { record: string },
          [string]
        >("SELECT record FROM assistant_turns WHERE conversation=? ORDER BY rowid DESC LIMIT 40")
        .all(main);
      for (const row of rows) {
        const turn = AssistantTurn.parse(JSON.parse(row.record));
        const push = (item: InputItem) => add(turn.request_id, turn.created, item);
        for (const call of m.assistantStore.calls(turn.id)) {
          const result = call.result as
            | { capture?: string; items?: { note: string; state: string; kind?: string }[] }
            | undefined;
          const state = call.status === "failed" ? "failed" : call.status === "unknown" ? "unknown" : "pending";
          if ((call.name === "capture__import_link" || call.name==="capture__retry") && inbox)
            push(result?.capture ? findCapture(result.capture) : { kind: "link", state });
          if (
            (call.name === "work__task__create" || call.name === "work__task__update") &&
            this.decide(actor, { operation: "work.read" }).result === "allow"
          ) {
            const task = (call.result as { task?: { id?: string } } | undefined)?.task;
            push({ kind: "task", state: call.status === "succeeded" ? "ready" : state, note: task?.id });
          }
          if (call.name === "writing__save") {
            // An interrupted edit may have been finalized by journal recovery.
            // Reconcile just this owner's operation. The original turn stays unknown.
            let items = result?.items;
            if (!items && state === "unknown" && m.revisions &&
                this.decide(actor, { operation: "knowledge.history" }).result === "allow") {
              const edit = WritingSave.safeParse(call.args).data;
              if (edit?.op === "edit") {
                const batch = m.revisions.journal.batch(owner, writingRequestId(turn.id, edit));
                if (batch.length === edit.changes.length && batch.every(row => row.state !== "pending"))
                  items = batch.map(({ note, state }) => ({ note, state }));
              }
            }
            if (!items) push({ kind: "note", state });
            else
              for (const item of items)
                push({
                  kind: "note",
                  note: item.note,
                  state: item.state === "applied" ? "ready" : "conflict",
                  detail: item.kind,
                });
          }
        }
        for (const { result } of personal?.receipts(turn.id) ?? []) push(action(turn.id, result));
        if (groups.has(turn.request_id) || turn.status === "running")
          push({
            kind: "discussion",
            state:
              turn.status === "done"
                ? "ready"
                : turn.status === "running"
                  ? "pending"
                  : turn.status === "unknown"
                    ? "unknown"
                    : "failed",
          });
      }
    }
    if (this.decide(actor, { operation: "collection.read" }).result === "allow")
      for (const { input, view } of m.collections.recent(owner)) {
        const push = (item: InputItem) => add(input.request_id, view.created, { collection: view.id, ...item });
        if (!view.outcomes.length)
          push({
            kind: "collection",
            state: view.state === "failed" ? "failed" : view.state === "completed" ? "ready" : "pending",
          });
        for (const outcome of view.outcomes) {
          if (outcome.capture && inbox) push(findCapture(outcome.capture));
          else if (outcome.personal && personal)
            push(
              action(
                view.id,
                personal.receipts(view.id).find((r) => r.result.request_id === outcome.personal?.request_id)?.result ??
                  outcome.personal,
              ),
            );
          else if (!outcome.personal)
            push({
              kind: outcome.intent.kind === "task" ? "task" : "collection",
              state: outcome.state,
              note: outcome.resource?.id,
            });
        }
      }
    if (inbox) for (const cap of m.inbox.recent(owner)) if (!seen.has(cap.id)) add(cap.id, cap.created, captured(cap));
    const result = [...groups.values()].sort((a, b) => b.created.localeCompare(a.created)).slice(0, 40);
    for (const group of result)
      for (const item of group.items)
        if (
          item.note &&
          (await m.resources.resolve(item.note, identity, { readOnly: true }).catch(() => ({ status: "unavailable" })))
            .status !== "visible"
        )
          delete item.note;
    return InputProgress.parse(result);
  }
  async handle(request: Request, identity: Identity) {
    const { actor } = identity;
    if (actor.role !== "human") denied();
    const { pathname, searchParams: p } = new URL(request.url);
    const reply = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
    if (pathname.endsWith("/reading")) return reply(await this.reading(Id.parse(p.get("note")), identity));
    if (this.decide(actor, { operation: "assistant.read" }).result !== "allow") denied();
    if (pathname.endsWith("/files")) {
      if(this.decide(actor,{operation:"inbox.read"}).result!=="allow")denied();
      const command=DeviceFileRequest.parse(JSON.parse(await boundedText(request.body,4096)));
      const broker=deviceFiles(this.hub);
      if(command.op==="search" && containsSensitiveText(command.query))denied();
      const data=command.op==="inventory"?{coverage:[],files:[]}:
        await broker.run(actor.id,command.op==="read"?{op:"read",key:command.key,revision:command.revision}:command,
          command.op==="read"?command.device:undefined,request.signal);
      return reply(DeviceFileResult.parse({devices:broker.inventory(actor.id),...data}));
    }
    if (pathname.endsWith("/inputs")) return reply(await this.progress(identity));
    if (request.method === "POST") {
      const raw = await boundedText(request.body, 11204096).catch(invalid);
      return reply(await this.upload(DeskFile.parse(JSON.parse(raw)), identity));
    }
    if (this.decide(actor, { operation: "inbox.read" }).result !== "allow") denied();
    const request_id = RequestId.parse(p.get("request")),
      index = Number(p.get("index"));
    const row = this.hub.db
      .query<
        { name: string; bytes: Uint8Array; capture:string|null },
        [string, string, number, string]
      >("SELECT name,bytes,capture FROM desk_files WHERE owner=? AND request=? AND slot=? AND conversation=?")
      .get(actor.id, request_id, index, this.m.assistantMain.mainConversation(actor.id) ?? "") ??
      this.hub.db.query<{name:string;bytes:Uint8Array;capture:string},[string,string,number]>(
       "SELECT name,bytes,capture FROM capture_files WHERE owner=? AND request=? AND slot=?").get(actor.id,request_id,index);
    if (!row) denied();
    if(row.capture){
      const cap=this.m.inbox.collectionCapture(row.capture,actor.id);
      if(cap.triage==="discard" || (cap.entity?.id&&(await this.m.resources.resolve(cap.entity.id,identity)).status!=="visible"))denied();
    }
    return reply(DeskFile.parse({ request_id, index, name: row.name, data: Buffer.from(row.bytes).toString("base64") }));
  }
}
