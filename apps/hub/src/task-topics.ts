import type { WorkCommandRequest, DeskTopic } from "@lumio/schema";
import type { SqliteAssistantStore } from "@lumio/storage";
import type { WorkService } from "@lumio/work";
import type { DeskStore } from "./desk-store.ts";
import type { Resources } from "./resources.ts";
import type { HubStore, Identity } from "./store.ts";
import type { authorize } from "./authorize.ts";
import { denied, publicInput } from "./revisions.ts";
import { assertNoteVisible } from "./trash.ts";

type Source = { owner: string; turn: string };
type Operation = WorkCommandRequest["operation"];
type Modules = { resources: Resources; deskStore: DeskStore; assistantStore: SqliteAssistantStore; work: WorkService };
export type TopicGuard = (ids: string[]) => void;

export function verifyTopics(op: Operation, guard?: TopicGuard) {
  const ids = topicFields(op)?.topic_ids;
  if (ids === undefined) return;
  if (!guard) denied();
  guard(ids);
}

function topicFields(op: Operation) {
  if (op.op === "work.task.create" || op.op === "work.task.dispatch") return op.args;
  if (op.op === "work.task.update") return op.args.patch;
}

// Only the in-process assistant supplies Source. HTTP callers cannot nominate an owner.
export class TaskTopics {
  constructor(private m: Modules, private hub: HubStore, private decide: typeof authorize) {}

  private async visible(topic: DeskTopic, human: Identity, actor: Identity) {
    if (topic.archived || (await this.m.resources.resolve(topic.home, human)).status !== "visible") return false;
    return actor.actor.id === human.actor.id || (await this.m.resources.resolve(topic.home, actor)).status === "visible";
  }

  async list(owner: string, actor: Identity) {
    const human = this.hub.recoveryIdentity(owner);
    if (human.actor.role !== "human" || this.decide(human.actor, { operation: "desk.read" }).result !== "allow") denied();
    const items = [];
    for (const topic of this.m.deskStore.get(owner).topics ?? []) {
      if (await this.visible(topic, human, actor)) items.push({ id: topic.id, title: topic.title });
    }
    return items;
  }

  // Resolve the immutable input before the SQLite transaction. Never consult active_desk.
  async prepare(op: Operation, identity: Identity, source?: Source, approving = false): Promise<TopicGuard | undefined> {
    const fields = topicFields(op);
    if (!fields) return;
    const message = source && this.m.resources.conversationSource(source.owner, source.turn)?.message;
    const origin = source && message ? publicInput(this.m, source.owner, message) : undefined;
    if (!approving && fields.topic_ids === undefined && origin && source) {
      const inherited = origin.desk?.startsWith("desk_") ? [origin.desk] : undefined;
      if (op.op === "work.task.create") fields.topic_ids = inherited;
      if (op.op === "work.task.dispatch") {
        const task = this.m.work.task(op.args.task);
        // A separate create + dispatch may have already selected a different topic.
        // Freeze that selection too, so approval verifies it and retries use the same IDs.
        const legacy = !task.topic_ids && this.m.deskStore.get(source.owner).topics?.some(t =>
          task.references.some(r => r.module === "knowledge" && r.id === t.home));
        if (!legacy) fields.topic_ids = task.topic_ids?.length ? task.topic_ids : inherited;
      }
    }
    if (fields.topic_ids === undefined) return;
    fields.topic_ids = [...new Set(fields.topic_ids)];
    const human = identity.actor.role === "human" ? identity :
      source && origin && identity.actor.id === this.hub.assistantActor().id && !identity.job
        ? this.hub.recoveryIdentity(source.owner) : denied();
    if (human.actor.role !== "human" || this.decide(human.actor, { operation: "desk.read" }).result !== "allow" ||
        this.decide(human.actor, { operation: "desk.write" }).result !== "allow") denied();
    const topics = () => this.m.deskStore.get(human.actor.id).topics ?? [];
    const available = topics();
    const checked = new Map<string, string>();
    for (const id of fields.topic_ids) {
      const topic = available.find(t => t.id === id);
      if (!topic || !await this.visible(topic, human, identity)) denied();
      checked.set(id, topic.home);
    }
    return ids => {
      if (ids.length !== checked.size || ids.some(id => !checked.has(id))) denied();
      const current = topics();
      for (const [id, home] of checked) {
        if (!current.some(t => t.id === id && t.home === home && !t.archived)) denied();
        assertNoteVisible(this.hub.db, home);
      }
    };
  }
}
