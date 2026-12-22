import { createHash, randomBytes } from "node:crypto";
import {
  CAPTURE_LIMITS, Capture, CaptureCommand, CaptureCreate, CaptureCreateResult, CaptureList, CaptureListArgs, CaptureProxyUpdate,
  KnowledgeAIBinding, KnowledgeAIBindingUpdate, KnowledgeAiNoteCreateArgs, type CaptureError, type NoteRef, type Glance, type CaptureGlanceToolArgs, type CaptureGlanceToolResult,
  type CollectionMaterial, type CollectionSubmit,
} from "@lumio/schema";
import { CoreError, newId } from "@lumio/foundation";
import { noteById, readKnowledgeDocument, showOriginal, type NoteTrashMove, type SqliteArtifacts } from "@lumio/storage";
import type { AIConfigurationService } from "./ai-config.ts";
import type { HubConfig } from "./config.ts";
import { Glances, windowText } from "./glances.ts";
import { HubError } from "./errors.ts";
import { captureKind, extractCapture, normalizeCaptureUrl, type Extracted } from "./inbox-extract.ts";
import { bilibiliDescription, bilibiliJobUrl, readBilibiliJob, startBilibiliJob } from "./inbox-bilibili.ts";
import { CaptureFailure, type CaptureNetwork } from "./inbox-fetch.ts";
import { transcriptionAuditPrefix } from "./capture-job-attention.ts";
import { candidateTitle, suggestCaptureTitle } from "./capture-title.ts";
import { InboxFiles } from "./inbox-files.ts";
import { Jobs } from "./jobs.ts";
import type { InboxProxySettings } from "./inbox-proxy-settings.ts";
import { inboxConflict, inboxMissing, InboxStore, type StoredCapture } from "./inbox-store.ts";
import { captureCardTitle, summarizeOriginal, type SummaryModel } from "./inbox-summary.ts";
import { boundedText } from "./knowledge-authoring.ts";
import { text as msg } from "./messages.ts";
import type { HubStore, Identity } from "./store.ts";
import { assertNoteVisible, type Trash, type TrashCompanion } from "./trash.ts";

export const INBOX_ROUTES = [
  { operation: "inbox.create", method: "POST", pattern: /^\/v2\/inbox\/captures$/, path: "/v2/inbox/captures" },
  { operation: "inbox.read", method: "GET", pattern: /^\/v2\/inbox\/captures$/, path: "/v2/inbox/captures" },
  { operation: "inbox.read", method: "GET", pattern: /^\/v2\/inbox\/captures\/(cap_[0-9A-HJKMNP-TV-Z]{26})$/, path: "/v2/inbox/captures/<id>" },
  { operation: "inbox.command", method: "POST", pattern: /^\/v2\/inbox\/captures\/(cap_[0-9A-HJKMNP-TV-Z]{26})\/commands$/, path: "/v2/inbox/captures/<id>/commands" },
  { operation: "inbox.proxy-settings", method: "GET", pattern: /^\/v2\/inbox\/proxy-settings$/, path: "/v2/inbox/proxy-settings" },
  { operation: "inbox.proxy-settings", method: "PUT", pattern: /^\/v2\/inbox\/proxy-settings$/, path: "/v2/inbox/proxy-settings" },
  { operation: "inbox.bindings", method: "GET", pattern: /^\/v2\/ai\/knowledge-bindings$/, path: "/v2/ai/knowledge-bindings" },
  { operation: "inbox.bindings", method: "PUT", pattern: /^\/v2\/ai\/knowledge-bindings$/, path: "/v2/ai/knowledge-bindings" },
] as const;
type InboxOperation = typeof INBOX_ROUTES[number]["operation"];

const photoExtractor = "glance-photo@1";

const invalid = (key = "inbox.invalid") => new HubError("INVALID", { key, args: [] });
const busy = (capture: Capture) => capture.state === "queued" || capture.state === "extracting" || capture.card === "pending";
const requestKey = (capture: string, command: CaptureCommand) =>
  `${capture}:discard:${createHash("sha256").update(JSON.stringify(command)).digest("hex")}`;

export interface InboxOptions {
  network?: CaptureNetwork;
  vision?: AIConfigurationService["describeImage"];
  model?: (owner: string, profile: string) => SummaryModel;
  titleModel?: (owner: string) => SummaryModel | undefined;
}

export class Inbox {
  private readonly state: InboxStore;
  private readonly files: InboxFiles;
  private readonly stopping = new AbortController();
  private worker?: Promise<void>;
  private transcriptionPoll?: ReturnType<typeof setTimeout>;
  private readonly indexOptions: { stateDir: string };

  constructor(private readonly config: HubConfig, private readonly hub: HubStore, private readonly ai: AIConfigurationService,
    private readonly trash: () => Trash, private readonly exclusive: <T>(action: () => Promise<T>) => Promise<T>,
    private readonly now: () => Date, private readonly issue: (path: string, message: string) => void, private readonly proxy: InboxProxySettings,
    private readonly options: InboxOptions = {},
    private readonly onReady: (capture: Capture) => void, private readonly glances: Glances, private readonly artifacts: SqliteArtifacts) {
    this.state = new InboxStore(hub.db);
    ai.knowledgeProfileInUse = (profile, nextEngine) => this.state.profileInUse(profile, nextEngine);
    this.files = new InboxFiles(config, issue, hub.db);
    this.indexOptions = { stateDir: config.stateDir };
  }

  start() {
    for (const value of this.state.interrupted()) {
      const { capture } = value;
      if (value.transcriptionJob) continue;
      if (capture.state === "extracting") this.update(value, { state: "failed", error: this.error("extract_failed") });
      else this.update(value, { card: "failed", error: this.error("summary_failed") });
    }
    this.schedule();
  }

  recent(owner:string){return this.state.list(owner,{untriaged:false,limit:20}).captures}
  async submitMaterial(owner:string,input:CaptureCreate) {
    if (!this.config.vault) throw invalid("knowledge.no_vault");
    const result=await this.exclusive(async()=>this.create(owner,CaptureCreate.parse(input)));
    this.schedule();
    return result.capture;
  }

  collectionCapture(id: string, owner: string): Capture { return this.state.get(id, owner).capture; }

  importedPaper(owner:string,id:string){
    const {input,capture,fromCollection}=this.state.get(id,owner);
    if(fromCollection||!input.request_id.startsWith("import:")||input.channel!=="web"||!input.url||
      input.content||capture.kind!=="paper"||capture.triage==="discard")throw inboxMissing();
    return capture;
  }

  async retryPaper(identity:Identity,id:string,revision:number,request:string,guard:()=>Promise<void>){
    const result=await this.exclusive(async()=>{
      await guard();
      const capture=this.importedPaper(identity.actor.id,id);
      if(capture.entity||capture.original)throw inboxConflict();
      return this.command(id,CaptureCommand.parse({request_id:request,action:{op:"retry"},expected_revision:revision}),identity);
    });
    this.schedule();
    return result;
  }

  async saveCollection(owner: string, request_id: string, source: CollectionSubmit, material: CollectionMaterial, displayTitle?: string): Promise<Capture> {
    if (!this.config.vault) throw invalid("knowledge.no_vault");
    const channel = source.entry === "extension" ? "extension" : source.entry.startsWith("desktop-") ? "desktop" : "share";
    const body = material.text ?? (material.kind === "video" ? material.url : undefined);
    const content = body ? { format: "markdown" as const, body } : undefined;
    const input = CaptureCreate.parse({
      request_id, channel, title: material.title ?? displayTitle,
      ...(source.glance ? { glance: source.glance } : { url: material.url, content }),
    });
    const capture = await this.exclusive(async () => this.hub.db.transaction(() => {
      const created = this.create(owner, input);
      const stored = this.state.get(created.capture.id, owner);
      if (created.duplicate === "existing" && stored.capture.state === "failed" && content && !stored.plan) {
        stored.fromCollection = true;
        stored.displayTitle = displayTitle;
        stored.collectedContent = content;
        return this.update(stored, { state: "queued", error: undefined, attempt: stored.capture.attempt + 1 });
      }
      if (created.duplicate !== "none" || stored.capture.state !== "queued") return stored.capture;
      stored.fromCollection = true;
      stored.displayTitle = displayTitle;
      stored.collectedContent = content;
      return this.update(stored, { ...(material.kind === "video" || material.kind === "paper" ? { kind: material.kind } : {}) });
    }).immediate());
    this.schedule();
    return capture;
  }

  async stop() {
    this.stopping.abort();
    clearTimeout(this.transcriptionPoll);
    await this.worker;
    await this.proxy.drain();
  }

  async handle(request: Request, operation: InboxOperation, id: string | undefined, identity: Identity): Promise<Response> {
    if (identity.actor.role !== "human") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
    const owner = identity.actor.id;
    const params = new URL(request.url).searchParams;
    const respond = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
    if (operation === "inbox.proxy-settings") {
      if (request.method === "GET") return respond(this.proxy.view());
      const input = CaptureProxyUpdate.safeParse(await this.json(request, 40_960));
      if (!input.success) throw invalid("inbox.proxy.invalid");
      return respond(await this.proxy.update(input.data));
    }
    if (operation === "inbox.bindings") {
      if (request.method === "GET") return respond(this.state.bindings(owner));
      const input = KnowledgeAIBindingUpdate.safeParse(await this.json(request));
      if (!input.success) throw invalid();
      return respond(await this.exclusive(async () => this.bind(owner, input.data)));
    }
    if (!this.config.vault) throw invalid("knowledge.no_vault");
    if (operation === "inbox.create") {
      const input = CaptureCreate.safeParse(await this.json(request));
      if (!input.success) throw invalid();
      const result = await this.exclusive(async () => this.create(owner, input.data));
      this.schedule();
      return respond(result, result.duplicate === "none" ? 202 : 200);
    }
    if (operation === "inbox.command") {
      const input = CaptureCommand.safeParse(await this.json(request));
      if (!input.success) throw invalid();
      const result = await this.exclusive(() => this.command(id!, input.data, identity));
      this.schedule();
      return respond(result);
    }
    if (id) return respond(this.state.get(id, owner).capture);
    const flags = params.get("untriaged"), limit = params.get("limit");
    const args = CaptureListArgs.safeParse({
      untriaged: flags === "true" ? true : flags === "false" ? false : flags ?? undefined,
      limit: limit === null ? undefined : /^\d+$/.test(limit) ? Number(limit) : NaN,
    });
    if (!args.success) throw invalid();
    return respond(CaptureList.parse(this.state.list(owner, args.data)));
  }

  private async json(request: Request, limit = 6 * CAPTURE_LIMITS.max_content_chars + 32_768): Promise<unknown> {
    try { return JSON.parse(await boundedText(request.body, limit)); }
    catch { throw invalid(); }
  }

  private create(owner: string, input: CaptureCreate, glanceReason?: string): CaptureCreateResult {
    const signature = glanceReason ? ["create", input, glanceReason] : ["create", input];
    return this.hub.db.transaction(() => {
      const replay = this.state.receipt(owner, input.request_id, signature);
      if (replay) return CaptureCreateResult.parse(replay);
      const glance = input.glance ? this.glances.get(input.glance, owner) : undefined;
      if (glance && this.glances.isHubURL(glance.url)) throw invalid("glance.already_in_lumio");
      const originalURL = glance?.url ?? input.url;
      let url: string | undefined;
      try { url = originalURL ? normalizeCaptureUrl(originalURL) : undefined; }
      catch { throw invalid("inbox.blocked"); }
      const previous = !glance && url ? this.state.byUrl(owner, url)?.capture : undefined;
      const now = this.now(), time = now.toISOString();
      const capture = previous ?? this.state.put({ input, glanceReason, capture: {
        id: newId("cap", now, randomBytes), owner, channel: input.channel, url,
        original_url: url !== originalURL ? originalURL : undefined, title: input.title ?? glance?.page?.title ?? (glance && this.glanceTitle(glance)),
        glance: glance?.id,
        kind: glance && (glance.page || captureKind(url) !== "paper") ? url ? "web" : "text" : captureKind(url), state: "queued", card: "none", attempt: 1, revision: 1, created: time, updated: time,
        triage: input.triage, triaged: input.triage ? time : undefined,
      } });
      if (glance) this.glances.claim(glance.id, owner, "capture", capture.id);
      const result = CaptureCreateResult.parse({
        capture, duplicate: previous ? previous.triage === "discard" ? "discarded" : "existing" : "none",
      });
      this.state.finish(owner, input.request_id, signature, result);
      return result;
    }).immediate();
  }

  async captureGlance(owner: string, glanceId: string, message: string, request: string, args: CaptureGlanceToolArgs): Promise<CaptureGlanceToolResult> {
    const result = await this.exclusive(async () => {
      if (!this.config.vault) throw invalid("knowledge.no_vault");
      const glance = this.glances.get(glanceId, owner);
      if (glance.used_by.message !== message) throw inboxConflict();
      if (glance.used_by.capture) {
        const { capture } = this.state.get(glance.used_by.capture, owner);
        return { capture: capture.id, title: capture.title };
      }
      const { capture } = this.create(owner, { glance: glanceId, title: args.title, request_id: request, channel: "desktop" }, args.reason);
      return { capture: capture.id, title: capture.title };
    });
    this.schedule();
    return result;
  }

  ownsSavedGlance(owner: string, capture: string, glance: string): boolean {
    const { capture: saved } = this.state.get(capture, owner);
    return saved.glance === glance && saved.triage !== "discard";
  }

  private glanceTitle(glance: Glance): string {
    const window = glance.window_title?.trim();
    const detail = (glance.pointing.text ?? windowText(glance)).replace(/\s+/g, " ").trim().slice(0, 65);
    return [...(window && detail ? [window, detail] : [window || detail || glance.app.name]).join(" · ")].slice(0, 200).join("");
  }

  embeddingProfile(owner: string): string | undefined {
    return this.state.binding(owner, "knowledge.embedding")?.profile;
  }

  async attachmentDescription(owner:string,bytes:Buffer,format:string,signal?:AbortSignal) {
    const profile=this.state.binding(owner,"knowledge.vision")?.profile ?? this.ai.defaultAssistantProfile(owner);
    if(!profile)return;
    const describe=this.options.vision ?? this.ai.describeImage.bind(this.ai);
    const timeout=AbortSignal.any([this.stopping.signal,AbortSignal.timeout(30000),...(signal?[signal]:[])]);
    return (await describe(owner,profile,{bytes,format},"",this.config.captureSummaryLanguage,timeout).catch(()=>undefined))?.body;
  }

  visionEnabled(owner: string): boolean {
    return !!this.state.binding(owner, "knowledge.vision");
  }

  private async glanceOriginal(glance: Glance, capture: Capture): Promise<Extracted> {
    if (glance.page) {
      const archived = glance.page.purged && capture.entity?.id
        ? await showOriginal(this.config.vault, capture.entity.id, this.indexOptions) : undefined;
      const body = archived?.body ?? await this.glances.pageText(glance);
      if (body) return {
        note: { kind: "web", title: capture.title ?? this.glanceTitle(glance), url: capture.url, tags: [] },
        body, extractor: glance.page.extractor, lang: glance.page.lang, sourceTitle: glance.page.title,
      };
    }
    const binding = this.state.binding(capture.owner, "knowledge.vision");
    const recognizedText = windowText(glance);
    let content = recognizedText;
    let extractor = "glance-ocr@1";
    if (binding && glance.image && !glance.image.purged) {
      try {
        const image = await this.glances.markedImage(glance);
        const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(30_000)]);
        const describe = this.options.vision ?? this.ai.describeImage.bind(this.ai);
        const result = await describe(capture.owner, binding.profile, image, recognizedText, this.config.captureSummaryLanguage, signal);
        if (result.body.trim()) {
          content = result.body.slice(0, CAPTURE_LIMITS.max_content_chars);
          extractor = result.kind === "photo" ? photoExtractor : "glance-vision@1";
        }
      } catch { this.stopping.signal.throwIfAborted(); }
    }
    const body = extractor === photoExtractor ? `## ${msg("glance.photo_description")}\n\n${content}\n` : [
      glance.pointing.text ? `## ${msg("glance.pointed_paragraph")}\n\n${glance.pointing.text}` : undefined,
      `## ${msg("glance.window_text")}\n\n${content || glance.window_title || glance.app.name}`,
    ].filter(Boolean).join("\n\n") + "\n";
    return { note: { kind: "web", title: capture.title ?? this.glanceTitle(glance), url: capture.url, tags: [] }, body, extractor };
  }

  private bind(owner: string, input: KnowledgeAIBindingUpdate) {
    const signature = ["binding", input];
    return this.hub.db.transaction(() => {
      const replay = this.state.receipt(owner, input.request_id, signature);
      if (replay) return KnowledgeAIBinding.array().parse(replay);
      if (input.profile) {
        const { profile, connection } = this.ai.get(owner, input.profile);
        const engine = input.purpose === "knowledge.embedding" ? "embedding" : "lumio"; // knowledge.vision 也用 lumio 引擎（ADR 0066）
        if (profile.engine !== engine || !connection.base_url) throw invalid("ai.engine_mismatch");
      }
      const result = this.state.bind(owner, input);
      this.state.finish(owner, input.request_id, signature, result);
      return result;
    }).immediate();
  }

  private async command(id: string, input: CaptureCommand, identity: Identity): Promise<Capture> {
    const owner = identity.actor.id, signature = ["command", id, input];
    const replay = this.state.receipt(owner, input.request_id, signature);
    if (replay) return Capture.parse(replay);
    const value = this.state.get(id, owner), capture = value.capture;
    const action = input.action;
    const discard = action.op === "triage" && action.triage === "discard";
    const discardRequest = requestKey(id, input);
    if (discard && capture.triage === "discard" &&
      this.hub.db.query("SELECT 1 FROM trash_requests WHERE actor=? AND request=?").get(owner, discardRequest)) {
      this.state.finish(owner, input.request_id, signature, capture);
      return capture;
    }
    if (capture.revision !== input.expected_revision || busy(capture) || capture.triage === "discard") throw inboxConflict();
    let patch: Partial<Capture>;
    if (action.op === "retry" || action.op === "reextract") {
      if (action.op === "retry" ? capture.state !== "failed" : capture.state !== "ready") throw inboxConflict();
      if (action.op === "retry" && action.content) {
        if (value.plan) throw inboxConflict();
        value.input = { ...value.input, content: action.content };
      }
      if (action.op === "reextract" && capture.url) value.input = { ...value.input, content: undefined };
      patch = { state: "queued", error: undefined, attempt: capture.attempt + 1 };
    } else if (action.op === "triage" && !capture.entity?.id && !value.plan && capture.state === "failed") {
      patch = { triage: action.triage, triaged: this.now().toISOString() };
    } else {
      if (!capture.entity?.id || (action.op === "summarize" && capture.state !== "ready")) throw inboxConflict();
      assertNoteVisible(this.hub.db, capture.entity.id);
      const note = await noteById(this.config.vault, capture.entity.id, this.indexOptions);
      if (!note) throw inboxMissing();
      if (action.op === "summarize") {
        if (!this.state.binding(owner, "knowledge.summary")) {
          const photo = action.depth === "card" && capture.glance &&
            (await showOriginal(this.config.vault, note.id!, this.indexOptions)).frontmatter.extractor === photoExtractor;
          if (!photo) throw invalid("inbox.summary_unconfigured");
        }
        value.summary = action.depth;
        patch = { card: "pending", error: undefined, entity: note };
      } else if (action.triage === "discard") {
        const { revision } = await readKnowledgeDocument(this.config.vault, note.id!, this.indexOptions);
        await this.trash().deleteNoteLocked(note.id!, { request_id: discardRequest, expected_revision: revision }, identity);
        const result = this.state.get(id, owner).capture;
        this.state.finish(owner, input.request_id, signature, result);
        return result;
      } else {
        await this.files.status(note, action.triage, this.now(), owner);
        patch = { entity: note, triage: action.triage, triaged: this.now().toISOString() };
      }
    }
    return this.hub.db.transaction(() => {
      const result = this.update(value, patch);
      this.state.finish(owner, input.request_id, signature, result);
      return result;
    })();
  }

  async companions(entity: string): Promise<TrashCompanion[]> {
    const captures = this.state.byEntity(entity);
    if (captures.some(value => busy(value.capture))) throw inboxConflict();
    const result = new Map<string, TrashCompanion>();
    for (const { capture } of captures) {
      if (capture.original) result.set(capture.original, { path: capture.original, owner: entity, original: true });
      const id = capture.ai_note;
      const note = id ? await noteById(this.config.vault, id, this.indexOptions) : undefined;
      if (note?.type === "ai-note") result.set(note.path, { path: note.path, owner: id! });
    }
    return [...result.values()];
  }

  /** Called inside the trash journal's final database transaction. */
  trashed(entity: string, action: "delete-note" | "restore" | "purge", moves: readonly NoteTrashMove[], notePath?: string) {
    if (action === "purge") this.glances.purgeKnowledge(entity);
    for (const value of this.state.byEntity(entity)) {
      if (action === "delete-note") {
        if (value.capture.triage !== "discard") value.previousTriage = value.capture.triage;
        this.update(value, { triage: "discard", triaged: this.now().toISOString() });
      } else if (action === "restore") {
        const { capture } = value;
        const original = moves.find(move => move.original && move.owner === entity)?.to ?? capture.original;
        const note = capture.entity && notePath ? { ...capture.entity, path: notePath } : capture.entity;
        const triage = value.previousTriage;
        value.previousTriage = undefined;
        this.update(value, { entity: note, original, triage, triaged: triage ? this.now().toISOString() : undefined });
      }
    }
  }

  private update(value: StoredCapture, patch: Partial<Capture>): Capture {
    const capture = { ...value.capture, ...patch, updated: this.now().toISOString(), revision: value.capture.revision + 1 };
    value.capture = this.state.put({ ...value, capture });
    return value.capture;
  }

  private error(code: CaptureError["code"]): CaptureError { return new CaptureFailure(code).description(); }

  private schedule() {
    if (this.worker || !this.config.vault || this.stopping.signal.aborted) return;
    this.worker = Promise.resolve().then(async () => {
      await this.resumeTranscriptions();
      while (!this.stopping.signal.aborted) {
        const value = this.state.next();
        if (!value) break;
        if (value.capture.state === "queued") await this.process(value);
        else await this.summarize(value);
      }
    }).catch(() => this.issue("inbox", msg("inbox.worker_failed"))).finally(() => {
      this.worker = undefined;
      if (!this.stopping.signal.aborted && !this.transcriptionPoll && this.state.pendingTranscriptions().length) {
        this.transcriptionPoll = setTimeout(() => {
          this.transcriptionPoll = undefined;
          this.schedule();
        }, 1500);
      }
    });
  }

  private async resumeTranscriptions() {
    const jobs = new Jobs(this.hub);
    for (const value of this.state.pendingTranscriptions()) {
      if (this.stopping.signal.aborted) return;
      try {
        const extracted = await readBilibiliJob(jobs, this.artifacts, value.transcriptionJob!, value.capture, this.now(), this.extensionVideoDescription(value));
        if (extracted && !this.stopping.signal.aborted) await this.process(value, extracted);
      } catch (cause) { this.failExtraction(value.capture, cause); }
    }
  }

  private extensionVideoDescription(value: StoredCapture) {
    if (value.capture.channel === "extension") return bilibiliDescription(value.input.content);
  }

  private async queueTranscription(value: StoredCapture, glance?: Glance) {
    const { capture } = value;
    const config = this.config.bilibiliTranscription;
    const desktopSave = glance && capture.channel === "desktop" && !glance.used_by.message;
    if (!config || !capture.url || (glance ? !desktopSave : capture.kind !== "video")) return false;
    if (value.input.content && this.extensionVideoDescription(value) === undefined) return false;
    const url = await bilibiliJobUrl(capture.url, this.stopping.signal, this.options.network ?? this.proxy.network());
    if (!url) return false;
    this.hub.db.transaction(() => {
      const job = startBilibiliJob(this.hub, config, url, this.now());
      value.transcriptionJob = job.spec.id;
      if (capture.kind === "video") this.state.put(value);
      else this.update(value, { kind: "video" });
      this.hub.audit(this.hub.recoveryIdentity(capture.owner), "inbox.extract", "allow", undefined, transcriptionAuditPrefix + job.spec.id);
    })();
    return true;
  }

  private failExtraction(capture: Capture, cause: unknown) {
    const error = cause instanceof CaptureFailure ? cause.description() : this.error("extract_failed");
    const value = this.state.get(capture.id, capture.owner);
    value.transcriptionJob = undefined;
    this.update(value, { state: "failed", error });
    this.hub.audit(this.hub.recoveryIdentity(capture.owner), "inbox.extract", "allow", undefined, error.code);
  }

  private async displayTitle(value: StoredCapture, extracted: Extracted, glance?: Glance): Promise<string | undefined> {
    if (value.fromCollection) return value.displayTitle;
    if (glance?.used_by.message && value.input.title) return value.input.title;
    const { capture } = value;
    try {
      const provider = this.options.titleModel?.(capture.owner);
      if (provider) {
        const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(10_000)]);
        const title = await suggestCaptureTitle(provider, extracted.note.title, extracted.body, signal);
        if (title) return title;
      }
    } catch { this.stopping.signal.throwIfAborted(); }
    if (glance && !capture.url) return candidateTitle(glance.window_title) ?? msg("glance.screenshot_title", glance.app.name);
  }

  private async process(value: StoredCapture, transcription?: Extracted) {
    const capture = transcription ? value.capture : this.update(value, { state: "extracting" });
    try {
      const glance = capture.glance && capture.kind !== "paper" ? this.glances.get(capture.glance, capture.owner) : undefined;
      const content = value.collectedContent ?? value.input.content;
      if (!value.plan && !transcription && !value.fromCollection && await this.queueTranscription(value, glance)) return;
      const extracted = value.plan ? undefined : transcription ?? (glance && !content ? await this.glanceOriginal(glance, capture)
        : await extractCapture(capture.url, capture.kind!, capture.title, content,
          this.stopping.signal, this.options.network ?? this.proxy.network()));
      const title = extracted && !capture.entity ? await this.displayTitle(value, extracted, glance) : undefined;
      await this.exclusive(async () => {
        if (!value.plan) {
          const now = this.now();
          const entityId = newId(extracted!.note.kind === "paper" ? "pap" : "src", now, randomBytes);
          const screenshot = glance?.image && !glance.image.purged ? glance.image.file : undefined;
          value.plan = await this.files.prepare(capture, extracted!, entityId, now, glance && {
            captured: glance.captured,
            // The YAML round trip must preserve these fields. Omit absent optional keys.
            glance: {
              id: glance.id, app: glance.app, pointing: glance.pointing.method,
              ...(glance.window_title !== undefined && { window: glance.window_title }),
              ...(screenshot && { screenshot }),
            },
          }, title);
          this.state.put(value);
        }
        const plan = value.plan;
        await this.files.publish(capture, plan);
        const createCard = plan.extraction.extractor === photoExtractor || !!this.state.binding(capture.owner, "knowledge.summary");
        value.ownsEntity ??= plan.entityBytes !== undefined;
        value.summary = "card";
        this.hub.db.transaction(() => {
          value.plan = undefined;
          value.transcriptionJob = undefined;
          const ready = this.update(value, {
            state: "ready", entity: plan.entity, title: plan.entity.title, original: plan.original, error: undefined,
            card: createCard ? "pending" : capture.ai_note ? capture.card : "none",
          });
          if (glance && ready.entity?.id) {
            this.glances.transfer(glance.id, ready.id, ready.entity.id, this.hub.recoveryIdentity(capture.owner).actor,
              () => this.state.get(ready.id, capture.owner).capture.entity?.id === ready.entity!.id);
          }
          this.hub.audit(this.hub.recoveryIdentity(capture.owner), "inbox.extract", "allow", undefined, `ready:${capture.id}`);
          this.onReady(ready);
        })();
      });
    } catch (cause) { this.failExtraction(capture, cause); }
  }

  private async summarize(value: StoredCapture) {
    const { capture } = value, owner = capture.owner;
    const actor: Identity = { actor: this.hub.inboxActor(), label: "inbox-summary" };
    try {
      if (!capture.entity?.id) throw inboxMissing();
      assertNoteVisible(this.hub.db, capture.entity.id);
      const original = await showOriginal(this.config.vault, capture.entity.id, this.indexOptions);
      const photo = value.summary !== "deep" && original.frontmatter.extractor === photoExtractor;
      const binding = photo ? undefined : this.state.binding(owner, "knowledge.summary");
      if (!photo && !binding) { this.update(value, { card: capture.ai_note ? "ready" : "none", error: undefined }); return; }
      const id = value.cardId ??= newId("ain", this.now(), randomBytes);
      this.state.put(value);
      assertNoteVisible(this.hub.db, id);
      const existing = await noteById(this.config.vault, id, this.indexOptions);
      const revision = existing ? (await readKnowledgeDocument(this.config.vault, id, this.indexOptions)).revision : undefined;
      if (!revision && capture.ai_note) throw inboxMissing();
      const pointed = capture.glance ? this.glances.get(capture.glance, owner).pointing.text : undefined;
      const input = binding ? await summarizeOriginal(this.config, capture, original.body, value.summary ?? "card",
        (this.options.model ?? this.ai.model.bind(this.ai))(owner, binding.profile), this.stopping.signal, value.glanceReason, pointed)
        : KnowledgeAiNoteCreateArgs.parse({ title: captureCardTitle(capture), body: original.body.trim(),
          derived_from: [capture.entity.id, capture.id, ...(capture.url ? [capture.url] : [])] });
      await this.exclusive(async () => {
        if (binding) {
          const current = this.state.binding(owner, "knowledge.summary");
          if (current?.profile !== binding.profile || current.revision !== binding.revision) throw inboxConflict();
        }
        assertNoteVisible(this.hub.db, capture.entity!.id!);
        assertNoteVisible(this.hub.db, id);
        const now = this.now();
        const note = await this.files.card(id, input, actor.actor.id, now, revision, owner);
        await this.files.embed(original.note, note, owner, now);
        this.update(value, { ai_note: id, card: value.summary === "deep" ? "deep" : "ready", error: undefined });
        this.hub.audit(actor, revision ? "knowledge.ainote.update" : "knowledge.ainote.create", "allow", undefined, `applied:${id}`);
      });
    } catch {
      this.update(value, { card: "failed", error: this.error("summary_failed") });
      this.hub.audit(actor, "inbox.summary", "allow", undefined, "summary_failed");
    }
  }
}
