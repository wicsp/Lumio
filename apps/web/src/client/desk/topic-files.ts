import { containsSensitiveText } from "@lumio/foundation";
import { Id, type DeskTopic, type DiscussionPage, type WorkTask } from "@lumio/schema";
import type { Client } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { t } from "../i18n.ts";
import type { PaperRef } from "./state.ts";

// Include only direct desk origins. Sharing a paper or a home is not evidence
// that a different desk's conversations should be exported.
export async function topicFiles(client: Pick<Client,"discussion"|"messageNotes"|"knowledgeDocument">,
  conversation: string, topic: DeskTopic, papers: PaperRef[], tasks: readonly WorkTask[]) {
  const notes = new Set([topic.home, ...papers.filter(p => p.kind === "note").map(p => p.id)]);
  const taskIds = new Set([...topic.watching, ...papers.filter(p => p.kind === "task").map(p => p.id)]);
  const editions = new Map<string, string>();
  const items: DiscussionPage["items"] = [];
  const replies = new Map<string, NonNullable<DiscussionPage["utterances"]>>();
  let before: string | undefined;
  do {
    const page = await client.discussion({ conversation, desk: topic.id, before });
    const direct = page.items.filter(i => (i.linked_desk ?? i.desk) === topic.id);
    items.unshift(...direct);
    for (const entry of page.utterances ?? []) {
      if (!direct.some(i => i.request_id === entry.request_id)) continue;
      replies.set(entry.request_id, [...(replies.get(entry.request_id) ?? []), entry]);
      const pair = entry.typst;
      if (pair && pair !== "pending") {
        notes.add(pair.note);
        editions.set(pair.pdf, "pdf");
        editions.set(pair.zip, "zip");
      }
    }
    for (const item of direct) {
      for (const {task} of item.work ?? []) taskIds.add(task);
      for (const {note} of await client.messageNotes(item.question.id)) notes.add(note);
    }
    before = page.before;
  } while (before);
  const documents = [];
  const skipped: string[] = [];
  for (const id of notes) {
    try {
      const {document, revision} = await client.knowledgeDocument(id);
      documents.push({id, revision, title: document.note.title, body: document.body, derived_from: document.frontmatter.derived_from});
    } catch { skipped.push(id); }
  }
  return { home:topic.home, items, replies, documents, skipped, editions, tasks: tasks.filter(task => taskIds.has(task.id)) };
}
export type TopicFiles = Awaited<ReturnType<typeof topicFiles>>;

// POSIX tar. Only validated IDs and fixed suffixes form filenames. Blobs avoid
// copying every PDF and ZIP into one large JS buffer.
export function pack(files: Map<string, Blob>) {
  const parts: BlobPart[] = [];
  for (const [name, data] of files) {
    if (!/^[a-zA-Z0-9_-]{1,85}\.[a-z]+$/.test(name) || data.size >= 8 ** 11) throw Error(name);
    const header = new Uint8Array(512);
    const field = (offset: number, value: string) => header.set(new TextEncoder().encode(value), offset);
    field(0, name);
    field(100, "0000600\0" + "0000000\0" + "0000000");
    field(124, data.size.toString(8).padStart(11,"0"));
    field(136, "00000000000");
    field(148, "        0");
    field(257, "ustar\0" + "00");
    field(148, header.reduce((a,b) => a+b,0).toString(8).padStart(6,"0") + "\0 ");
    parts.push(header, data, new Uint8Array((512 - data.size % 512) % 512));
  }
  return new Blob([...parts, new Uint8Array(1024)], { type:"application/x-tar" });
}

export async function exportTopic(client: Pick<Client,"artifactContent">, topic: DeskTopic, snapshot: TopicFiles) {
  const files = new Map<string, Blob>();
  const safe = (s: string) => containsSensitiveText(s) ? t("[Sensitive text omitted]") : s;
  const timeline = snapshot.items.map(i => [
    "## " + i.question.created, safe(i.question.content),
    ...(i.answer ? [safe(i.answer.content)] : []),
    ...(snapshot.replies.get(i.request_id) ?? []).map(r => safe(r.content)),
    ...(i.work ?? []).map(w => safe(w.title + " · " + w.status + "\n" + (w.summary ?? ""))),
  ].join("\n\n")).join("\n\n");
  files.set("discussion.md", new Blob(["# " + safe(topic.title) + "\n\n" + timeline]));
  const notes = snapshot.documents.map(({id,title,body,derived_from,revision}) => {
    files.set(id+".md", new Blob(["# " + safe(title) + "\n\n" + safe(body)]));
    return {id,revision,derived_from:Id.array().safeParse(derived_from).data};
  });
  const tasks = snapshot.tasks.map(({id,title,revision}) => ({id,title:safe(title),revision}));
  for (const [id,ext] of snapshot.editions) {
    const response = await client.artifactContent(id,{includePrivate:true,library:true});
    if (!response.ok) throw Error(t("Could not download file."));
    files.set(id+"."+ext, await response.blob());
  }
  const manifest = {desk:topic.id,home:topic.home,notes,tasks,skipped:snapshot.skipped,
    turns:snapshot.items.map(i=>({turn:i.turn,message:i.question.id,work:i.work?.map(w=>w.job),
      editions:snapshot.replies.get(i.request_id)?.map(e=>e.typst).filter(Boolean)}))};
  files.set("manifest.json",new Blob([JSON.stringify(manifest,null,2)]));
  return pack(files);
}

export async function trashSelected(client: Pick<Client,"deleteNote"|"workCommand">, snapshot: TopicFiles, selected:Set<string>) {
  for (const task of snapshot.tasks) {
    if (!selected.has(task.id) || task.turn.reason === "working") continue;
    await client.workCommand({request_id:newRequestId(), operation:{op:"work.task.delete",
      args:{task:task.id,expected_revision:task.revision}}});
  }
  for (const note of snapshot.documents) {
    if (note.id !== snapshot.home && selected.has(note.id)) await client.deleteNote(note.id,{request_id:newRequestId(),expected_revision:note.revision});
  }
}
