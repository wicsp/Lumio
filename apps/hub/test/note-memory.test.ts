import { test, expect } from "bun:test";
import { backupBusiness, restoreBusiness, VersionStore } from "@lumio/storage";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../src/authorize.ts";
import { startHub } from "../src/server.ts";
import { readConfig } from "../src/config.ts";
import { MemoryCatalog, RevisionResult, VersionPage, KnowledgeDocument, type AssistantModelRequest } from "@lumio/schema";

const id = "idea_00000000000000000000000004";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lumio-version-")),
    vault = join(root, "vault");
  await cp(new URL("../../../fixtures/query-vault", import.meta.url), vault, { recursive: true });
  const path = join(vault, "research/ideas/Main.md"),
    raw = await readFile(path, "utf8");
  const ids = [id, id.slice(0, -1) + "7", id.slice(0, -2) + "78"];
  for (const note of ids.slice(1)) await writeFile(join(vault, "research/ideas", note + ".md"), raw.replace(id, note));
  const config = { ...readConfig({ HOME: root, LUMIO_VAULT: vault, LUMIO_STATE_DIR: join(root, "state") }), port: 0 };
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
      log() {},
      assistantModel: {
        async complete(request) {
          requests.push(request);
          const system = request.messages[0]!.content;
          if (system.startsWith("Organize")) await beforeDraft?.();
          return {
            content: system.startsWith("Organize")
              ? JSON.stringify(draft)
              : system.startsWith("Draft only")
                ? "preview text"
                : "synthetic answer",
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
    other,
    ids,
    requests,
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
      expect((await call("assistant/chat", { conversation: main, message, request_id: randomUUID() })).status).toBe(200);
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
    expect(f.requests.at(-1)?.messages[0]?.content).toContain("old conclusion");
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
    const notes = await f.hub.modules.noteMemory!.load(owner, agent, "continue", []);
    expect(notes.filter((n) => n.body)).toHaveLength(2);
    expect(notes.filter((n) => n.reason === "pin_limit")).toHaveLength(2);
    await f.chat("do not save this");
    await f.drain();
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
    expect((await f.hub.modules.noteMemory!.load(owner, agent, "continue", [])).some((r) => r.note === id)).toBe(false);
    expect((await f.hub.modules.noteMemory!.load(owner, agent, "continue", [id]))[0]?.note).toBe(id);
  } finally {
    await f.close();
  }
});

test("a stale organizer cannot overwrite a human correction and revoked reads disappear", async () => {
  const f = await fixture();
  try {
    await f.chat("quartz decision");
    await f.drain();
    const note = (await f.catalog()).rules[0]!.note;
    await f.chat("quartz decisions continued");
    f.draft({ note, title: "Obsolete", mode: "always", topics: ["quartz"], body: "stale output" });
    f.beforeDraft(async () => {
      expect((await f.edit(note, "new judgment")).ok).toBe(true);
    });
    await f.drain().catch((error) => expect(error.code).toBe("CONFLICT"));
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
