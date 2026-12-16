import {
  AssistantEvent, ID_PREFIXES, MODULE_ID_PREFIXES, WorkbenchAction, WorkbenchSearchResult, toolName,
  type DeskPaperRef, type ResourceRef, type WorkbenchPresentation, type WorkbenchReceipt, type WorkbenchSection,
} from "@lumio/schema";
import { describeInput, ToolInputError } from "@lumio/assistant";
import type { SqliteAssistantStore } from "@lumio/storage";
import type { AssistantMainConversations } from "./assistant-main.ts";
import type { DeskStore } from "./desk-store.ts";
import { HubError } from "./errors.ts";
import type { Resources } from "./resources.ts";
import type { Identity } from "./store.ts";

const descriptions = {
  navigate: "Navigate the user's workbench to a section or a visible object in that section.",
  highlight: "Highlight visible objects on the user's current page.",
  show: "Open a workbench panel with visible objects, a project's dependency graph, or search cards returned by a tool this turn. For a workbench supporting passages, compare up to four source passages using the exact revision returned by knowledge.note.show, one-based line and line count.",
  clear: "Close the workbench panel and clear highlights.",
  desk_place: "Place a visible note, task, or project home onto the user's Paper Desk (slot='reference' pulls it beside the current paper; slot='primary' places and persists it onto the desk so it stays open across devices). Prefer giving a concise conversational reply while placing full material on the desk.",
  desk_annotate: "Attach a dynamic AI margin annotation anchored to a text quote on a visible document (never modifies the Markdown file). Can optionally link to a related note or task via target_ref.",
} satisfies Record<WorkbenchAction["action"], string>;

const [navigate, highlight, show, clear, desk_place, desk_annotate] = WorkbenchAction.options;
const toolArgs = {
  navigate: navigate.omit({ action: true }),
  highlight: highlight.omit({ action: true }),
  show: show.omit({ action: true }),
  clear: clear.omit({ action: true }),
  desk_place: desk_place.omit({ action: true }),
  desk_annotate: desk_annotate.omit({ action: true }),
};

export const workbenchToolSpecs = WorkbenchAction.options.map(action => {
  const operation = action.shape.action.value;
  return {
    operation,
    name: toolName(`ui.${operation}`),
    description: descriptions[operation],
    input_schema: toolArgs[operation].toJSONSchema(),
  };
});

const navigationTargets = {
  overview: [],
  knowledge: MODULE_ID_PREFIXES.knowledge,
  work: [ID_PREFIXES.task, ID_PREFIXES.project],
  execution: [ID_PREFIXES.job],
  assistant: [ID_PREFIXES.conversation],
  approvals: [],
  inbox: [],
} satisfies Record<WorkbenchSection, readonly string[]>;

type Stream = (event: AssistantEvent) => void;
interface ActionContext {
  owner: string;
  conversation: string;
  turn: string;
  tool: string;
  identity: Identity;
  returnedTools: ReadonlyMap<string, string>;
  passages?: boolean;
  receipts?: boolean;
  active: () => boolean;
  emit?: Stream;
}

const unavailable = () => new HubError("CONFLICT", { key: "workbench.stream_unavailable", args: [] });
const invalid = () => new HubError("INVALID", { key: "workbench.invalid_action", args: [] });
const idOnly = ({ id, module }: ResourceRef): ResourceRef => ({ id, module });

function actionRefs(action: WorkbenchAction): ResourceRef[] {
  switch (action.action) {
    case "navigate": {
      if (!action.target) return [];
      const { id } = action.target;
      const allowed: readonly string[] = navigationTargets[action.section];
      if (!allowed.includes(id.slice(0, id.indexOf("_")))) throw invalid();
      action.target = idOnly(action.target);
      return [action.target];
    }
    case "highlight":
      action.refs = action.refs.map(idOnly);
      return action.refs;
    case "show":
      if (action.panel.kind === "passages") return action.panel.sources.map(({ id }) => ({ id, module: "knowledge" }));
      if (action.panel.kind === "refs") {
        action.panel.refs = action.panel.refs.map(idOnly);
        return action.panel.refs;
      }
      if (action.panel.kind === "dependency_graph") {
        action.panel.project = idOnly(action.panel.project);
        return [action.panel.project];
      }
      return [];
    case "clear":
      return [];
    case "desk_place":
      action.target = idOnly(action.target);
      return [action.target];
    case "desk_annotate": {
      action.doc = idOnly(action.doc);
      const refs: ResourceRef[] = [action.doc];
      if (action.target_ref) {
        action.target_ref = idOnly(action.target_ref);
        refs.push(action.target_ref);
      }
      return refs;
    }
  }
}

function resourceToPaper(ref: ResourceRef): DeskPaperRef | undefined {
  if (ref.module === "knowledge") return { kind: "note", id: ref.id };
  if (ref.module === "work" && ref.id.startsWith(`${ID_PREFIXES.task}_`)) return { kind: "task", id: ref.id };
  if (ref.module === "work" && ref.id.startsWith(`${ID_PREFIXES.project}_`)) return { kind: "home", id: ref.id };
  return undefined;
}

export function workbenchSearchCards(value: unknown): WorkbenchSearchResult[] {
  // Read only structured cards at the result boundary. Tool text cannot supply cards.
  const results = value && typeof value === "object" && "results" in value ? value.results : value;
  if (!Array.isArray(results)) return [];
  return results.flatMap(candidate => {
    const parsed = WorkbenchSearchResult.safeParse(candidate);
    return parsed.success ? [parsed.data] : [];
  });
}

function searchCards(content: string): WorkbenchSearchResult[] {
  try { return workbenchSearchCards(JSON.parse(content)); } catch { return []; }
}

export class WorkbenchTools {
  private readonly waiting = new Map<string, (value: WorkbenchPresentation) => void>();

  recordPresentation(receipt: WorkbenchReceipt) {
    this.assistant.recordPresentation(receipt);
    this.waiting.get(receipt.tool)?.(receipt.outcome);
  }

  constructor(private readonly main: AssistantMainConversations, private readonly assistant: SqliteAssistantStore,
    private readonly resources: Resources, private readonly deskStore?: DeskStore) {}

  async execute(name: string, args: Record<string, unknown>, context: ActionContext): Promise<{ requested: true; outcome?: WorkbenchPresentation } | { displayed: true }> {
    const spec = workbenchToolSpecs.find(spec => spec.name === name);
    if (!spec) throw invalid();
    const parsed = WorkbenchAction.safeParse({ action: spec.operation, ...args });
    if ("action" in args) throw invalid();
    if (!parsed.success) throw new ToolInputError(describeInput(parsed.error.issues, spec.input_schema, args));
    const action = parsed.data;
    const { owner, conversation, turn, tool, identity, emit } = context;
    const available = () => context.active() && this.main.isMain(owner, conversation)
      && this.assistant.turn(turn)?.status === "running";
    const call = this.assistant.call(tool);
    if (identity.actor.role !== "agent" || !this.main.isMain(owner, conversation)
      || this.assistant.turn(turn)?.conversation !== conversation || call?.turn !== turn || call.name !== name || call.status !== "running") {
      throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
    }
    if (!emit || !available()) throw unavailable();
    if (action.action === "show" && action.panel.kind === "passages" && !context.passages) throw invalid();
    for (const ref of actionRefs(action)) {
      // Display always uses the tool agent's access. The chat's private-read exception does not apply.
      if ((await this.resources.resolve(ref.id, identity)).status !== "visible") {
        throw new HubError("FORBIDDEN", { key: "workbench.resource_unavailable", args: [] });
      }
    }
    if (action.action === "show" && action.panel.kind === "search") {
      const returned = [...context.returnedTools].flatMap(([id, content]) => {
        const source = this.assistant.call(id);
        return source?.turn === turn && source.status === "succeeded" && !source.private_read ? searchCards(content) : [];
      });
      if (!action.panel.results.every(card => returned.some(value =>
        card.url === value.url && card.title === value.title && (card.snippet === undefined || card.snippet === value.snippet)))) {
        throw new HubError("FORBIDDEN", { key: "workbench.search_result_unavailable", args: [] });
      }
    }
    if (!available()) throw unavailable();
    if (action.action === "desk_place" && action.slot === "primary" && this.deskStore) {
      const paper = resourceToPaper(action.target);
      if (paper) {
        const res = this.deskStore.placePrimary(owner, action.desk, paper);
        // If the human already has 4 primary papers, gracefully downgrade to right reference slot instead of evicting their layout.
        if (res.full) action.slot = "reference";
      }
    }
    if (action.action === "desk_annotate" && this.deskStore) {
      this.deskStore.createAnnotation(owner, {
        doc_id: action.doc.id,
        author: "ai",
        kind: action.kind,
        anchor: action.anchor,
        ...(action.title ? { title: action.title } : {}),
        body: action.body,
        ...(action.target_ref ? { target_ref: action.target_ref } : {}),
      });
    }
    const event = AssistantEvent.parse({ type: "ui", turn, tool, action });
    if (!context.receipts) {
      try { emit(event); } catch { throw unavailable(); }
      return { displayed: true };
    }
    const acknowledgment = Promise.withResolvers<WorkbenchPresentation | undefined>();
    this.waiting.set(tool, acknowledgment.resolve);
    // A desk placement can require a document fetch and a layout transition before the
    // browser can truthfully confirm visibility. Keep other UI operations responsive.
    const deadline = setTimeout(() => acknowledgment.resolve(undefined), action.action === "desk_place" ? 2500 : 350);
    try {
      emit(event);
      const outcome = await acknowledgment.promise;
      return outcome ? { requested: true, outcome } : { requested: true };
    } catch { throw unavailable(); }
    finally { clearTimeout(deadline); this.waiting.delete(tool); }
  }
}
