import { randomBytes } from "node:crypto";
import { AI_NOTE_CAPABILITY_NAMES, type KnowledgeBodyCommand, type ClaimEvidence, type NoteDetail, Id, type KnowledgeAiNoteCommand } from "@lumio/schema";
import { CoreError, newId } from "@lumio/foundation";
import { KnowledgeCreationStore, KnowledgeEditingStore, openVaultGit, readKnowledgeDocument, updateIndex } from "@lumio/storage";
import type { HubConfig } from "./config.ts";
import type { HubStore, Identity } from "./store.ts";
import { HubError } from "./errors.ts";
import { assertNoteVisible } from "./trash.ts";
import { text as msg } from "./messages.ts";
import type { ConversationSource, Resources } from "./resources.ts";

export class AiNotes {
  private readonly creations: KnowledgeCreationStore;
  private readonly edits: KnowledgeEditingStore;

  constructor(private config: HubConfig, private store: HubStore, private resources: Resources,
    private exclusive: <T>(action: () => Promise<T>) => Promise<T>,
    private issue: (path: string, message: string) => void, private now: () => Date) {
    this.creations = new KnowledgeCreationStore(store.db, config.vault);
    this.edits = new KnowledgeEditingStore(store.db, config.vault, { stateDir: config.stateDir });
  }

  private async validateEvidence(evidence: ClaimEvidence) {
    const notes = new Map<string, Awaited<ReturnType<typeof readKnowledgeDocument>>>();
    for (const claim of evidence) {
      let quoted = false;
      for (const target of claim.sources) {
        let doc = notes.get(target.id);
        if (!doc) {
          doc = await readKnowledgeDocument(this.config.vault, target.id, { stateDir: this.config.stateDir });
          notes.set(target.id, doc);
        }
        const lines = doc.document.body.split(/\r\n|\r|\n/);
        if (doc.revision !== target.revision || target.line - 1 + target.count > lines.length)
          throw new HubError("CONFLICT", { key: "editing.revision_conflict", args: [] });
        const selection = lines.slice(target.line - 1, target.line - 1 + target.count).join("\n");
        if (selection.includes(claim.claim)) quoted = true;
      }
      if (claim.kind === "quotation" && !quoted) throw new HubError("INVALID", { key: "editing.invalid", args: [] });
    }
  }

  async execute(input: KnowledgeAiNoteCommand | KnowledgeBodyCommand, identity: Identity, conversation?: ConversationSource, guard?: () => Promise<void>) {
    const { operation, request_id } = input, actor = identity.actor.id;
    const currentSource = conversation?.message ?? identity.job;
    const validateSources = async (sources: readonly string[]) => {
      for (const source of new Set(sources)) {
        if (Id.safeParse(source).success && (await this.resources.resolve(source, identity, { conversation })).status !== "visible")
          throw new HubError("FORBIDDEN", { key: "knowledge.ai_note_source_unavailable", args: [] }, { reason: "source-unavailable" });
      }
    };
    const finalize = async (path: string, bytes: Buffer, writer = actor) => {
      await updateIndex(this.config.vault, { stateDir: this.config.stateDir });
      const git = await openVaultGit(this.config.vault);
      if (git) try {
        await git.add(path, bytes);
        await git.commit([path], operation.op === "knowledge.note.update" ? "lumio: edit knowledge note" : "lumio: save AI note", { "Lumio-Actor": writer, ...(identity.job && writer === actor ? { "Lumio-Job": identity.job } : {}) });
      } catch (cause) {
        this.issue(path, msg("knowledge.commit_failed"));
        throw cause;
      }
    };
    try {
      return await this.exclusive(async () => {
        await guard?.();
        const now = this.now();
        const audit = (target: string) => this.store.audit(identity, operation.op, "allow", undefined, `applied:${target}`);
        const editHooks = {
          now,
          finalize: (doc: NoteDetail, bytes: Buffer, writer: string) => finalize(doc.note.path, bytes, writer),
          audit: (doc: NoteDetail, writer: string) => {
            if (writer === actor) audit(doc.note.id!);
            else this.store.audit(this.store.recoveryIdentity(writer), "knowledge.update", "allow", undefined, `recovered:${doc.note.id}`);
          },
        };
        if (operation.op === "knowledge.note.update") {
          const { note } = operation.args;
          const visible = async () => {
            assertNoteVisible(this.store.db, note);
            if (process.env.LUMIO_VERSION_WRITES === "0" || process.env.LUMIO_SHARED_WRITING === "0" ||
                note.startsWith("ast_") || (await this.resources.resolve(note, identity, { conversation })).status !== "visible")
              throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
          };
          await visible();
          const human = identity.actor.role === "human";
          return this.edits.updateBody(actor, { request_id, operation }, {
            ...editHooks, beforeWrite: visible,
            origin: { actor, owner: human ? actor : conversation?.owner, writer: human ? "human" : "ai",
              reason: "body", source: currentSource },
          });
        }
        const evidence = operation.args.evidence ?? [];
        // Evidence pointers do not grant access. Only public knowledge documents can be cited.
        const ids = evidence.flatMap(item => item.sources.map(source => source.id));
        await validateSources(ids);
        if (operation.op === AI_NOTE_CAPABILITY_NAMES[1] && ids.includes(operation.args.note))
          throw new HubError("INVALID", { key: "editing.invalid", args: [] });
        const origin = { actor, owner:conversation?.owner, writer:"ai" as const, reason:"assistant", source:currentSource,
          model:"model" in operation.args ? operation.args.model : undefined };
        if (operation.op === AI_NOTE_CAPABILITY_NAMES[0]) {
          await validateSources([...(operation.args.derived_from ?? []), ...(currentSource ? [currentSource] : [])]);
          return this.creations.createAiNote(actor, request_id, operation.args, { now, newId: prefix => newId(prefix, now, randomBytes), tz: "UTC" }, {
            origin, validateNew: async () => { await this.validateEvidence(evidence); await guard?.(); },
            finalize: (result, bytes) => finalize(result.note.path, bytes),
            audit: result => audit(result.note.id!),
          }, currentSource);
        }
        assertNoteVisible(this.store.db, operation.args.note);
        return this.edits.updateAiNote(actor, request_id, operation.args, {
          ...editHooks, validateSources, beforeWrite:guard, origin, validateNew: async () => { await this.validateEvidence(evidence); await guard?.(); },
        }, currentSource);
      });
    } catch (cause) {
      const known = cause instanceof CoreError ? this.fileError(cause) : cause instanceof HubError ? cause : undefined;
      this.store.audit(identity, operation.op, known?.code === "FORBIDDEN" ? "deny" : "allow", undefined, known?.code ?? "INTERNAL");
      if (known) throw known;
      throw new HubError("INTERNAL", { key: "editing.uncertain", args: [] }, { reason: "save_uncertain" });
    }
  }

  private fileError(cause: CoreError): HubError | undefined {
    if (["REVISION_CONFLICT", "REQUEST_CONFLICT", "NOTE_RECOVERY_CONFLICT", "FILE_EXISTS"].includes(cause.code))
      return new HubError("CONFLICT", { key: "editing.revision_conflict", args: [] }, { reason: cause.code.toLowerCase() });
    if (["NOTE_NOT_EDITABLE", "UNSAFE_NOTE_PATH", "NOTE_NOT_FOUND", "INVALID_FRONTMATTER", "INVALID_METADATA", "INVALID_NOTE_DIRECTORY", "NOTE_NOT_CREATED"].includes(cause.code))
      return new HubError("INVALID", { key: "editing.not_editable", args: [] }, { reason: "note_not_editable" });
  }
}
