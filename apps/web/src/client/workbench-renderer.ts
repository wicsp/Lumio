import type { ClaimEvidence, WorkbenchPanel, WorkbenchPresentation, WorkTask } from "@lumio/schema";
import type { Client } from "./api.ts";
import { errorText } from "./api.ts";
import { clear, failure, h, icon } from "./dom.ts";
import { MAX_TASK_NODES, taskGraph } from "./graph/data.ts";
import { dependencyGraph } from "./graph/view.ts";
import { t } from "./i18n.ts";
import type { Navigate } from "./navigation.ts";
import { openResource } from "./resources.ts";
import { turnGroup, turnText } from "./turn.ts";

/** Resolve with the active client's access every time the reader opens the evidence. */
export async function sourcePassage(client: Client, target: ClaimEvidence[number]["sources"][number],
  open: (id: string) => void): Promise<HTMLElement> {
  try {
    const saved = await client.knowledgeDocument(target.id);
    const lines = saved.document.body.split(/\r\n|\r|\n/);
    const first = target.line - 1;
    const valid = saved.revision === target.revision && first + target.count <= lines.length;
    const link = h("button", { type: "button", class: "btn btn-quiet", onclick: () => open(target.id) }, saved.document.note.title);
    return h("section", { "data-passage-status": valid ? "presented" : "stale" }, link, valid
      ? h("pre", { class: "revision-text" }, lines.slice(first, first + target.count).join("\n"))
      : h("p", { class: "muted" }, t("Source changed or passage unavailable.")));
  } catch { return h("p", { class: "muted", "data-passage-status": "stale" }, t("Source unavailable")); }
}

export class WorkbenchRenderer {
  readonly element = h("section", { class: "dock-panel", hidden: true, "aria-label": t("Shown by the assistant") });
  private generation = 0;
  constructor(private client: Client, private navigate: Navigate, private title: (id: string) => Promise<string | undefined>,
    private clearHighlights: () => void) {}
  close(): void {
    this.generation++;
    clear(this.element);
    this.element.hidden = true;
    this.clearHighlights();
  }
  async show(panel: WorkbenchPanel): Promise<WorkbenchPresentation> {
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    const close = h("button", { type: "button", class: "icon-btn", "aria-label": t("Close"), onclick: () => this.close() }, icon("close"));
    const body = h("div", { class: "dock-panel-body" });
    const heading = panel.kind === "dependency_graph" ? t("Dependency graph") : panel.title ?? (panel.kind === "search" ? t("Search results") : t("Related"));
    clear(this.element, h("div", { class: "dock-panel-head" }, h("strong", {}, heading), close), body);
    this.element.hidden = false;
    if (panel.kind === "passages") {
      const sources = await Promise.all(panel.sources.map(target =>
        sourcePassage(this.client, target, id => this.navigate("knowledge", id))));
      if (!current()) return "deferred";
      clear(body, ...sources);
      return sources.every(source => source.dataset.passageStatus === "presented") ? "presented" : "stale";
    }
    if (panel.kind === "search") {
      clear(body, ...panel.results.map(result => {
        let host = result.url; try { host = new URL(result.url).host; } catch { /* 显示原文 */ }
        return h("a", { class: "panel-card", href: result.url, target: "_blank", rel: "noopener noreferrer" },
          h("strong", {}, result.title), h("span", { class: "muted" }, host), result.snippet && h("span", {}, result.snippet));
      }));
      return "presented";
    }
    if (panel.kind === "refs") {
      const rows = panel.refs.map(ref => {
        const label = h("span", {}, ref.label ?? ref.id);
        void this.title(ref.id).then(title => { if (current() && title) label.textContent = title; });
        return h("button", { type: "button", class: "panel-card", onclick: () => void openResource(this.client, this.navigate, ref.id) }, label);
      });
      clear(body, ...rows);
      return "presented";
    }
    clear(body, h("p", { class: "muted" }, t("Loading…")));
    try {
      const all = await this.client.workTasks();
      if (!current()) return "deferred";
      const tasks = all.filter(task => task.project === panel.project.id);
      const open = tasks.filter(task => task.outcome === "open");
      if (!open.length) { clear(body, h("p", { class: "muted" }, t("No unfinished tasks to draw."))); return "presented"; }
      if (open.length > MAX_TASK_NODES) { clear(body, h("p", { class: "muted" }, t("This project has {0} unfinished tasks — too many for a readable graph. Use the list instead.", open.length))); return "presented"; }
      const { nodes, edges } = taskGraph(tasks, all, (task: WorkTask) => {
        const group = turnGroup(task);
        return { state: group, sub: group === "blocked" ? t("Waiting on {0}", task.blocked_by!.length) : group === "todo" ? t("Ready to start") : turnText(task) };
      });
      clear(body, dependencyGraph(nodes, edges, id => this.navigate("work", id)));
      return "presented";
    } catch (cause) { if (current()) clear(body, failure(errorText(cause))); return "stale"; }
  }
}
