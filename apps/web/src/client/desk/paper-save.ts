import { type KnowledgeDocument, KnowledgeUpdateRequest } from "@lumio/schema";
import type { Session } from "../api.ts";
import { drafts } from "../drafts.ts";
import { NoteSave } from "../note-save.ts";

interface Backup {
  revision: string;
  title: string;
  body: string;
  pending?: KnowledgeUpdateRequest;
}

// One writer per note survives fast desk switches and in-flight saves.
// Recovery copies remain scoped to the signed-in Hub and credential.
const writers = new WeakMap<Session, Map<string, PaperSave>>();

export class PaperSave {
  readonly writer: NoteSave;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private constructor(session: Session, doc: KnowledgeDocument, release: () => void) {
    const copy = drafts().claim("paper:" + doc.document.note.id);
    const saved = copy.read<Backup>();
    const writer = this.writer = new NoteSave(doc, session.client, () => {
      if (!session.signal.aborted) {
        if (writer.dirty) {
          copy.write({ title: writer.title, body: writer.body, revision: writer.base.revision, pending: writer.pending });
        } else copy.remove();
        for (const listener of this.listeners) listener();
      }
      if (!this.listeners.size && !writer.saving && !writer.dirty) release();
    });
    if (saved && typeof saved.title === "string" && typeof saved.body === "string" &&
        typeof saved.revision === "string") {
      if (saved.revision !== doc.revision) {
        // Never silently rebase an unsent draft onto a newer document.
        writer.base = { ...doc, revision: saved.revision };
      }
      writer.title = saved.title;
      writer.body = saved.body;
      const pending = KnowledgeUpdateRequest.safeParse(saved.pending);
      if (pending.success && pending.data.expected_revision === saved.revision) writer.pending = pending.data;
      if (!writer.dirty) {
        writer.base = doc;
        copy.remove();
      }
    }
  }

  static open(session: Session, doc: KnowledgeDocument) {
    const id = doc.document.note.id!;
    let cache = writers.get(session);
    if (!cache) writers.set(session, cache = new Map());
    const current = cache.get(id);
    if (current) return current;
    const paper = new PaperSave(session, doc, () => cache.delete(id));
    cache.set(id, paper);
    return paper;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    listener();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) void this.flush();
    };
  }

  change(title: string, body: string, composing = false) {
    clearTimeout(this.timer);
    this.writer.change(title, body);
    if (!composing) this.timer = setTimeout(() => void this.flush(), 900);
  }

  flush() {
    clearTimeout(this.timer);
    return this.writer.save();
  }
}
