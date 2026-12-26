import { CoreError } from "@lumio/foundation";
import { WorkCommandResult, RetentionInventory, DeskState, DeskBrief, TopicCommand } from "@lumio/schema";
import { test, expect, spyOn } from "bun:test";
import { writeOriginal, backupBusiness, restoreBusiness, VersionStore } from "@lumio/storage";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../src/authorize.ts";
import { startHub } from "../src/server.ts";
import { readConfig } from "../src/config.ts";
import {
  InputProgress,
  SharedReading,
  InputItem,
  DeskFile,
  MemoryCatalog,
  RevisionResult,
  VersionPage,
  KnowledgeDocument,
  AssistantChatResult,
  type AssistantModelRequest,
} from "@lumio/schema";

const id = "idea_00000000000000000000000004";
type Calls = { name: string; args: Record<string, unknown> }[];
async function fixture(plan: (() => Promise<Calls>)[] = [], malformedSummary = false, answer = "synthetic answer") {
  const root = await mkdtemp(join(tmpdir(), "lumio-version-")),
    vault = join(root, "vault");
  await cp(new URL("../../../fixtures/query-vault", import.meta.url), vault, { recursive: true });
  const path = join(vault, "research/ideas/Main.md"),
    raw = await readFile(path, "utf8");
  const ids = [id, id.slice(0, -1) + "7", id.slice(0, -2) + "78"];
  for (const note of ids.slice(1)) await writeFile(join(vault, "research/ideas", note + ".md"), raw.replace(id, note));
  const config = { ...readConfig({ HOME: root, LUMIO_VAULT: vault, LUMIO_STATE_DIR: join(root, "state") }), port: 0 };
  const timings: string[] = [];
  const requests: AssistantModelRequest[] = [];
  let now = Date.parse("2026-12-15T12:00:00Z");
  let revoked = false;
  let beforeDraft: (() => Promise<void>) | undefined;
  let draft: unknown = { mode: "conditional", topics: ["quartz"], title: "Quartz work", body: "old conclusion" };
  const start = () =>
    startHub(config, {
      authorize: (actor, args) =>
        revoked && actor?.role === "agent" && args.operation === "show"
          ? { result: "deny", reason: "synthetic revocation" }
          : authorize(actor, args),
      now: () => new Date(now),
      assistantHome: join(root, "assistant"),
      log(line) { if (line.includes("context_prepared")) timings.push(line); },
      assistantModel: {
        async complete(request) {
          requests.push(request);
          if (malformedSummary && !request.tools.length && !plan.length) {
            const { AssistantError } = await import("@lumio/assistant");
            throw new AssistantError("INVALID",{key:"ai.invalid",args:[]});
          }
          if (plan.length && request.tools.length)
            return { content: "", tool_calls: (await plan.shift()!()).map((v, i) => ({ ...v, id: "id" + i })) };
          const system = request.messages[0]!.content;
          if (system.startsWith("Organize")) await beforeDraft?.();
          return {
            content: system.startsWith("Organize")
              ? JSON.stringify(draft)
              : system.startsWith("Draft only")
                ? "preview text"
                : answer,
            tool_calls: [],
          };
        },
      },
    });
  let hub = await start();
  const actor = hub.store.createActor("owner", "human"),
    token = hub.store.createToken("owner", "owner");
  hub.store.createActor("other", "human");
  const other = hub.store.createToken("other", "other");
  const call = (path: string, body?: unknown, credential = token, method = body ? "POST" : "GET") =>
    fetch(new URL("/v2/" + path, hub.server.url), {
      method,
      headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const doc = async (note: string) =>
    KnowledgeDocument.parse(await (await call("knowledge/notes/" + note + "/document")).json());
  const edit = async (note: string, body: string) =>
    call(
      "knowledge/notes/" + note + "/document",
      {
        request_id: randomUUID(),
        title: (await doc(note)).document.note.title,
        expected_revision: (await doc(note)).revision,
        body,
      },
      token,
      "PUT",
    );
  const page = async (note: string, credential = token) =>
    VersionPage.parse(await (await call("knowledge/versions?note=" + note, undefined, credential)).json());
  const command = async (input: unknown) =>
    RevisionResult.parse(await (await call("knowledge/revision-commands", input)).json());
  const main = hub.modules.assistantMain.ensure(actor.id, new Date(now)).conversation;
  return {
    path,
    root,
    vault,
    actor,
    main,
    other,
    ids,
    requests,
    timings,
    doc,
    edit,
    command,
    page,
    call,
    get hub() {
      return hub;
    },
    async chat(message: string) {
      now += 1000;
      expect((await call("assistant/chat", { conversation: main, message, request_id: randomUUID() })).status).toBe(
        200,
      );
    },
    async catalog() {
      return MemoryCatalog.parse(await (await call("assistant/note-memory")).json());
    },
    async drain() {
      now += 130000;
      await hub.modules.noteMemory!.drain();
    },
    revoke() {
      revoked = true;
    },
    beforeDraft(fn: () => Promise<void>) {
      beforeDraft = fn;
    },
    advance() {
      now += 86400000;
    },
    draft(value: unknown) {
      draft = value;
    },
    async restart() {
      await hub.stop();
      hub = await start();
    },
    async close() {
      await hub.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}
test("owner history, observed external edit, exact restore and conflict-safe undo", async () => {
  const f = await fixture();
  try {
    const initial = await readFile(f.path);
    expect((await f.edit(id, "saved")).status).toBe(200);
    const row = (await f.page(id)).versions[0]!;
    expect(row.writer).toBe("human");
    expect((await f.page(id, f.other)).versions).toHaveLength(0);
    await writeFile(f.path, (await readFile(f.path, "utf8")) + " external");
    expect((await f.page(id)).versions[0]?.writer).toBe("external");
    const request = {
      op: "restore",
      request_id: randomUUID(),
      seq: row.seq,
      side: "before",
      revision: (await f.doc(id)).revision,
    };
    expect((await f.command(request)).items[0]?.state).toBe("applied");
    expect(await readFile(f.path)).toEqual(initial);
    await f.edit(id, "later human edit");
    expect((await f.command({ op: "undo", group: request.request_id, request_id: randomUUID() })).items[0]?.state).toBe(
      "conflict",
    );
    expect((await f.doc(id)).document.body).toBe("later human edit");
  } finally {
    await f.close();
  }
});
test("three-file group resumes after the second atomic replacement and undo is idempotent", async () => {
  const f = await fixture();
  try {
    const changes = await Promise.all(
      f.ids.map(async (note) => ({ note, revision: (await f.doc(note)).revision, title: "Edited", body: "group" })),
    );
    const request = { op: "apply", request_id: randomUUID(), changes };
    const journal = f.hub.modules.revisions!.journal,
      publish = journal.publish.bind(journal);
    let n = 0;
    journal.publish = async (row, finalize, guard) =>
      publish(
        row,
        async (path, bytes) => {
          if (++n === 2) throw new Error("simulated power loss");
          await finalize(path, bytes);
        },
        guard,
      );
    expect((await f.call("knowledge/revision-commands", request)).ok).toBe(false);
    expect(journal.pending()).toHaveLength(2);
    await f.restart();
    expect(f.hub.modules.revisions!.journal.pending()).toHaveLength(0);
    expect((await f.command(request)).items.map((i) => i.state)).toEqual(["applied", "applied", "applied"]);
    const undo = { op: "undo", group: request.request_id, request_id: randomUUID() };
    expect(await f.command(undo)).toEqual(await f.command(undo));
    for (const change of changes) expect((await f.doc(change.note)).revision).toBe(change.revision);
  } finally {
    await f.close();
  }
});
test("idle organizer survives restart, honors corrections, original evidence, preview and owner exclusions", async () => {
  const f = await fixture();
  try {
    await f.chat("quartz project decision");
    await f.restart();
    await f.drain();
    const catalog = await f.catalog();
    expect(catalog.rules).toHaveLength(1);
    const note = catalog.rules[0]!.note;
    const version = (await f.page(note)).versions[0]!;
    expect(version.writer).toBe("ai");
    const links = "knowledge/versions?message=" + version.evidence[0]!.id;
    expect(await (await f.call(links)).json()).toMatchObject([{ note }]);
    expect(await (await f.call(links, undefined, f.other)).json()).toEqual([]);
    expect(version.evidence[0]?.text).toBe("quartz project decision");
    expect((await f.command({ op: "preview", seq: version.seq })).items[0]?.after?.body).toBe("preview text");
    expect((await f.doc(note)).document.body).toBe("old conclusion");
    f.advance();
    await f.chat("continue quartz");
    expect(f.requests.at(-1)?.messages[0]?.content).not.toContain("old conclusion");
    expect(
      (
        await f.call("assistant/note-memory", {
          mode: "always",
          priority: 90,
          locked: true,
          resources: [],
          topics: [],
          note,
          revision: (await f.doc(note)).revision,
        })
      ).ok,
    ).toBe(true);
    await f.edit(note, "corrected conclusion");
    await f.chat("quartz now");
    expect(f.requests.at(-1)?.messages[0]?.content).not.toContain("old conclusion");
    expect(f.requests.at(-1)?.messages[0]?.content).toContain("corrected conclusion");
    const setting = {
      mode: "off",
      locked: true,
      priority: 90,
      resources: [],
      topics: [],
      note,
      revision: (await f.doc(note)).revision,
    };
    expect((await f.call("assistant/note-memory", setting)).ok).toBe(true);
    await f.chat("next quartz");
    expect(f.requests.at(-1)?.messages[0]?.content).not.toContain("corrected conclusion");
    expect((await f.page(note, f.other)).versions).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("shared history differentiates human, agent, human and survives a business backup restore", async () => {
  const f = await fixture();
  try {
    await f.chat("durable quartz decision");
    await f.drain();
    const note = (await f.catalog()).rules[0]!.note;
    await f.edit(note, "mine");
    const original = f.hub.modules.assistantStore
      .messages(f.hub.modules.assistantMain.mainConversation(f.actor.id)!)
      .find((m) => m.role === "user")!;
    await f.hub.modules.aiNotes!.execute(
      {
        request_id: randomUUID(),
        operation: {
          op: "knowledge.ainote.update",
          args: { note, expected_revision: (await f.doc(note)).revision, body: "AI revision" },
        },
      },
      { actor: f.hub.store.assistantActor(), label: "assistant-tools" },
      { owner: f.actor.id, conversation: original.conversation, message: original.id },
    );
    await f.edit(note, "corrected by me");
    const history = await f.page(note);
    expect(history.versions.map((v) => v.writer)).toEqual(["human", "ai", "human", "ai"]);
    const destination = join(f.root, "snapshot"),
      restore = join(f.root, "restored");
    await backupBusiness(join(f.root, "state"), destination);
    await restoreBusiness(destination, restore);
    const db = new Database(join(restore, "hub.sqlite"));
    try {
      const restored = new VersionStore(db, f.vault, { stateDir: restore });
      expect(restored.list(note).map((v) => v.seq)).toEqual(history.versions.map((v) => v.seq));
      expect(db.query("SELECT note FROM note_memory_rules").get()).toEqual({ note });
    } finally {
      db.close();
    }
    expect(
      (
        await f.call(
          "knowledge/notes/" + note,
          { request_id: randomUUID(), expected_revision: (await f.doc(note)).revision },
          undefined,
          "DELETE",
        )
      ).ok,
    ).toBe(true);
    expect((await f.call("knowledge/versions?note=" + note)).ok).toBe(false);
    expect((await f.call("trash/" + note, { request_id: randomUUID() }, undefined, "DELETE")).ok).toBe(true);
    expect(f.hub.modules.revisions!.journal.list(note)).toEqual([]);
    expect(f.hub.store.db.query("SELECT note FROM note_memory_rules WHERE note=?").get(note)).toBeNull();
  } finally {
    await f.close();
  }
});

test("foreground keeps the saved memory while queued and drafting, then sees the committed revision", async () => {
  const f = await fixture();
  try {
    const policy = { mode: "always", topics: ["quartz"], title: "Quartz" };
    f.draft({ ...policy, body: "saved conclusion" });
    await f.chat("quartz decision");
    await f.drain();
    const note = (await f.catalog()).rules[0]!.note;
    const first = await f.doc(note);
    const agent = { actor: f.hub.store.assistantActor(), label: "assistant-tools" };
    const loaded = () => f.hub.modules.noteMemory!.load(f.actor.id, agent, []);
    const sent = () => JSON.parse(f.requests.at(-1)!.messages[0]!.content.split("\n").at(-1)!).working_notes;
    f.draft({ ...policy, note, body: "new conclusion" });
    await f.chat("revise quartz");
    await f.chat("one more constraint");
    expect(sent()).toMatchObject([{ note, revision: first.revision, body: "saved conclusion" }]);
    let during: Awaited<ReturnType<typeof loaded>> | undefined;
    f.beforeDraft(async () => { during = await loaded(); });
    await f.drain();
    expect(during).toMatchObject([{ note, revision: first.revision, body: "saved conclusion" }]);
    const second = await f.doc(note);
    expect(second.revision).not.toBe(first.revision);
    await f.chat("next question");
    expect(sent()).toMatchObject([{ note, revision: second.revision, body: "new conclusion" }]);
  } finally {
    await f.close();
  }
});

test("organizer off still allows reading and correcting existing memory", async () => {
  const f = await fixture(), before=process.env.LUMIO_NOTE_ORGANIZE;
  try {
    const owner=f.actor.id, agent={actor:f.hub.store.assistantActor(),label:"assistant-tools"};
    f.draft({mode:"always",topics:["quartz"],title:"Quartz",body:"before correction"});
    await f.chat("quartz");
    await f.drain();
    process.env.LUMIO_NOTE_ORGANIZE="0";
    const memory=f.hub.modules.noteMemory!;
    const pinned=(await memory.load(owner,agent,[]))[0]!;
    expect(pinned.body).toContain("before correction");
    expect((await f.edit(pinned.note,"human correction")).status).toBe(200);
    expect((await memory.load(owner,agent,[]))[0]?.body).toContain("human correction");
    const count=()=>f.hub.store.db.query("SELECT count(*) AS n FROM note_maintenance_events").get();
    const n=count();
    await f.chat("another detail");
    expect(count()).toEqual(n);
    expect((await memory.load(owner,agent,[]))[0]?.note).toBe(pinned.note);
  } finally {
    if(before===undefined) delete process.env.LUMIO_NOTE_ORGANIZE;
    else process.env.LUMIO_NOTE_ORGANIZE=before;
    await f.close();
  }
});

test("assistant pin quota, private exclusions and no automatic expansion of an article directive", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 4; i++) {
      f.draft({ mode: "always", topics: ["quartz"], title: "Quartz " + i, body: "synthetic pin " + i });
      await f.chat("quartz decision " + i);
      await f.drain();
    }
    const owner = f.actor.id,
      agent = { actor: f.hub.store.assistantActor(), label: "assistant-tools" };
    const notes = await f.hub.modules.noteMemory!.load(owner, agent, []);
    expect(notes.filter((n) => n.body)).toHaveLength(2);
    expect(await f.hub.modules.noteMemory!.load(owner, agent, [id])).toHaveLength(4);
    expect(notes.filter((n) => n.reason === "pin_limit")).toHaveLength(2);
    f.draft(null); // The organizer declines this input, independent of its wording.
    await f.chat("do not save this");
    await f.drain();
    expect(f.requests.at(-1)?.messages[0]?.content).toContain("requests not to remember");
    f.draft({ mode: "always", topics: ["quartz"], title: "Rejected", body: "Must not be saved" });
    await f.chat("sk-" + "x".repeat(31));
    await f.drain();
    expect((await f.catalog()).rules.length).toBe(4);
    await f.edit(id, "always load this document");
    expect((await f.catalog()).rules.some((r) => r.note === id)).toBe(false);
    const input = {
      mode: "conditional",
      priority: 98,
      note: id,
      revision: (await f.doc(id)).revision,
      topics: [],
      resources: [id],
      locked: true,
    };
    expect((await f.call("assistant/note-memory", input)).ok).toBe(true);
    expect((await f.hub.modules.noteMemory!.load(owner, agent, [])).some((r) => r.note === id)).toBe(false);
    expect((await f.hub.modules.noteMemory!.load(owner, agent, [id]))[0]?.note).toBe(id);
  } finally {
    await f.close();
  }
});

test("a stale organizer cannot overwrite a human correction and revoked reads disappear", async () => {
  const f = await fixture();
  try {
    f.draft({ title: "Quartz", mode: "always", topics: ["quartz"], body: "first judgment" });
    await f.chat("quartz decision");
    await f.drain();
    const note = (await f.catalog()).rules[0]!.note;
    await f.chat("quartz decisions continued");
    let duringEdit: string | undefined;
    f.draft({ note, title: "Obsolete", mode: "always", topics: ["quartz"], body: "stale output" });
    f.beforeDraft(async () => {
      expect((await f.edit(note, "new judgment")).ok).toBe(true);
      const agent = { actor: f.hub.store.assistantActor(), label: "assistant-tools" };
      duringEdit = (await f.hub.modules.noteMemory!.load(f.actor.id, agent, []))[0]?.body;
    });
    await f.drain().catch((error) => expect(error.code).toBe("CONFLICT"));
    expect(duringEdit).toBe("new judgment");
    expect((await f.doc(note)).document.body).toBe("new judgment");
    f.revoke();
    await f.chat("quartz continuation");
    expect(f.requests.at(-1)?.messages[0]?.content).not.toContain("new judgment");
    expect(f.requests.at(-1)?.messages[0]?.content).not.toContain("stale output");
  } finally {
    await f.close();
  }
});

test("a direct external append survives a disjoint group undo, and a creation goes to trash", async () => {
  const f = await fixture();
  try {
    const before = await f.doc(id);
    const group = randomUUID();
    await f.command({
      op: "apply",
      request_id: group,
      changes: [{ note: id, title: "updated", body: "changed\n", revision: before.revision }],
    });
    await writeFile(f.path, (await readFile(f.path, "utf8")) + "external line");
    expect((await f.page(id)).versions[0]?.writer).toBe("external");
    expect((await f.command({ op: "undo", group, request_id: randomUUID() })).items[0]?.state).toBe("applied");
    expect((await f.doc(id)).document.body).toBe(before.document.body + "external line");
    await f.chat("quartz decision");
    await f.drain();
    const note = (await f.catalog()).rules[0]!.note;
    const creation = (await f.page(note)).versions[0]!;
    const undo = { op: "undo", group: creation.group, request_id: randomUUID() };
    expect((await f.command(undo)).items[0]?.state).toBe("trashed");
    expect((await f.command(undo)).items[0]?.state).toBe("trashed");
    expect((await f.catalog()).rules.length).toBe(0);
  } finally {
    await f.close();
  }
});

test("shared writing requires a fresh read, links three real passages, attributes hypotheses and replays once", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const read = () => Promise.resolve([{ name: "writing__read", args: { note: id } }]);
    const save = () =>
      Promise.resolve([
        {
          name: "writing__save",
          args: {
            op: "create",
            kind: "decision",
            title: "Working theory",
            sources: [id],
            text: "Both can work together.",
          },
        },
      ]);
    plan.push(read, save);
    const input = {
      request_id: randomUUID(),
      conversation: f.main,
      message: "先记下是个猜想，明天下午三点提醒我验证。",
    };
    for (let n = 0; n < 2; n++) expect((await f.call("assistant/chat", input)).status).toBe(200);
    const progress = async () => InputProgress.parse(await (await f.call("desk/inputs")).json());
    const first = (await progress())[0]!;
    const item = first?.items.find((i) => i.kind === "note");

    expect(item?.state).toBe("ready");
    const created = item!.note!;
    const body = (await f.doc(created)).document.body;
    expect(body).toMatch(/Decision|决定/); // The structured kind wins even when the message mentions a hypothesis.
    expect(body).not.toContain("提醒");
    const version = (await f.page(created)).versions[0]!;
    expect(version.writer).toBe("ai");
    expect(version.evidence.find((v) => v.text)?.text).toBe(input.message);
    for (const [i, note] of f.ids.slice(1).entries())
      expect((await f.edit(note, "argument " + i + " [[Main]]")).status).toBe(200);
    const passages = async () => SharedReading.parse(await (await f.call("desk/reading?note=" + id)).json()).passages;
    expect(
      (await passages()).filter((p) => p.excerpt.includes("argument") || p.excerpt.includes("Both can work")),
    ).toHaveLength(3);
    const base = (await f.doc(id)).revision;
    const edit = () =>
      Promise.resolve([
        {
          name: "writing__save",
          args: { op: "edit", changes: [{ note: id, revision: base, text: "AI draft", kind: "interpretation" }] },
        },
      ]);
    plan.push(read, async () => {
      await f.edit(id, "later human edit");
      return edit();
    });
    await f.chat("修改笔记");
    expect((await f.doc(id)).document.body).toContain("later human edit");
    expect((await passages()).find((p) => p.note === created)?.stale).toBe(true);
    plan.push(read, async () => [
      {
        name: "writing__save",
        args: {
          op: "edit",
          changes: [
            {
              note: id,
              revision: (await f.doc(id)).revision,
              replace: "later human edit",
              text: "corrected",
              kind: "interpretation",
            },
          ],
        },
      },
    ]);
    await f.chat("替换原有内容");
    expect((await f.doc(id)).document.body).toContain("corrected");
    expect((await f.page(id)).versions[0]?.writer).toBe("ai");
  } finally {
    await f.close();
  }
});
test("two assistant edits share a recoverable group, unread targets and invented quotes are refused", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const ids = f.ids.slice(0, 2);
    const edit = async () => [
      {
        name: "writing__save",
        args: {
          op: "edit",
          changes: await Promise.all(
            ids.map(async (note) => ({
              note,
              revision: (await f.doc(note)).revision,
              kind: "interpretation",
              text: "grouped interpretation",
            })),
          ),
        },
      },
    ];
    plan.push(edit);
    await f.chat("请修改两篇笔记");
    expect((await f.doc(id)).document.body).not.toContain("grouped interpretation");
    plan.push(async () => ids.map((note) => ({ name: "writing__read", args: { note } })), edit);
    await f.chat("请更新两篇笔记");
    const group = (await f.page(id)).versions[0]!.group;
    for (const note of ids) {
      expect((await f.doc(note)).document.body).toContain("grouped interpretation");
      expect((await f.page(note)).versions[0]!.group).toBe(group);
    }
    await f.edit(id, "a later correction");
    await f.command({ op: "undo", group, request_id: randomUUID() });
    expect((await f.doc(id)).document.body).toContain("a later correction");
    plan.push(async () => [
      { name: "writing__save", args: { op: "create", title: "invented", kind: "quote", text: "no such quote" } },
    ]);
    await f.chat("记下我的原话");
    const progress = InputProgress.parse(await (await f.call("desk/inputs")).json());
    expect(progress[0]!.items[0]!.state).toBe("failed");
  } finally {
    await f.close();
  }
});

test("material slots keep owner-only originals, isolate failures and deduplicate retries", async () => {
  const f = await fixture();
  try {
    const request_id = randomUUID();
    const file = { name: "paper.pdf", data: Buffer.from("%PDF-1.7\n").toString("base64"), index: 0, request_id };
    const path = "desk/material";
    const get = path + "?request=" + request_id + "&index=0";
    const upload = async () => InputItem.parse(await (await f.call(path, file)).json());
    expect((await upload()).state).toBe("stored");
    expect((await upload()).state).toBe("stored");
    expect(DeskFile.parse(await (await f.call(get)).json())).toEqual(file);
    expect((await f.call(get, undefined, f.other)).status).toBe(403);
    expect((await f.call(path, { ...file, name: "changed.pdf" })).status).toBe(409);
    expect((await f.call(path, { ...file, index: 1, name: "invalid.exe" })).status).toBe(400);
    const txt = {
      ...file,
      index: 1,
      name: "notes.txt",
      data: Buffer.from("A short synthetic article about quartz.").toString("base64"),
    };
    const one = InputItem.parse(await (await f.call(path, txt)).json());
    expect(one.capture).toBeDefined();
    expect(InputItem.parse(await (await f.call(path, txt)).json()).capture).toBe(one.capture);
    const inputs = InputProgress.parse(await (await f.call("desk/inputs")).json());
    expect(inputs[0]!.items).toHaveLength(2);
    // Simulate the conversation cascade. Only a submitted material survives.
    f.hub.store.db.query("DELETE FROM desk_files WHERE owner=? AND request=?").run(f.actor.id, request_id);
    expect((await f.call(get)).status).toBe(403);
    const saved = get.replace("index=0", "index=1");
    expect(DeskFile.parse(await (await f.call(saved)).json())).toEqual(txt);
    expect((await f.call(saved, undefined, f.other)).status).toBe(403);
    expect(await (await f.call("desk/inputs", undefined, f.other)).json()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("temporary desks share notes without owning them and cannot be resurrected by stale clients", async () => {
  const f = await fixture();
  try {
    const send = (action: unknown, expected_revision: number, request_id = randomUUID()) =>
      f.call("desk?topics=command", TopicCommand.parse({ action, expected_revision, request_id }), undefined, "PUT");
    const request = randomUUID();
    const open = { op: "open", title: "Doctoral research", scope: "milestones" };
    const first = DeskState.parse(await (await send(open, 0, request)).json());
    const topic = first.topics![0]!;
    expect(first.active_desk).toBe(topic.id);
    expect((await f.doc(topic.home)).document.body.trim()).toBe("");
    expect(f.hub.modules.work.projects()).toHaveLength(0);
    expect((await f.call("desk")).headers.get("X-Lumio-Topics")).toBe("1");
    expect(DeskState.parse(await (await f.call("desk")).json()).topics).toBeUndefined();
    expect((await f.call("desk/brief?desk=" + topic.id, undefined, f.other)).status).toBe(403);
    const second = DeskState.parse(
      await (await send({ op: "open", home: topic.home, title: "Experiment" }, first.revision)).json(),
    );
    const experiment = second.topics![1]!;
    const brief = DeskBrief.parse(await (await f.call("desk/brief?desk=" + experiment.id)).json());
    expect(brief.signals).toEqual([]);
    expect((await send({ op: "close", id: topic.id }, first.revision)).status).toBe(409);
    const state = DeskState.parse(await (await send({ op: "close", id: topic.id }, second.revision)).json());
    expect(state.topics).toEqual([experiment]);
    expect(
      (await f.call("desk?topics=1", { desks: first.desks, expected_revision: state.revision }, undefined, "PUT"))
        .status,
    ).toBe(409);
    await f.restart();
    const replay = DeskState.parse(await (await send(open, 0, request)).json());
    expect(replay.topics).toEqual([experiment]);
    expect(replay.desks[topic.id]).toBeUndefined();
    expect((await f.doc(topic.home)).document.note.title).toBe(open.title);
  } finally {
    await f.close();
  }
});
test("the main assistant opens a topic via the desk method and writes an ordinary sourced note", async () => {
  const f = await fixture([
    async () => [{ name: "skill__load", args: { skill: "desk" } }],
    async () => [{ name: "tools__invoke", args: { name: "topic__manage", args: { op: "open", title: "Quartz" } } }],
  ]);
  try {
    await f.chat("Open a new desk for quartz");
    const state = DeskState.parse(await (await f.call("desk?topics=1")).json());
    expect(state.topics?.[0]?.title).toBe("Quartz");
    expect((await f.page(state.topics![0]!.home)).versions[0]?.writer).toBe("ai");
  } finally {
    await f.close();
  }
});

test("human corrections survive a later edit and stale evidence previews fail closed", async () => {
  const f = await fixture();
  try {
    await f.edit(id, "context\nA causes B\nnext");
    await f.edit(id, "context\nA does not cause B\nnext");
    const read = async () =>
      VersionPage.parse(await (await f.call("knowledge/versions?view=evidence&note=" + id)).json());
    const change = (await read()).versions[0]!;
    expect(change.contribution).toMatchObject({
      before: "A causes B",
      after: "A does not cause B",
      prefix: "context",
      suffix: "next",
    });
    expect((await f.page(id)).versions[0]?.contribution).toBeUndefined();
    const basis = await f.hub.modules.revisions!.writingEvidence(id, f.hub.store.recoveryIdentity(f.actor.id));
    expect(JSON.stringify(basis)).toContain("A does not cause B");
    const preview = await f.command({ op: "preview", seq: change.seq, evidence: true });
    expect(preview.items[0]?.evidence_hash).toBeTruthy();
    expect(f.requests.at(-1)?.messages.at(-1)?.content).toContain("A does not cause B");
    await f.edit(id, "context\nnext");
    expect((await read()).versions[0]?.contribution?.after).toBe("");
    expect(
      (
        await f.call("knowledge/revision-commands", {
          op: "apply",
          request_id: randomUUID(),
          basis: change.seq,
          evidence_hash: preview.items[0]!.evidence_hash,
          changes: [{ note: id, revision: (await f.doc(id)).revision, title: "edited", body: "stale" }],
        })
      ).status,
    ).toBe(409);
    const cost = RetentionInventory.parse(await (await f.call("knowledge/versions?view=inventory")).json());
    expect(cost.human).toBeGreaterThanOrEqual(3);
    expect(cost.duplicate_bytes).toBeGreaterThan(0);
    expect(
      RetentionInventory.parse(await (await f.call("knowledge/versions?view=inventory", undefined, f.other)).json())
        .versions,
    ).toBe(0);
  } finally {
    await f.close();
  }
});

test("a task can appear at multiple scales without a project, attention is temporary and does not mutate it", async () => {
  const f = await fixture();
  try {
    const send = async (action: unknown, expected_revision: number) =>
      DeskState.parse(
        await (
          await f.call("desk?topics=command", { request_id: randomUUID(), action, expected_revision }, undefined, "PUT")
        ).json(),
      );
    const task = async (args: object) => {
      const result = WorkCommandResult.parse(
        await (
          await f.call("work/commands", { request_id: randomUUID(), operation: { op: "work.task.create", args } })
        ).json(),
      );
      if (result.kind !== "task") throw Error("task");
      return result.task;
    };
    const dep = await task({ title: "Prepare samples" });
    const experiment = await task({
      title: "Control evidence position",
      dependencies: [dep.id],
      references: [{ module: "knowledge", id }],
    });
    // Simulate a pre-0144 row. New tasks with the same reference are only using material.
    f.hub.store.db.query("DELETE FROM work_task_topics WHERE task=?").run(experiment.id);
    const other = await task({ title: "Unrelated", references: [{ module: "knowledge", id }] });
    const open = { op: "open", title: "Thesis", home: id };
    let state = await send(open, 0);
    const a = state.active_desk!;
    state = await send({ ...open, title: "Experiment" }, state.revision);
    const b = state.active_desk!;
    const signals = async (desk: string) =>
      DeskBrief.parse(await (await f.call("desk/brief?desk=" + desk)).json()).signals;
    const cards = f.hub.modules.topicCards;
    const snapshot = await cards.inputs(f.actor.id, a);
    await task({ title: "Different topic" });
    expect((await cards.inputs(f.actor.id, a)).fingerprint).toBe(snapshot.fingerprint);
    await cards.read(f.actor.id, a, true);
    expect(f.requests).toHaveLength(0);
    expect((await signals(a))?.map((s) => s.reason)).toEqual(["reference", "dependency"]);
    state = await send({ op: "attention", id: b, task: experiment.id, mode: "exclude" }, state.revision);
    state = await send({ op: "attention", id: b, task: other.id, mode: "watch" }, state.revision);
    expect((await signals(b))?.map((s) => s.task)).toEqual([other.id]);
    expect((await signals(a))?.map((s) => s.task)).toEqual([experiment.id, dep.id]);
    await send({ op: "close", id: b }, state.revision);
    expect(f.hub.modules.work.task(experiment.id).revision).toBe(experiment.revision);
    expect(f.hub.modules.work.task(experiment.id).project).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("a different desk sharing the same home does not inherit automatic recent messages", async () => {
  const f = await fixture();
  try {
    const talk = async (title: string, text: string) => {
      const desk = f.hub.modules.deskStore.get(f.actor.id);
      const next = DeskState.parse(
        await (
          await f.call(
            "desk?topics=command",
            {
              request_id: randomUUID(),
              expected_revision: desk.revision,
              action: { op: "open", home: id, title, scope: title },
            },
            undefined,
            "PUT",
          )
        ).json(),
      );
      const response = await f.call("assistant/chat", {
        conversation: f.main,
        request_id: randomUUID(),
        message: text,
        focus: {
          section: "knowledge",
          primary: { module: "knowledge", id },
          scene: {
            desk: next.active_desk,
            revision: next.revision,
            displayed: [],
            timezone: "Asia/Singapore",
            captured_at: new Date().toISOString(),
          },
        },
      });
      expect(response.status).toBe(200);
      return JSON.stringify(f.requests.at(-1)?.messages);
    };
    const first = await talk("experiment", "synthetic-first-6892");
    expect(first).toContain("synthetic-first-6892");
    const later = await talk("thesis", "synthetic-second-9461");
    expect(later).toContain("synthetic-second-9461");
    expect(later).not.toContain("synthetic-first-6892");
    expect(later).not.toContain("desk_brief");
    expect(f.timings).toHaveLength(2);
    expect(f.timings.join("")).not.toContain("synthetic-first");
    for (const line of f.timings) {
      const timing = JSON.parse(line);
      expect(timing.index.refreshes).toBe(1);
      expect(timing.index.reads).toBeGreaterThan(1);
      expect(timing.stages_ms).toMatchObject({ history: expect.any(Number), focus: expect.any(Number),
        desk: expect.any(Number), working_notes: expect.any(Number), snapshot: expect.any(Number) });
    }
  } finally {
    await f.close();
  }
});

test("two original reads permit citations, never edits, stale originals or cross-turn reuse", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const sources = ["pap_00000000000000000000000001", "pap_00000000000000000000000002"];
    const inputs = sources.map((of, i) => ({
      of, title: "Synthetic paper " + i, captured: "2026-01-01T00:00:00Z", extractor: "pasted@1", body: "Test " + i,
    }));
    const originals = await Promise.all(inputs.map(input => writeOriginal(f.vault, input)));
    const read = async () => sources.map(ref => ({ name: "knowledge__original__show", args: { ref } }));
    const home = async () => [{ name: "writing__read", args: { note: id } }];
    const save = async (note: string, refs: string[], text: string) => [{
      name: "writing__save", args: { op: "edit", changes: [
        { note, revision: (await f.doc(note)).revision, kind: "interpretation", text, sources: refs },
      ] },
    }];
    plan.push(read, home, () => save(id, sources, "Comparison"), () => save(sources[0]!, [], "Unauthorized edit"));
    await f.chat("Compare these two papers.");
    const body = (await f.doc(id)).document.body;
    expect(body).toContain("Comparison");
    expect(body).toContain("Alpha_2024_Paper.md");
    expect(body).toContain("Zeta_2025_Study.md");
    expect((await f.doc(sources[0]!)).document.body).not.toContain("Unauthorized edit");
    plan.push(home, () => save(id, sources, "Unverified"));
    await f.chat("Another comparison");
    expect((await f.doc(id)).document.body).toBe(body);
    plan.push(read, home, async () => {
      await writeOriginal(f.vault, { ...inputs[0]!, body: "Replacement" }, originals[0]!.path);
      return save(id, sources, "Stale");
    });
    await f.chat("A third comparison");
    expect((await f.doc(id)).document.body).toBe(body);
  } finally { await f.close(); }
});

test("a recoverable edit completes one append, interrupted writes reconcile receipts without replaying the turn", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const journal = f.hub.modules.revisions!.journal;
    const publish = journal.publish.bind(journal);
    let attempts = 0;
    journal.publish = async (row, finalize, guard) => {
      if (++attempts === 1) throw new CoreError("INDEX_FAILED", { key: "test", args: [] });
      if (attempts === 3) throw new Error("unknown outcome");
      return publish(row, finalize, guard);
    };
    const append = (text: string) => plan.push(
      async () => [{ name: "writing__read", args: { note: id } }],
      async () => [{ name: "writing__save", args: { op: "edit", changes: [
        { note: id, revision: (await f.doc(id)).revision, kind: "interpretation", text },
      ] } }],
    );
    append("Draft A");
    await f.chat("Save A");
    expect(attempts).toBe(2);
    expect((await f.doc(id)).document.body.split("Draft A")).toHaveLength(2);
    append("Draft B");
    await f.chat("Save B");
    const progress = async () => InputProgress.parse(await (await f.call("desk/inputs")).json())[0]!.items;
    expect(await progress()).toContainEqual({ kind: "note", state: "unknown" });
    expect(attempts).toBe(3);
    await f.restart();
    expect(await progress()).toContainEqual({ kind: "note", state: "ready", note: id });
    expect(await progress()).toContainEqual({ kind: "discussion", state: "unknown" });
    expect((await f.doc(id)).document.body.split("Draft B")).toHaveLength(2);
  } finally { await f.close(); }
});

async function speakOnPage(f: Awaited<ReturnType<typeof fixture>>, message: string, selected: string[] = []) {
  const r = await f.call("assistant/chat", {
    conversation: f.main,
    request_id: randomUUID(),
    message,
    focus: {
      section: "knowledge",
      primary: { module: "knowledge", id },
      selected: selected.map((id) => ({ id, module: "knowledge" })),
    },
  });
  expect(r.ok).toBe(true);
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function openTopic(f: Fixture, title: string, home?: string) {
  const expected_revision = f.hub.modules.deskStore.get(f.actor.id).revision;
  const response = await f.call("desk?topics=command", {
    request_id: randomUUID(), expected_revision, action: { op: "open", title, home },
  }, undefined, "PUT");
  const state = DeskState.parse(await response.json());
  return state.topics!.find(t => t.id === state.active_desk)!;
}

async function discuss(f: Fixture, topic: Awaited<ReturnType<typeof openTopic>>, message: string, reply?: string) {
  const response = await f.call("assistant/chat", {
    conversation: f.main, request_id: randomUUID(), message,
    reply_to: reply ? { request_id: reply, role: "assistant" } : undefined,
    focus: { section: "knowledge", primary: { module: "knowledge", id: topic.home },
      scene: { desk: topic.id, revision: f.hub.modules.deskStore.get(f.actor.id).revision,
        displayed: [], timezone: "UTC", captured_at: new Date().toISOString() } },
  });
  return AssistantChatResult.parse(await response.json()).turn;
}

function organizePacket(f: Fixture) {
  const request = f.requests.findLast(r => r.messages[0]?.content.startsWith("Organize"))!;
  return JSON.parse(request.messages[1]!.content);
}

test("a deployment follow-up cannot append a summary or link to the displayed unrelated topic", async () => {
  const f = await fixture([], false, "测试通过后合并并部署到 Mio。");
  try {
    const desk = await openTopic(f, "自媒体运营");
    const before = await f.doc(desk.home);
    const history = await f.page(desk.home);
    await f.chat("这两项修改测试后怎么发布？");
    const prior = f.hub.modules.assistantStore.latestTurn(f.main)!;
    f.draft(null);
    await f.drain();
    await discuss(f, desk, "那还需要我确认部署到 Mio 吗？", prior.request_id);
    f.draft({ create: { title: "Mio 发布约定", body: "先测试再部署。" },
      edits: [{ index: 0, text: "部署约定 {{new}}" }] });
    await f.drain();
    expect(await f.doc(desk.home)).toEqual(before);
    expect(await f.page(desk.home)).toEqual(history);
    expect(organizePacket(f).ordinary[0].home).toBe(false);
    await discuss(f, desk, "继续按刚才说的发布。");
    f.draft({ edits: [{ index: 0, subject: "自媒体运营", text: "错误归属" }] });
    await f.drain();
    expect(await f.doc(desk.home)).toEqual(before);
  } finally { await f.close(); }
});

test("a task's explicit owner wins over the sending desk, reference, restart and subsequent switch", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const dev = await openTopic(f, "Lumio 开发");
    const desk = await openTopic(f, "自媒体运营");
    const before = await f.doc(desk.home);
    plan.push(async () => [{ name: "work__task__create", args: {
      title: "在知识库编辑提示词", topic_ids: [dev.id], references: [{ module: "knowledge", id: desk.home }],
    } }]);
    const turn = await discuss(f, desk, "好的，让 Codex 改掉吧");
    const receipt = WorkCommandResult.parse(f.hub.modules.assistantStore.calls(turn.id).at(-1)?.result);
    if (receipt.kind !== "task") throw Error("task");
    expect(receipt.task.topic_ids).toEqual([dev.id]);
    const next = await openTopic(f, "旅行");
    const untouched = await f.doc(next.home);
    await f.restart();
    f.beforeDraft(async () => {
      await openTopic(f, "Another unrelated desk");
      const edits = organizePacket(f).ordinary.map(({ index }: { index: number }) => ({ index, text: "提示词 {{new}}" }));
      f.draft({ create: { title: "提示词编辑", body: "下一轮生效" }, edits });
    });
    await f.drain();
    expect(await f.doc(desk.home)).toEqual(before);
    expect(await f.doc(next.home)).toEqual(untouched);
    expect((await f.doc(dev.home)).document.body).toContain("[提示词编辑]");
    expect(organizePacket(f).ordinary.map((n: {home:boolean}) => n.home)).toEqual([true, false]);
  } finally { await f.close(); }
});

test("Pi delegation uses the created task's topic even before dispatch approval", async () => {
  const f = await fixture();
  try {
    const dev = await openTopic(f, "Lumio 开发");
    const desk = await openTopic(f, "自媒体运营");
    const before = await f.doc(desk.home);
    const owner = f.actor.id;
    const runtime = f.hub.store.createActor("device", "runtime").id;
    f.hub.store.createToken("device", "device");
    f.hub.store.registerRuntime(runtime, { protocol_version: 2, name: "server",
      engines: [{ name: "codex", version: "synthetic", sandbox: "os" }],
      features: ["stage_permissions"], tags: [], max_concurrent: 1 }, new Date("2026-12-15T12:00:00Z"));
    const { ai, native } = f.hub.modules;
    const connection = ai.connection(owner, {
      name: "Fixture", kind: "openai-compatible", host: "hub", base_url: "https://fixture.example/v1",
    });
    const profile = ai.profile(owner, { name: "Fast", connection: connection.id, engine: "lumio", model: "fast" });
    await native.setForeground(owner, { profile: profile.id, request_id: randomUUID(), expected_revision: 0, tool_protocol: "pi" });
    const selected = ai.model(owner, profile.id);
    spyOn(ai, "model").mockReturnValue(selected);
    spyOn(selected.model, "complete").mockResolvedValue({ content: "", tool_calls: [
      { id: randomUUID(), name: "exec", args: { command: "delegate", args: {
        title: "编辑提示词", to: "codex@server", topic_ids: [dev.id],
      } } },
    ] });
    const turn = await discuss(f, desk, "好的，让 Codex 改掉吧");
    const call = f.hub.modules.assistantStore.calls(turn.id).at(-1);
    expect(call).toMatchObject({ name: "work__delegate", status: "succeeded", result: { kind: "proposal" } });
    f.draft({ edits: [{ index: 0, text: "动态加载提示词。" }] });
    await f.drain();
    expect((await f.doc(dev.home)).document.body.trim()).toBe("动态加载提示词。");
    expect(await f.doc(desk.home)).toEqual(before);
  } finally { await f.close(); }
});

test("same-topic discussion can ground an automatic home link in the user's own subject", async () => {
  const f = await fixture();
  try {
    const desk = await openTopic(f, "自媒体运营");
    await discuss(f, desk, "自媒体运营每周五复盘选题。");
    f.draft({ create: { title: "选题复盘", body: "每周五复盘。" },
      edits: [{ index: 0, subject: "自媒体运营", text: "每周五 {{new}}" }] });
    await f.drain();
    expect((await f.doc(desk.home)).document.body).toContain("[选题复盘]");
  } finally { await f.close(); }
});

test("two tasks from one input abstain together, late results retain only their own topic and evidence", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const a = await openTopic(f, "Search");
    const b = await openTopic(f, "Reading");
    const desk = await openTopic(f, "Publishing");
    const before = await f.doc(desk.home);
    plan.push(async () => [a, b].map(t => ({
      name: "work__task__create", args: { title: t.title, topic_ids: [t.id] },
    })));
    const turn = await discuss(f, desk, "Investigate these two changes separately.");
    const tasks = f.hub.modules.assistantStore.calls(turn.id).flatMap(call => {
      const result = WorkCommandResult.safeParse(call.result).data;
      return result?.kind === "task" ? [result.task] : [];
    });
    expect(tasks.map(t => t.topic_ids)).toEqual([[a.id], [b.id]]);
    const source = f.hub.modules.assistantStore.userMessage(f.main, turn.id)!.id;
    f.draft({ edits: [{ index: 0, text: "Combined." }] });
    await f.drain();
    expect(f.requests.filter(r => r.messages[0]!.content.startsWith("Organize"))).toHaveLength(0);
    const { Jobs } = await import("../src/jobs.ts");
    const runtime = f.hub.store.createActor("worker", "runtime").id;
    const jobs = new Jobs(f.hub.store);
    const now = new Date("2026-12-15T12:00:00Z");
    const switched = await openTopic(f, "Travel");
    const other = await f.doc(switched.home);
    for (const task of tasks) {
      const job = jobs.create({ runtime, run: { kind: "command", argv: ["/bin/true"] },
        workdir: "~", timeout_seconds: 30, source: { task: task.id, round: 1 } }, now);
      f.hub.store.executionStore.save({ ...job, status: "done", result: {
        job: job.spec.id, lease: job.spec.lease, status: "done", finished: now.toISOString(),
      } });
      f.hub.modules.noteMemory!.enqueueFinding(f.actor.id, source, job.spec.id, task.title + " result.");
    }
    await f.restart();
    f.beforeDraft(async () => {
      const { findings } = organizePacket(f);
      expect(findings).toHaveLength(1);
      f.draft({ edits: [{ index: 0, text: findings[0].summary }] });
    });
    await f.drain();
    await f.drain();
    for (const [i, topic] of [a, b].entries()) {
      expect((await f.doc(topic.home)).document.body.trim()).toBe(topic.title + " result.");
      const evidence = (await f.page(topic.home)).versions[0]!.evidence.map(e => e.id);
      expect(evidence).toContain(tasks[i]!.id);
      expect(evidence).not.toContain(tasks[1 - i]!.id);
    }
    expect(await f.doc(desk.home)).toEqual(before);
    expect(await f.doc(switched.home)).toEqual(other);
  } finally { await f.close(); }
});

test("inherited focus alone gives no home edit, but an explicit foreground body edit still works", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const desk = await openTopic(f, "Publishing");
    const before = await f.doc(desk.home);
    plan.push(async () => [{ name: "work__task__create", args: { title: "Investigate deployment" } }]);
    await discuss(f, desk, "Please do it.");
    f.draft({ edits: [{ index: 0, text: "Wrong decision." }] });
    await f.drain();
    expect(await f.doc(desk.home)).toEqual(before);
    plan.push(async () => [{ name: "writing__read", args: { note: desk.home } }],
      async () => [{ name: "writing__save", args: { op: "edit", changes: [
        { note: desk.home, revision: before.revision, kind: "body", text: "Chosen wording." },
      ] } }]);
    await discuss(f, desk, "Replace the current page with Chosen wording.");
    await f.drain();
    expect((await f.doc(desk.home)).document.body.trim()).toBe("Chosen wording.");
  } finally { await f.close(); }
});

test("ownership changes during inference invalidate a pending home edit before any phase writes", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const a = await openTopic(f, "Research");
    const b = await openTopic(f, "Engineering");
    plan.push(async () => [{ name: "work__task__create", args: { title: "Testing", topic_ids: [a.id] } }]);
    const turn = await discuss(f, b, "Implement that.");
    const receipt = WorkCommandResult.parse(f.hub.modules.assistantStore.calls(turn.id).at(-1)?.result);
    if (receipt.kind !== "task") throw Error("task");
    const before = await Promise.all([f.doc(a.home), f.doc(b.home)]);
    f.draft({ edits: [{ index: 0, text: "Stale." }] });
    f.beforeDraft(async () => {
      expect((await f.call("work/commands", { request_id: randomUUID(), operation: {
        op: "work.task.update", args: { task: receipt.task.id, expected_revision: receipt.task.revision,
          patch: { topic_ids: [b.id] } },
      } })).status).toBe(200);
    });
    await f.drain();
    await f.restart();
    await f.drain();
    expect(await Promise.all([f.doc(a.home), f.doc(b.home)])).toEqual(before);
  } finally { await f.close(); }
});

for (const moved of [false, true]) {
  test("pending maintenance after restart " + (moved ? "rejects a reassigned task" : "resumes the same assignment"), async () => {
    const plan: (() => Promise<Calls>)[] = [];
    const f = await fixture(plan);
    try {
      const a = await openTopic(f, "Research");
      const b = await openTopic(f, "Engineering");
      plan.push(async () => [{ name: "work__task__create", args: { title: "Measure latency", topic_ids: [a.id] } }]);
      const turn = await discuss(f, b, "Implement it.");
      const receipt = WorkCommandResult.parse(f.hub.modules.assistantStore.calls(turn.id).at(-1)?.result);
      if (receipt.kind !== "task") throw Error("task");
      const before = await f.doc(a.home);
      const other = await f.doc(b.home);
      const journal = f.hub.modules.revisions!.journal;
      journal.publish = async () => { throw Error("synthetic interruption"); };
      f.draft({ edits: [{ index: 0, text: "Latency budget." }] });
      await expect(f.drain()).rejects.toThrow("synthetic interruption");
      expect(journal.pending()).toHaveLength(1);
      if (moved) {
        expect((await f.call("work/commands", { request_id: randomUUID(), operation: {
          op: "work.task.update", args: { task: receipt.task.id, expected_revision: receipt.task.revision,
            patch: { topic_ids: [b.id] } },
        } })).status).toBe(200);
      }
      await f.restart();
      await f.drain();
      expect(f.hub.modules.revisions!.journal.pending()).toHaveLength(0);
      expect(await f.doc(b.home)).toEqual(other);
      if (moved) expect(await f.doc(a.home)).toEqual(before);
      else expect((await f.doc(a.home)).document.body.trim()).toBe("Latency budget.");
    } finally { await f.close(); }
  });
}

test("maintenance splits a handwritten home, records all statements, preserves unrelated content and undoes together", async () => {
  const f = await fixture();
  try {
    await f.edit(id, "Keep the intro and {{0}}.\n\nInconsistent alignment.\n");
    const before = await f.doc(id);
    await speakOnPage(f, "Keep input centered.");
    await speakOnPage(f, "Also keep it visible when switching topics.");
    f.draft({
      create: { title: "Layout requirements", body: "Keep centered. Preserve visibility. {{0}}" },
      edits: [{ index: 0, replace: "Inconsistent alignment.", text: "See {{new}}." }],
    });
    await f.restart();
    await f.drain();
    const home = await f.doc(id);
    expect(home.document.body).toContain("Keep the intro and {{0}}.");
    expect(home.document.body).toContain("See [Layout requirements]");
    const row = (await f.page(id)).versions[0]!;
    expect(row.writer).toBe("ai");
    expect(row.evidence.map((e) => e.text)).toEqual([
      "Keep input centered.",
      "Also keep it visible when switching topics.",
    ]);
    const linked = (await (await f.call("knowledge/versions?message=" + row.evidence[0]!.id)).json()) as {
      note: string;
    }[];
    const other = linked.find((r) => r.note !== id)!.note;
    expect((await f.doc(other)).document.body).toContain("[Main graph]");
    expect((await f.page(other)).versions[0]!.group).toBe(row.group);
    const undo = { op: "undo", group: row.group, request_id: randomUUID() };
    const receipt = await f.command(undo);
    expect(receipt.items.map((i) => i.state)).toEqual(["applied", "trashed"]);
    expect(await f.command(undo)).toEqual(receipt);
    expect((await f.doc(id)).revision).toBe(before.revision);
    await f.drain();
    expect((await f.doc(id)).revision).toBe(before.revision);
  } finally {
    await f.close();
  }
});

test("20 continuous statements survive a restart and are consumed once, independent of memory pinning", async () => {
  const f = await fixture();
  try {
    // Persist all 20 inputs before consumption. On slower hosts the real 1s
    // timer can otherwise begin drafting at 12 and replan on the next input.
    const timer = spyOn(f.hub.modules.noteMemory!, "drain").mockImplementation(() => undefined);
    try {
      for (let i = 1; i <= 20; i++) await f.chat("observation " + i);
    } finally {
      timer.mockRestore();
    }
    f.draft(null);
    await f.restart();
    await f.drain();
    await f.drain();
    await f.drain();
    const batches = f.requests
      .filter((r) => r.messages[0]!.content.startsWith("Organize"))
      .map((r) => JSON.parse(r.messages[1]!.content).exchanges);
    expect(batches.map((b) => b.length)).toEqual([12, 8]);
    expect(batches.flat().map((e: { user: string }) => e.user)).toEqual(
      Array.from({ length: 20 }, (_, i) => "observation " + (i + 1)),
    );
    expect((await f.catalog()).rules).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("maintenance merges overlapping ideas by reference, rejects changes after concurrent human correction", async () => {
  const f = await fixture();
  try {
    const sibling = f.ids[1]!;
    await f.edit(id, "One constraint.");
    await f.edit(sibling, "Same constraint, plus a second.");
    await speakOnPage(f, "Both constraints are valid.", [sibling]);
    f.draft({
      edits: [
        { index: 0, replace: "One constraint.", text: "Both constraints." },
        { index: 1, replace: "Same constraint, plus a second.", text: "Consolidated into {{0}}." },
      ],
    });
    await f.drain();
    expect((await f.doc(id)).document.body).toContain("Both constraints.");
    expect((await f.doc(sibling)).document.body).toContain("Consolidated into [Main graph]");
    await speakOnPage(f, "Revise this.");
    f.draft({ edits: [{ index: 0, text: "Stale judgment." }] });
    f.beforeDraft(async () => {
      await f.edit(id, "My correction.");
    });
    await f.drain().catch((e) => expect(e.code).toBe("CONFLICT"));
    expect((await f.doc(id)).document.body).toBe("My correction.");
  } finally {
    await f.close();
  }
});

test("authorized terminal findings trigger ordinary maintenance once, never exposing tool logs or secrets", async () => {
  const f = await fixture();
  try {
    const { Jobs } = await import("../src/jobs.ts");
    const jobs = new Jobs(f.hub.store);
    const now = new Date("2026-12-15T12:00:00Z");
    const runtime = f.hub.store.createActor("device", "runtime").id;
    await f.edit(id, "An open requirement.");
    await speakOnPage(f, "The keyboard must remain visible.");
    f.draft(null);
    await f.drain();
    const source = f.hub.modules.assistantStore.messages(f.main).find((m) => m.role === "user")!.id;
    await speakOnPage(f, "Use the new measurement protocol.");
    await f.drain();
    const memory = f.hub.modules.noteMemory!;
    const task = jobs.create(
      { runtime, run: { kind: "command", argv: ["/bin/true"] }, workdir: "~", timeout_seconds: 30 },
      now,
    );
    const read = jobs.create(
      { runtime, run: { kind: "reading", step: "worker" }, workdir: "~", timeout_seconds: 30 },
      now,
    );
    const blocked = jobs.create(
      { runtime, run: { kind: "reading", step: "worker" }, workdir: "~", timeout_seconds: 30 },
      now,
    );
    for (const j of [task, read, blocked])
      f.hub.store.executionStore.save({
        ...j,
        status: "done",
        result: {
          job: j.spec.id,
          lease: j.spec.lease,
          status: "done",
          finished: now.toISOString(),
          report: "unfiltered-tool-report",
        },
      });
    for (let i = 0; i < 2; i++) {
      memory.enqueueFinding(f.actor.id, source, task.spec.id, "Change merged, not deployed.");
      memory.enqueueFinding(f.actor.id, source, read.spec.id, "Tested in one browser only.");
      memory.enqueueFinding(f.actor.id, source, blocked.spec.id, "sk-" + "x".repeat(32));
    }
    f.draft({ edits: [{ index: 0, replace: "An open requirement.", text: "Merged. Tested in one browser." }] });
    await f.restart();
    await f.drain();
    const sent = f.requests.at(-1)!.messages[1]!.content;
    expect(JSON.parse(sent).laterCorrections).toEqual(["Use the new measurement protocol."]);
    expect(JSON.parse(sent).findings.map((v: { job: string }) => v.job)).toEqual([task.spec.id, read.spec.id]);
    expect(sent).not.toContain("unfiltered-tool-report");
    expect(sent).not.toContain("x".repeat(32));
    expect((await f.page(id)).versions[0]!.evidence.map((e) => e.id)).toEqual([source, task.spec.id, read.spec.id]);
    expect((await f.doc(id)).document.body).toContain("Merged. Tested in one browser.");
  } finally {
    await f.close();
  }
});

test("three corrections during inference survive restart and supersede the pending split", async () => {
  const f = await fixture();
  try {
    await f.edit(id, "Unchanged.");
    await speakOnPage(f, "Propose two separate requirements.");
    f.draft({ create: { title: "Wrong", body: "not allowed" }, edits: [{ index: 0, text: "{{new}}" }] });
    f.beforeDraft(async () => {
      await speakOnPage(f, "Keep just one requirement.");
      await speakOnPage(f, "Actually, revise only the heading.");
      await speakOnPage(f, "No, leave my notes untouched.");
    });
    await f.drain();
    expect((await f.doc(id)).document.body).toBe("Unchanged.");
    f.beforeDraft(async () => {});
    await f.restart();
    f.draft(null);
    await f.drain();
    expect(JSON.parse(f.requests.at(-1)!.messages[1]!.content).exchanges).toHaveLength(4);
    expect((await f.doc(id)).document.body).toBe("Unchanged.");
  } finally {
    await f.close();
  }
});

test("maintenance honors a locked human page and a revoked agent", async () => {
  const f = await fixture();
  try {
    await f.edit(id, "Protected content.");
    const revise = (await f.doc(id)).revision;
    const response = await f.call("assistant/note-memory", {
      note: id,
      revision: revise,
      mode: "off",
      locked: true,
      priority: 10,
      resources: [],
      topics: [],
    });
    expect(response.ok).toBe(true);
    await speakOnPage(f, "Review the requirement.");
    f.draft(null);
    await f.drain();
    const request = f.requests.at(-1)!;
    expect(request.messages[0]!.content).toStartWith("Organize");
    expect(request.messages[1]!.content).not.toContain("Protected content.");
    expect((await f.doc(id)).revision).toBe(revise);
    await speakOnPage(f, "Revise the layout.");
    f.revoke();
    const before = f.requests.length;
    await f.drain();
    expect(f.requests).toHaveLength(before);
  } finally {
    await f.close();
  }
});

test("an empty model selection can only append to a blank ordinary page", async () => {
  const f = await fixture();
  try {
    await f.edit(id, "");
    await speakOnPage(f, "The cabinet receipt survives a power loss.");
    f.draft({ edits: [{ index: 0, replace: "", text: "Durable receipts." }] });
    await f.drain();
    expect((await f.doc(id)).document.body).toContain("Durable receipts.");
    await speakOnPage(f, "Another detail.");
    await expect(f.drain()).rejects.toBeInstanceOf(Error);
    expect((await f.doc(id)).document.body.split("Durable receipts.")).toHaveLength(2);
  } finally { await f.close(); }
});

test("recover abandoned unplanned events once and avoid replay after recovery", async () => {
  const f = await fixture();
  try {
    await speakOnPage(f, "Keep an interrupted requirement.");
    const db = f.hub.store.db;
    db.query("UPDATE note_maintenance_events SET batch=event").run();
    f.draft({ edits: [{ index: 0, text: "Recovered requirement." }] });
    await f.drain();
    expect(db.query("SELECT state FROM note_maintenance_events WHERE event NOT LIKE 'review:%'").get()).toEqual({ state: "applied" });
    f.draft(null);
    await f.drain();
    expect((await f.doc(id)).document.body.split("Recovered requirement.")).toHaveLength(2);
  } finally { await f.close(); }
});

test("each correction owns its evidence without scheduling a second idle model pass", async () => {
  const f = await fixture();
  try {
    await speakOnPage(f, "Use an offline label.");
    f.draft({ edits: [{ index: 0, text: "Saved offline." }] });
    await f.drain();
    const before = f.requests.length;
    await f.restart();
    await f.drain();
    expect(f.requests).toHaveLength(before);
    await speakOnPage(f, "Call it waiting to sync.");
    f.draft({ edits: [{ index: 0, replace: "Saved offline.", text: "Waiting to sync." }] });
    await f.drain();
    expect((await f.doc(id)).document.body).toContain("Waiting to sync.");
    expect((await f.page(id)).versions[0]!.evidence.map(e => e.text)).toEqual(["Call it waiting to sync."]);
    expect(f.hub.store.db.query("SELECT state FROM note_maintenance_events WHERE event LIKE 'review:%'").get()).toBeNull();
    expect(f.hub.store.db.query("SELECT state FROM note_maintenance_events ORDER BY seq DESC LIMIT 1").get()).toEqual({ state: "applied" });
  } finally { await f.close(); }
});

test("Pi binding survives restart, rejects stale edits, and only labels a contribution once", async () => {
  const f = await fixture();
  try {
    const owner = f.actor.id;
    const ai = f.hub.modules.ai;
    const connection = ai.connection(owner, {
      name: "Fixture", kind: "openai-compatible", host: "hub", base_url: "https://fixture.example/v1",
    });
    const profile = ai.profile(owner, { name:"Fast", connection:connection.id, engine:"lumio", model:"fast" });
    const update = { profile:profile.id, request_id:randomUUID(), expected_revision:0, tool_protocol:"pi" };
    const binding = await f.hub.modules.native.setForeground(owner, update);
    expect(binding.tool_protocol).toBe("pi");
    await f.restart();
    const { native, ai: current } = f.hub.modules;
    expect(native.foreground(owner).tool_protocol).toBe("pi");
    expect(await native.setForeground(owner, update)).toEqual(binding);
    const selected = current.model(owner,profile.id);
    spyOn(current,"model").mockReturnValue(selected);
    const plan: (() => Promise<Calls>)[] = [];
    const seen: string[][] = [];
    spyOn(selected.model,"complete").mockImplementation(async request => {
      if (!request.tools.length || !plan.length) return {content:"done",tool_calls:[]};
      seen.push(request.tools.map(t => t.name));
      return {content:"", tool_calls:(await plan.shift()!()).map(call => ({...call,id:randomUUID()}))};
    });
    const read = async () => [{name:"read",args:{ref:id}}];
    const change = (revision: string, replace?: string) => [{
      name:"edit", args:{changes:[{note:id, revision, kind:"decision", text:replace ? (replace === "1" ? "2" : "a = b + 1") : "initial", replace}]},
    }];
    plan.push(read, async () => {
      const revision = (await f.doc(id)).revision;
      await f.edit(id,"external change");
      return change(revision);
    });
    await f.chat("First attempt");
    expect(seen[0]).toEqual(["read","search","write","edit","exec"]);
    expect((await f.doc(id)).document.body.trim()).toBe("external change");
    for (const replace of [undefined,"initial","1"]) {
      plan.push(read, async () => change((await f.doc(id)).revision, replace));
      await f.chat("Update formula");
    }
    const body = (await f.doc(id)).document.body;
    expect(body).toContain("external change");
    expect(body).toContain("a = b + 2");
    expect(body).not.toContain("a = b + 1");
    expect(body.match(/Decision|决定/g)).toHaveLength(1);
    const path = "scripts/test/identity.js";
    const content = "return input";
    plan.push(async () => [{name:"write",args:{path,content,summary:"Echo",
      samples:[{input:"a = b",expected:"a = b"}]}}]);
    await f.chat("Keep this reusable identity script.");
    const snapshot = join(f.root,"workspace-backup"), restore = join(f.root,"workspace-restore");
    await backupBusiness(join(f.root,"state"),snapshot);
    await restoreBusiness(snapshot,restore);
    using db = new Database(join(restore,"hub.sqlite"));
    const {Workspace} = await import("../src/workspace.ts");
    const restored = new Workspace(db,()=>new Date());
    const context = {owner,source:"fixture",check:async()=>{},compute:async()=>undefined};
    expect(await restored.apply(context,{op:"run",path,revision:1,input:"new = value"}))
      .toMatchObject({output:"new = value",revision:1});
    expect(await restored.apply(context,{op:"read",path})).not.toHaveProperty("owner");
    const off = await native.setForeground(owner, {
      profile:profile.id, request_id:randomUUID(), expected_revision:binding.revision,
    });
    expect(off.tool_protocol).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("N0 committed foreground decisions do not produce another draft after restart",async()=>{
  const plan: (() => Promise<Calls>)[]=[];
  const f=await fixture(plan);
  try{
    plan.push(async()=>[{name:"writing__save",args:{op:"create",kind:"decision",title:"N0",text:"One version only."}}]);
    await f.chat("Keep this decision.");
    expect(f.hub.store.db.query("SELECT state FROM note_maintenance_events WHERE event=message").get()).toEqual({state:"foreground"});
    await f.restart();
    const count=f.requests.length;
    await f.drain();
    expect(f.requests.length).toBe(count);
  }finally{await f.close();}
});
test("owner can version an asset note through normal document reads",async()=>{
  const f=await fixture();
  try{
    const asset="ast_00000000000000000000000007";
    const doc=await f.doc(asset);
    expect((await f.edit(asset,"Subscription renews in October.")).ok).toBe(true);
    expect((await f.page(asset)).versions[0]?.before?.body).toBe(doc.document.body);
    expect((await f.doc(asset)).document.body).toContain("October");
  }finally{await f.close();}
});

test("writing cites the exact file read this turn without injecting file refs into note IDs", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const request_id = randomUUID();
    const file = { name:"sample.md", index:0, request_id, data:Buffer.from("The venue is West Lake.").toString("base64") };
    const ref = "attachment:" + (await import("@lumio/storage")).revisionHash(file.data);
    const save = {name:"writing__save",args:{op:"create",kind:"interpretation",title:"Meeting notes",text:"West Lake.",sources:[ref],adopt:[ref]}};
    expect((await f.call("desk/material", file)).ok).toBe(true);
    plan.push(async()=>[{name:"capture__read_attachment",args:{index:0}}], async()=>[save]);
    const result = AssistantChatResult.parse(await (await f.call("assistant/chat",{conversation:f.main,message:"Read and cite my file",request_id})).json());
    const calls=f.hub.modules.assistantStore.calls(result.turn.id);
    expect(calls.map(c=>c.status)).toEqual(["succeeded","succeeded"]);
    const note=(calls.at(-1)!.result as {items:{note:string}[]}).items[0]!.note;
    const doc=(await f.doc(note)).document;
    expect(doc.body).toContain(ref);
    expect(doc.frontmatter.derived_from).not.toContain(ref);
    const saved = /lumio:(art_[A-Z0-9]{26})/.exec(doc.body)![1]!;
    const item = f.hub.modules.artifacts.get(saved);
    expect(item.owner.module).toBe("library");
    f.hub.store.db.query("DELETE FROM desk_files WHERE request=?").run(request_id);
    expect(await Bun.file(await f.hub.modules.artifacts.path(saved)).text()).toBe("The venue is West Lake.");
    plan.push(async()=>[save]);
    const next = AssistantChatResult.parse(await (await f.call("assistant/chat",{conversation:f.main,message:"New turn",request_id:randomUUID()})).json());
    expect(f.hub.modules.assistantStore.calls(next.turn.id)[0]?.status).toBe("failed");
  } finally {await f.close();}
});

test("the real search broker binds device file citations for background edits and direct saves", async () => {
  const { deviceFiles } = await import("../src/device-files.ts");
  const { FileHeartbeat } = await import("@lumio/schema");
  const calls: (() => Promise<Calls>)[] = [];
  const f = await fixture(calls);
  const broker = deviceFiles(f.hub.store);
  const device = "act_00000000000000000000000003";
  const scanned = "2026-12-15T12:00:00Z";
  const inventory = {owner:f.actor.id, roots:["Lab"], revision:"d".repeat(64), scanned,
    files:1, bytes:22, hashed:1, types:[], unreadable:0, truncated:false, duplicateFiles:0, duplicateBytes:0};
  const hit = { source:"Lab", name:"slides/talk.typ", key:"a".repeat(64), revision:"c".repeat(64),
    modified:scanned, verification:"content", bytes:22, excerpt:"test" };
  const heartbeat = FileHeartbeat.parse({inventory, replies:[]});
  broker.sync(device, heartbeat);
  const timer = setInterval(() => {
    const query = broker.sync(device, heartbeat);
    if (query) broker.sync(device, FileHeartbeat.parse({inventory, replies:[{id:query.id,state:"ok",hits:[hit]}]}));
  }, 10);
  try {
    const expected = "`Lab / slides/talk.typ` · `file:" + device + ":" + hit.key + ":" + hit.revision + "`";
    calls.push(async()=>[{name:"knowledge__note__search",args:{query:"talk"}}]);
    await speakOnPage(f, "Record the talk.");
    const turn = f.hub.modules.assistantStore.turns(f.main)[0]!.id;
    const recovered = new (await import("../src/file-citations.ts")).TurnFiles();
    recovered.recover(f.hub.store.db, f.actor.id, turn, f.hub.modules.assistantStore.calls(turn));
    expect(recovered.list(f.actor.id,[turn])).toEqual(broker.citations.list(f.actor.id,[turn]));
    f.draft({edits:[{index:0, text:"Experiment {{file:0}}"}]});
    await f.drain();
    expect((await f.doc(id)).document.body).toContain(expected);
    const input = f.requests.find(r=>r.messages[0]?.content.startsWith("Organize"))!.messages.at(-1)!.content;
    expect(JSON.parse(input).fileSources).toEqual([{index:0,source:"Lab",name:hit.name,read:false}]);
    calls.push(async()=>[{name:"files__search",args:{query:"talk"}}],
      async()=>[{name:"writing__save",args:{op:"create",kind:"hypothesis",title:"Slides",text:"See `slides/talk.typ`"}}]);
    const chat = AssistantChatResult.parse(await (await f.call("assistant/chat",{
      conversation:f.main,request_id:randomUUID(),message:"Document the slides."
    })).json());
    const save = f.hub.modules.assistantStore.calls(chat.turn.id).at(-1)!;
    expect(save.status).toBe("succeeded");
    const created = (save.result as {items:{note:string}[]}).items[0]!.note;
    expect(chat.messages.at(-1)?.content).toContain("](lumio:" + created + ")");
    expect((await f.doc(created)).document.body).toContain(expected);
  } finally { clearInterval(timer); await f.close(); }
});

test("device image vision is lazy, version cached and a note can retain it after revocation", async () => {
  const { deviceFiles } = await import("../src/device-files.ts");
  const { createHash } = await import("node:crypto");
  const { FileHeartbeat } = await import("@lumio/schema");
  const plan: (()=>Promise<Calls>)[] = [];
  const f = await fixture(plan);
  const vision = spyOn(f.hub.modules.inbox,"attachmentDescription").mockResolvedValue("Blue curve");
  const broker = deviceFiles(f.hub.store);
  const device = "act_00000000000000000000000003";
  const scanned = new Date().toISOString();
  const content = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf+QAAAAASUVORK5CYII=";
  const bytes = Buffer.from(content,"base64");
  const inventory = {owner:f.actor.id,roots:["Lab"],revision:"d".repeat(64),scanned,
    files:1,bytes:bytes.length,hashed:1,types:[],unreadable:0,truncated:false,duplicateFiles:0,duplicateBytes:0};
  const hit = {source:"Lab",name:"chart.png",key:"b".repeat(64),revision:createHash("sha256").update(bytes).digest("hex"),
    modified:scanned, verification:"content",bytes:bytes.length};
  const ref = ["file",device,hit.key,hit.revision].join(":");
  const heartbeat = FileHeartbeat.parse({inventory,replies:[]});
  broker.sync(device,heartbeat);
  expect(await broker.content(f.actor.id,ref)).toBeUndefined();
  broker.sync(device,heartbeat,true);
  let loads = 0;
  const timer = setInterval(()=>{
    const q = broker.sync(device,heartbeat,true);
    if (!q) return;
    const binary = q.operation.op === "content";
    if (binary) loads++;
    broker.sync(device,FileHeartbeat.parse({inventory,replies:[{id:q.id,state:"ok",hits:[hit],...(binary&&{content})}]}),true);
  },10);
  try {
    const read = {name:"files__read",args:{ref}};
    plan.push(async()=>[{name:"files__search",args:{query:"chart"}}],
      async()=>{expect(vision).not.toHaveBeenCalled();return [read];},async()=>[read],
      async()=>[{name:"writing__save",args:{op:"create",title:"Lab chart",kind:"interpretation",text:"The curve",adopt:[ref]}}]);
    const chat = AssistantChatResult.parse(await (await f.call("assistant/chat",{
      conversation:f.main,request_id:randomUUID(),message:"Read my chart twice and keep the image."
    })).json());
    const calls = f.hub.modules.assistantStore.calls(chat.turn.id);
    expect(calls.map(c=>c.status)).toEqual(Array(4).fill("succeeded"));
    expect(vision).toHaveBeenCalledTimes(1);
    expect(loads).toBe(2);
    clearInterval(timer);
    broker.sync(device,{inventory:null,replies:[]},true);
    expect(await broker.content(f.actor.id,ref)).toBeUndefined();
    const note = (calls.at(-1)!.result as {items:{note:string}[]}).items[0]!.note;
    const body = (await f.doc(note)).document.body;
    expect(body).toContain("![Lab / chart.png](lumio:art_");
    const id = /lumio:(art_[A-Z0-9]{26})/.exec(body)![1]!;
    expect(Buffer.from(await Bun.file(await f.hub.modules.artifacts.path(id)).arrayBuffer())).toEqual(bytes);
  } finally {clearInterval(timer);vision.mockRestore();await f.close();}
});

test("a malformed last model response shows only verified note receipts without repeating the write",async()=>{
  const plans: (()=>Promise<Calls>)[] = [async()=>[{name:"writing__save",args:{
    op:"create",kind:"interpretation",title:"Saved example",text:"Lab sample."
  }}]];
  for (let i=0;i<10;i++) plans.push(async()=>[{name:"writing__read",args:{note:id}}]);
  const f = await fixture(plans,true);
  try {
    const result=AssistantChatResult.parse(await (await f.call("assistant/chat",{
      conversation:f.main,request_id:randomUUID(),message:"Keep the lab sample."
    })).json());
    const saves=f.hub.modules.assistantStore.calls(result.turn.id).filter(call=>call.name==="writing__save");
    expect(saves).toHaveLength(1);
    const note=(saves[0]!.result as {items:{note:string}[]}).items[0]!.note;
    expect(result.turn.status).toBe("done");
    expect(result.messages.at(-1)?.content).toContain("(lumio:"+note+")");
  } finally { await f.close(); }
});

test("echoed attribution lines coalesce on append and replacement, exact quotes stay intact",async()=>{
  const { text, withLanguage } = await import("../src/messages.ts");
  const plan: (()=>Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const labels = (kind:string) => (["en","zh"] as const).map(lang=>withLanguage(lang,()=>"**"+text("writing."+kind)+"**"));
    const save = async (kind:string, body:string, replace?:string)=>{
      plan.push(async()=>[{name:"writing__read",args:{note:id}}],async()=>[{
        name:"writing__save",args:{op:"edit",changes:[{
          note:id,revision:(await f.doc(id)).revision,kind,text:body,replace
        }]}
      }]);
      await f.chat(body);
      return (await f.doc(id)).document.body;
    };
    const seed = await save("interpretation","Baseline");
    const label = labels("interpretation").find(l=>seed.includes(l))!;
    expect(label).toBeDefined();
    const first = await save("interpretation",label+"\n"+label+"\nCalibration record");
    expect(first).toContain(label+"\nCalibration record");
    expect(first).not.toContain(label+"\n"+label);
    const next = await save("interpretation",label+"\nNew version",label+"\nCalibration record");
    expect(next).toContain(label+"\nNew version");
    expect(next).not.toContain(label+"\n"+label);
    const quote = labels("quote").join("\n")+"\nLiteral sample";
    expect(await save("quote",quote)).toContain(quote);
  } finally {await f.close();}
});

test("Typst adoption checks both siblings before retaining the pair", async () => {
  const { deviceFiles } = await import("../src/device-files.ts");
  const { createHash } = await import("node:crypto");
  const { FileHeartbeat, TypstDelivery } = await import("@lumio/schema");
  const { adoptFile } = await import("../src/library.ts");
  const f = await fixture([]);
  const broker = deviceFiles(f.hub.store);
  const device = "act_00000000000000000000000003";
  const scanned = new Date().toISOString();
  const sha = (bytes: Buffer|string) => createHash("sha256").update(bytes).digest("hex");
  const pdf = Buffer.from("%PDF-1.7"), zip = Buffer.from("PK\x03\x04package");
  const receipt = TypstDelivery.parse({format:"lumio-typst-1",edition:"V1",compiler:"typst 0.15.1",
    entry:"main.typ",pdf:sha(pdf),zip:sha(zip),inputs:["main.typ","sources.md"].map(path=>({path,sha256:sha(path)}))});
  const parts = [Buffer.from(JSON.stringify(receipt)),pdf,zip].map((bytes,i)=>{
    const name="V1/V1."+["lumio.json","pdf","zip"][i];
    return {hit:{source:"Lab",name,key:sha(name),revision:sha(bytes),modified:scanned,verification:"content",bytes:bytes.length},bytes};
  });
  const inventory = {owner:f.actor.id,roots:["Lab"],revision:sha("inventory"),scanned,
    files:3,bytes:1024,hashed:3,types:[],unreadable:0,truncated:false,duplicateFiles:0,duplicateBytes:0};
  const heartbeat = FileHeartbeat.parse({inventory,replies:[]});
  broker.sync(device,heartbeat,true);
  let corrupt = true;
  const timer = setInterval(()=>{
    const q = broker.sync(device,heartbeat,true);
    if (!q) return;
    const op = q.operation;
    const part = parts.find(p=>op.op==="search" ? p.hit.name.endsWith(op.query) : p.hit.key===op.key)!;
    const content = (corrupt && part.bytes===zip ? Buffer.from("PK\x03\x04changed") : part.bytes).toString("base64");
    broker.sync(device,FileHeartbeat.parse({inventory,replies:[{id:q.id,state:"ok",hits:[part.hit],...(op.op==="content"&&{content})}]}),true);
  },10);
  try {
    const {key,revision}=parts[0]!.hit;
    const ref=["file",device,key,revision].join(":");
    const adopt=()=>adoptFile(f.hub.store,f.hub.modules,f.actor.id,f.main,ref);
    await expect(adopt()).rejects.toThrow();
    corrupt=false;
    const body=await adopt();
    expect(body).toContain("[V1.pdf](lumio:art_");
    expect(body).toContain("[V1.zip](lumio:art_");
    expect(body).toContain(ref);
  } finally {clearInterval(timer);await f.close();}
});

test("an explicit discussion-only receipt excludes this exchange from automatic notes without muting later ones", async () => {
  const f = await fixture([async () => [{ name: "writing__hold", args: {} }]]);
  try {
    const first = AssistantChatResult.parse(await (await f.call("assistant/chat", {
      conversation: f.main, request_id: randomUUID(), message: "Quartz experiment A",
    })).json());
    expect(f.hub.modules.assistantStore.calls(first.turn.id).some(c => c.name === "writing__hold" && c.status === "succeeded")).toBe(true);
    f.draft({ mode: "always", topics: ["quartz"], title: "Quartz", body: "Synthetic decision" });
    await f.drain();
    expect((await f.catalog()).rules).toHaveLength(0);
    await f.chat("Quartz experiment B");
    await f.drain();
    expect((await f.catalog()).rules).toHaveLength(1);
    expect(f.requests.at(-1)?.messages.at(-1)?.content).not.toContain("Quartz experiment A");
  } finally { await f.close(); }
});

test("the final answer links an applied edit locally even when the model guessed an external address", async () => {
  let revision = "";
  const f = await fixture([
    async () => [{ name: "writing__read", args: { note: id } }],
    async () => [{ name: "writing__save", args: {
      op: "edit", changes: [{ note: id, revision, text: "Synthetic revision", kind: "interpretation" }],
    }}],
  ], false, "Report https://lumio.app/notes/" + id);
  try {
    revision = (await f.doc(id)).revision;
    const chat = AssistantChatResult.parse(await (await f.call("assistant/chat", {
      conversation: f.main, request_id: randomUUID(), message: "Add a synthetic observation.",
    })).json());
    const reply = chat.messages.at(-1)!.content;
    expect(reply).not.toContain("https://lumio.app");
    expect(reply.split("](lumio:" + id + ")")).toHaveLength(2);
  } finally { await f.close(); }
});

test("an unrelated foreground save does not retire pending ideas and is only correction context", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    await f.chat("Hypothesis: compression matters.");
    plan.push(async () => [{ name: "writing__save", args: { op: "create", kind: "decision", title: "Other", text: "Use two GPUs." } }]);
    await f.chat("Use two GPUs.");
    await f.restart();
    f.draft(null);
    await f.drain();
    await f.drain();
    const calls = f.requests.filter(r => r.messages[0]?.content.startsWith("Organize"));
    expect(calls).toHaveLength(1);
    const packet = JSON.parse(calls[0]!.messages[1]!.content);
    expect(packet.exchanges.map((e: {user:string}) => e.user)).toEqual(["Hypothesis: compression matters."]);
    expect(packet.laterCorrections).toContain("Use two GPUs.");
  } finally {
    await f.close();
  }
});

test("one unsafe memory cannot suppress unrelated maintenance or enter its prompt", async () => {
  const f = await fixture();
  try {
    const marker = "sk-" + "x".repeat(32);
    await f.edit(id, marker);
    const { revision } = await f.doc(id);
    // Emulate a pre-existing candidate now caught by the sensitive text check.
    const rule = { note:id, revision, mode:"conditional", writer:"ai", sources:[], resources:[], topics:[], priority:1, locked:false };
    f.hub.store.db.query("INSERT INTO note_memory_rules VALUES(?,?,?,?)")
      .run(f.hub.modules.revisions!.journal.root, f.actor.id, id, JSON.stringify(rule));
    await f.chat("Retain the independent finding.");
    await f.drain();
    const packet = f.requests.find(r => r.messages[0]?.content.startsWith("Organize"))?.messages[1]?.content;
    expect(packet).toContain("Retain the independent finding.");
    expect(packet).not.toContain(marker);
    expect((await f.catalog()).rules).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("an unrelated desk can accept input during a draft without restarting it", async () => {
  const f = await fixture();
  try {
    await speakOnPage(f,"Remember the uncertainty estimate.");
    f.draft({ edits:[{index:0,text:"95% interval."}] });
    f.beforeDraft(async () => {
      const request_id = randomUUID();
      const response = await f.call("assistant/inputs", {
        action:"accept", conversation:f.main, request_id, message:"Unrelated",
        attachments:0, sent:new Date().toISOString(), focus:{section:"knowledge",primary:{module:"knowledge", id:f.ids[1]}},
      });
      expect(response.ok).toBe(true);
    });
    await f.drain();
    expect((await f.doc(id)).document.body).toContain("95% interval.");
    expect(f.requests.filter(r => r.messages[0]?.content.startsWith("Organize"))).toHaveLength(1);
  } finally { await f.close(); }
});

test("archive excludes only the originating desk from recall and maintenance, preserving shared notes and transcripts", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const owner = f.actor.id;
    const state = () => f.hub.modules.deskStore.get(owner);
    const send = (action: TopicCommand["action"], expected_revision = state().revision, request_id = randomUUID()) =>
      f.call("desk?topics=command", TopicCommand.parse({ action, expected_revision, request_id }), undefined, "PUT");
    const open = async (title: string, message: string) => {
      const next = DeskState.parse(await (await send({ op: "open", title, home: id })).json());
      const desk = next.active_desk!;
      expect((await f.call("assistant/chat", {
        conversation: f.main, request_id: randomUUID(), message,
        focus: { section: "knowledge", primary: { module: "knowledge", id },
          scene: { desk, revision: next.revision, displayed: [], timezone: "UTC", captured_at: new Date().toISOString() } },
      })).status).toBe(200);
      return desk;
    };
    const before = await f.doc(id);
    const a = await open("retained", "quartz-visible-129");
    const b = await open("trial", "quartz-hidden-542");
    const archive = { op: "archive", id: b, archived: true } as const;
    const revision = state().revision, key = randomUUID();
    expect((await send(archive, revision - 1)).status).toBe(409);
    const archived = DeskState.parse(await (await send(archive, revision, key)).json());
    expect(archived.active_desk).toBe("free");
    expect(archived.topics?.find(t => t.id === a)?.archived).toBeUndefined();
    expect(archived.topics?.find(t => t.id === b)?.archived).toBe(true);
    expect((await send({ op: "close", id: b })).status).toBe(409);
    await f.restart();
    expect(DeskState.parse(await (await send(archive, revision, key)).json())).toEqual(archived);
    const raw = f.hub.modules.assistantStore.discussion(owner, { conversation: f.main, desk: b });
    expect(raw.items[0]?.question.content).toBe("quartz-hidden-542");
    expect([...f.hub.modules.deskStore.archivedTurns(owner)]).toEqual([raw.items[0]!.turn]);
    f.draft(null);
    await f.drain();
    const maintenance = JSON.stringify(f.requests.filter(r => r.messages[0]?.content.startsWith("Organize")));
    expect(maintenance).toContain("quartz-visible-129");
    expect(maintenance).not.toContain("quartz-hidden-542");
    const recall = async () => {
      plan.push(async () => [{ name: "history__recall", args: { query: "quartz" } }]);
      await f.chat("retrieve the earlier examples");
      return JSON.stringify(f.requests.at(-1)?.messages);
    };
    const filtered = await recall();
    expect(filtered).toContain("quartz-visible-129");
    expect(filtered).not.toContain("quartz-hidden-542");
    const restored = DeskState.parse(await (await send({ ...archive, archived: false })).json());
    expect(restored.active_desk).toBe(b);
    expect(restored.desks[b]).toEqual(archived.desks[b]);
    expect(await recall()).toContain("quartz-hidden-542");
    expect((await f.doc(id)).revision).toBe(before.revision);
  } finally {
    await f.close();
  }
});

test("public body updates round-trip every note type, attribution, links and originals through the Hub", async () => {
  const f = await fixture();
  try {
    const agent = f.hub.store.createActor("editor", "agent");
    const token = f.hub.store.createToken("editor", "editor");
    const ai = await f.call("knowledge/ai-note-commands", {
      request_id: randomUUID(), operation: { op: "knowledge.ainote.create", args: { title: "Digest", body: "Initial draft" } },
    }, token);
    const digest = (await ai.json() as { note: { id: string } }).note.id;
    const paper = "pap_00000000000000000000000001";
    const source = "src_00000000000000000000000005";
    const original = await writeOriginal(f.vault, { of: source, title: "Synthetic", captured: "2026-01-01T00:00:00Z",
      extractor: "pasted@1", body: "Untouched source" });
    const bytes = await readFile(join(f.vault, original.path));
    const image = join(f.vault, "test.png");
    await writeFile(image, Buffer.from([1,2,3]));
    const send = (args: object, request_id = randomUUID(), credential = token) =>
      f.call("knowledge/note-commands", { request_id, operation: { op: "knowledge.note.update", args } }, credential);
    for (const note of [id, paper, source, "post_00000000000000000000000014", "exp_00000000000000000000000013", digest]) {
      const first = await f.doc(note);
      const body = first.document.body + "\nHuman writing [[Alpha_2024_Paper]] ![plot](/test.png)\n";
      expect((await f.edit(note, body)).status).toBe(200);
      const human = await f.doc(note);
      const args = { note, expected_revision: human.revision, body: body.replace("Human writing", "Edited paragraph") };
      const request = randomUUID();
      const response = await send(args, request);
      expect(response.status).toBe(200);
      const saved = await response.json();
      expect(await (await send(args, request)).json()).toEqual(saved);
      expect((await send({ ...args, body: "stale" })).status).toBe(409);
      expect((await send({ ...args, body: "other" }, request)).status).toBe(409);
      const after = await f.doc(note);
      expect(saved).toEqual({ note: human.document.note, revision: after.revision });
      expect(after.document.body).toBe(args.body);
      expect(after.document.frontmatter).toEqual({ ...first.document.frontmatter, updated: after.document.frontmatter.updated });
      const versions = (await f.page(note)).versions;
      expect(versions[0]).toMatchObject({ writer: "ai", actor: agent.id, before: { body }, after: { body: args.body } });
      expect(versions[1]).toMatchObject({ writer: "human", actor: f.actor.id, before: { body: first.document.body }, after: { body } });
      expect((await f.call("knowledge/notes/" + note + "/document", {
        expected_revision: args.expected_revision, body: args.body, title: "Stale browser", request_id: randomUUID(),
      }, undefined, "PUT")).status).toBe(409);
    }
    expect(await readFile(join(f.vault, original.path))).toEqual(bytes);
    expect(await readFile(image)).toEqual(Buffer.from([1,2,3]));
    const asset = "ast_00000000000000000000000007";
    const base = await f.doc(asset);
    expect((await send({ note: asset, expected_revision: base.revision, body: "private" })).status).toBe(403);
    expect(await f.doc(asset)).toEqual(base);
    const baseRevision = (await f.doc(id)).revision;
    const race = await Promise.all(["one", "two"].map(body =>
      send({ note: id, expected_revision: baseRevision, body })));
    expect(race.map(response => response.status).sort()).toEqual([200, 409]);
    const args = { note: id, expected_revision: (await f.doc(id)).revision, body: "replacement" };
    for (const key of ["writer", "actor", "source", "title", "frontmatter", "include_private", "original"])
      expect((await send({ ...args, [key]: "forged" })).status).toBe(400);
    f.hub.store.createActor("machine", "runtime");
    expect((await send(args, randomUUID(), f.hub.store.createToken("machine", "machine"))).status).toBe(403);
    f.revoke();
    expect((await send(args)).status).toBe(403);
    expect((await f.doc(id)).revision).toBe(args.expected_revision);
  } finally { await f.close(); }
});

test("foreground body edits preserve exact Markdown, require same-turn reads and record message provenance", async () => {
  const plan: (() => Promise<Calls>)[] = [];
  const f = await fixture(plan);
  try {
    const before = await f.doc(id);
    const text = "  # Still Markdown\n\n" + before.document.body + "\n![plot](chart.png)\n";
    const read = async () => [{ name: "writing__read", args: { note: id } }];
    const save = (revision: string, body: string, replace?: string) => async () => [{
      name: "writing__save", args: { op: "edit", changes: [{ note: id, revision, kind: "body", text: body, replace }] },
    }];
    plan.push(save(before.revision, "no read"));
    await f.chat("Missing read");
    expect(await f.doc(id)).toEqual(before);
    plan.push(read, save(before.revision, text));
    await f.chat("Rewrite the main body.");
    const updated = await f.doc(id);
    expect(updated.document.body).toBe(text);
    const entry = (await f.page(id)).versions[0]!;
    expect(entry).toMatchObject({ writer: "ai", actor: f.hub.store.assistantActor().id, reason: "body",
      before: { body: before.document.body }, after: { body: text } });
    expect(entry.evidence.some(e => e.text === "Rewrite the main body.")).toBe(true);
    plan.push(read, save(updated.revision, "New $& heading", "Still Markdown"));
    await f.chat("Edit the heading only");
    expect((await f.doc(id)).document.body).toBe(text.replace("Still Markdown", () => "New $& heading"));
  } finally { await f.close(); }
});
