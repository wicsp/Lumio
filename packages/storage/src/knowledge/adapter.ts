import { readFile } from "node:fs/promises";
import { CoreError } from "@lumio/foundation";
import { parseFrontmatter, type KnowledgeGraphOptions, type KnowledgeRepository, type KnowledgeQueryOptions, type NewNote } from "@lumio/knowledge";
import { searchNotes, showNote, noteLinks, checkLinks, knowledgeGraph } from "./index/query.ts";
import type { IndexOptions } from "./index/store.ts";
import { saveNewNote } from "./create.ts";
import { readKnowledgeDocument } from "./editing.ts";
import { scanVault } from "./vault.ts";

export class FileKnowledgeRepository implements KnowledgeRepository {
  constructor(private readonly root: string, private readonly index: IndexOptions = {}) {}
  graph(options: KnowledgeGraphOptions) { return knowledgeGraph(this.root, { ...this.index, ...options }); }
  search(query: string, options: KnowledgeQueryOptions) { return searchNotes(this.root, query, { ...this.index, ...options }); }
  async show(reference: string, options: KnowledgeQueryOptions) {
    const detail = await showNote(this.root, reference, { ...this.index, ...options });
    if (!detail.note.id) return detail;
    try {
      // Body and revision must describe the same bytes for local CLI and Hub callers.
      const { document, revision } = await readKnowledgeDocument(this.root, detail.note.id, this.index);
      return { ...document, revision };
    } catch (cause) {
      if (cause instanceof CoreError && cause.code === "NOTE_NOT_EDITABLE") return detail;
      throw cause;
    }
  }
  links(reference: string, options: KnowledgeQueryOptions) { return noteLinks(this.root, reference, { ...this.index, ...options }); }
  check(options: KnowledgeQueryOptions) { return checkLinks(this.root, { ...this.index, ...options }); }
  saveNew(note: NewNote) { return saveNewNote(this.root, note); }
  async papers() {
    const papers: { path: string; frontmatter: Record<string, unknown> }[] = [];
    for (const file of await scanVault(this.root, ["paper"])) {
      try { papers.push({ path: file.relativePath, frontmatter: parseFrontmatter(await readFile(file.path)).data }); }
      catch (cause) { throw new CoreError("DUPLICATE_CHECK_FAILED", { key: "adapter.could_not_check_existing_paper_repair_the_file_first", args: [file.relativePath] }, { cause }); }
    }
    return papers;
  }
}
