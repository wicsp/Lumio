import { taskSources } from "../source-task.ts";
import { observeAction } from "../usage-observations.ts";
/**
 * 项目与任务（ADR 0026、0032）：任务按「轮到谁」分组，项目按状态分组；右侧详情。
 * 列表上可直接交回、完成、取消（带 revision）；新建在对话框里完成，新建不会委派。
 */
import { knowledgeReferences, referenceConsequence } from "../resources.ts";
import type { ResourceRef, WorkAttention, WorkProject, WorkTask, WorkTaskDetail } from "@lumio/schema";
import { PROJECT_STATUSES } from "@lumio/schema";
import { errorText, isConflict, type Client, type HubExtras } from "../api.ts";
import { newRequestId, projectCreateCommand, taskCreateCommand } from "../commands.ts";
import { autosize, clear, debounce, empty, failure, field, h, icon, loading, onDetailInput, openDialog, openMenu, placeholder, select, statusIcon, toast } from "../dom.ts";
import { drafts } from "../drafts.ts";
import { confirmDelete, deletableRow } from "../trash-actions.ts";
import { dueLabel } from "../format.ts";
import { PROJECT_LABELS } from "../labels.ts";
import { TURN_GROUPS, TURN_GROUP_LABELS, groupTasksByTurn, isBlocked, turnGroup, turnIcon, turnText, type TurnGroup } from "../turn.ts";
import { allTags, blockingTitles } from "../task-structure.ts";
import { listKeys, markSelected } from "../list-keys.ts";
import type { Navigate } from "../navigation.ts";
import { WorkEditor } from "./work-editor.ts";
import { attentionFor } from "../attention-card.ts";
import { taskTurnMenu } from "../turn-menu.ts";
import { t } from "../i18n.ts";
import { ConfirmedDispatches } from "../delegate.ts";
import { settleRead, type LiveSource } from "../live-data.ts";

type Mode = "tasks" | "projects";
const PROJECT_ORDER = ["active", "planning", "paused", "done"] as const;
const FOLDED_BY_DEFAULT = new Set(["done", "cancelled", "hold"]);

export class WorkPane {
  private split = h("div", { class: "split" });
  private list = h("div", { class: "list-scroll" });
  private detail = h("section", { class: "detail-pane", "aria-live": "polite" });
  private dock = h("div", { class: "thread-dock", hidden: true });
  private detailLayout = h("div", { class: "detail-pane work-detail-layout" }, h("div", { class: "message-layout" }, this.detail), this.dock);
  private query = h("input", { type: "search", name: "work-search", placeholder: t("Search tasks"), autocomplete: "off" });
  private statusFilter = "";
  private projectFilter = "";
  private tagFilter = "";
  private tagButton = h("button", { type: "button", class: "filter-btn" });
  private statusButton = h("button", { type: "button", class: "filter-btn" });
  private projectButton = h("button", { type: "button", class: "filter-btn" });
  private projects: WorkProject[] = [];
  private tasks: WorkTask[] = [];
  private folded = new Set(FOLDED_BY_DEFAULT);
  private selected?: string;
  private editor?: WorkEditor;
  private displayed?: WorkTaskDetail | WorkProject;
  private displayedAttention?: WorkAttention | null;
  private listGeneration = 0;
  private detailGeneration = 0;
  private active = true;
  private detailRefreshPending = false;
  private listSignature?: string;
  private readonly dispatched = new ConfirmedDispatches();
  private unbindKeys: () => void;

  constructor(private root: HTMLElement, private client: Client, private hub: HubExtras, private mode: Mode, initialId: string | undefined,
    private navigate: Navigate, private changed: (sources?: readonly LiveSource[]) => void, private focusChanged?: (resetSharing: boolean) => void,
    private onReadSubject?: (id: string) => void) {
    onDetailInput(this.detailLayout, () => this.markDetailRead());
    const resumeDetail = () => queueMicrotask(() => {
      if (this.active && this.detailRefreshPending) this.refreshDetail();
    });
    this.detailLayout.addEventListener("focusout", resumeDetail);
    this.detailLayout.addEventListener("input", resumeDetail);
    this.detailLayout.addEventListener("lumio-refresh-unblocked", resumeDetail);
    this.query.placeholder = mode === "tasks" ? t("Search tasks") : t("Search projects");
    this.statusButton.addEventListener("click", () => this.pickStatusFilter());
    this.projectButton.addEventListener("click", () => this.pickProjectFilter());
    this.tagButton.addEventListener("click", () => this.pickTagFilter());
    this.query.addEventListener("input", debounce(() => void this.load(), 200));
    this.query.addEventListener("keydown", event => { if (event.key === "Escape" && this.query.value) { this.query.value = ""; void this.load(); } });
    root.append(
      h("header", { class: "bar" },
        h("h1", { class: "bar-title" }, t("Work")),
        h("div", { class: "segmented", role: "group", "aria-label": t("View mode") },
          h("button", { type: "button", "data-pad-row": "work:tasks", "aria-pressed": String(mode === "tasks"), onclick: () => navigate("work", "tasks") }, t("Tasks")),
          h("button", { type: "button", "data-pad-row": "work:projects", "aria-pressed": String(mode === "projects"), onclick: () => navigate("work", "projects") }, t("Projects")),
          h("button", { type: "button", "aria-label": t("Runs and routines"), onclick: () => navigate("execution") },
            h("span", { class: "full-label" }, t("Runs and routines")), h("span", { class: "compact-label" }, t("Runs")))),
        h("span", { class: "bar-spacer" }),
        h("button", { type: "button", class: "icon-btn", title: t("Refresh"), "aria-label": t("Refresh"), onclick: (event: Event) => { spin(event); void this.load(); this.refreshDetail(); } }, icon("refresh")),
        h("button", { type: "button", class: "btn btn-primary bar-create", "aria-label": t("New"), title: t("New (C)"), onclick: () => this.create() }, icon("plus"), h("span", { class: "full-label" }, t("New")))),
      this.split);
    this.split.append(
      h("div", { class: "list-pane" },
        h("div", { class: mode === "tasks" ? "list-tools task-filters" : "list-tools" }, h("label", { class: "search-box" }, icon("search"), this.query), this.statusButton, this.projectButton, this.tagButton),
        this.list),
      this.detailLayout);
    this.renderFilters();
    this.showPlaceholder();
    this.unbindKeys = listKeys(this.list, id => void this.open(id));
    void this.load().then(() => {
      if (initialId && this.active && !this.selected) void this.open(initialId);
    });
  }

  dispose(): void { this.active = false; this.listGeneration++; this.detailGeneration++; this.editor?.dispose(); this.unbindKeys(); }
  get dirty(): boolean { return this.editor?.dirty ?? false; }
  /** Only the loaded, currently selected object is shared; routes and drafts are not focus. */
  get focus(): ResourceRef | undefined {
    if (!this.displayed) return undefined;
    const record = "task" in this.displayed ? this.displayed.task : this.displayed;
    if (record.id !== this.selected) return undefined;
    return this.editor?.focus ?? { module: "work", id: record.id, label: record.title, revision: String(record.revision) };
  }
  private clearFocus(resetSharing = false): void {
    this.displayed = undefined;
    this.focusChanged?.(resetSharing);
  }
  /** 静默刷新列表；详情只在没有未保存内容、焦点不在详情里时重新载入。 */
  private closeDetail(): void {
    this.detailRefreshPending = false;
    this.detailGeneration++; this.editor?.dispose(); this.editor = undefined; this.clearFocus(true);
    this.clearDock();
    this.selected = undefined; markSelected(this.list, undefined); this.showPlaceholder();
  }

  liveRefresh(): void {
    void this.load(true);
    this.refreshDetail();
  }

  private refreshDetail(): void {
    if (!this.selected) return;
    this.detailRefreshPending = !this.canRefreshDetail();
    if (!this.detailRefreshPending) void this.open(this.selected, true, true);
  }
  /**
   * 详情可以静默重画的条件：没有未保存内容、没有进行中的操作、讨论框里没有没发的字、没有打开的菜单，
   * 焦点也不在详情里的输入控件上。只是点过详情里的按钮（焦点停在按钮上）不挡刷新。
   */
  private canRefreshDetail(): boolean {
    const active = document.activeElement as Element | null;
    const typing = !!active && this.detailLayout.contains(active) && !!active.matches?.("input, textarea, select, [contenteditable=true]");
    return !this.root.hidden && !!this.editor && !this.editor.dirty && !this.editor.isBusy
      && !typing
      && !this.editor.hasUnsentComment
      && !document.querySelector?.(".menu")
      && !this.detailLayout.querySelector(".is-busy");
  }
  beforeLeave(): Promise<boolean> { return this.editor?.beforeLeave() ?? Promise.resolve(true); }
  canLeave(): boolean { return this.editor?.canLeave() ?? true; }
  intent(name: string): void {
    if (name === "new" || name === "new-project") this.create();
    if (name.startsWith("new-from:")) {
      const refs = taskSources(name);
      if (refs.length) this.create("tasks", undefined, undefined, refs);
    }
    if (name.startsWith("delegate:")) void this.delegateFromList(name.slice("delegate:".length));
  }

  private async delegateFromList(id: string): Promise<void> {
    if (this.mode !== "tasks") return;
    const focus = document.activeElement;
    await this.open(id);
    if (!this.active || this.root.hidden || this.selected !== id || document.activeElement !== focus
      || document.querySelector("dialog[open]")) return;
    this.detail.querySelector<HTMLButtonElement>('[data-pad-action="delegate"]:not(:disabled)')?.click();
  }

  // ───────────── 列表 ─────────────

  private renderFilters(): void {
    const statusName = this.mode === "tasks" ? t("Turn") : t("Status");
    const statusValue = this.mode === "tasks" ? TURN_GROUP_LABELS[this.statusFilter as TurnGroup] : PROJECT_LABELS[this.statusFilter];
    const glyph = this.mode === "tasks" ? turnIcon(this.statusFilter as TurnGroup) : statusIcon(this.statusFilter);
    const project = this.projects.find(p => p.id === this.projectFilter);
    const filters = [
      { button: this.statusButton, name: statusName, value: statusValue, glyph: this.statusFilter ? glyph : icon("clock") },
      { button: this.projectButton, name: t("Projects"), value: project?.title, glyph: icon("folder") },
      { button: this.tagButton, name: t("Tags"), value: this.tagFilter ? `#${this.tagFilter}` : undefined, glyph: icon("flag") },
    ];
    for (const { button, name, value, glyph } of filters) {
      const label = value ? t("{0}: {1}", name, value) : name;
      button.setAttribute("aria-label", label);
      button.title = label;
      button.classList.toggle("is-set", !!value);
      clear(button, glyph, h("span", { class: "filter-label" }, value || name));
    }
    this.projectButton.hidden = this.tagButton.hidden = this.mode !== "tasks";
  }

  /** 按标签筛选（ADR 0039）：候选来自已载入的任务，标签主要由 AI 维护，人只需要挑。 */
  private pickTagFilter(): void {
    const tags = allTags(this.tasks);
    if (this.tagFilter && !tags.includes(this.tagFilter)) tags.unshift(this.tagFilter);
    openMenu(this.tagButton, [{ value: "", label: t("All tags"), selected: !this.tagFilter },
      ...tags.map(tag => ({ value: tag, label: `#${tag}`, selected: this.tagFilter === tag }))],
      value => { this.tagFilter = value; this.renderFilters(); void this.load(); }, { filter: tags.length > 6, placeholder: t("Find a tag") });
  }

  private pickStatusFilter(): void {
    const items = this.mode === "tasks"
      ? TURN_GROUPS.map(group => ({ value: group as string, label: TURN_GROUP_LABELS[group], icon: turnIcon(group), selected: this.statusFilter === group }))
      : PROJECT_STATUSES.map(s => ({ value: s as string, label: PROJECT_LABELS[s]!, icon: statusIcon(s), selected: this.statusFilter === s }));
    openMenu(this.statusButton, [{ value: "", label: this.mode === "tasks" ? t("Everyone") : t("All statuses"), selected: !this.statusFilter }, ...items],
      value => { this.statusFilter = value; this.renderFilters(); void this.load(); });
  }

  private pickProjectFilter(): void {
    // Finished projects stay out of the filter (unless one is the current filter, so it can be seen and cleared).
    const choices = this.projects.filter(p => p.status !== "done" || p.id === this.projectFilter);
    openMenu(this.projectButton, [{ value: "", label: t("All projects"), selected: !this.projectFilter },
      ...choices.map(p => ({ value: p.id, label: p.title, icon: icon("folder"), selected: this.projectFilter === p.id }))],
      value => { this.projectFilter = value; this.renderFilters(); void this.load(); }, { filter: choices.length > 6, placeholder: t("Find a project") });
  }

  private async load(quiet = false): Promise<void> {
    const generation = ++this.listGeneration;
    if (!this.list.childElementCount) clear(this.list, loading());
    const q = this.query.value.trim();
    const current = () => generation === this.listGeneration && this.active && q === this.query.value.trim();
    const projects = settleRead(this.client.workProjects());
    const tasks = settleRead(this.client.workTasks(this.mode === "projects" ? undefined : { project: this.projectFilter || undefined, query: q || undefined }));
    const [projectResult, taskResult] = await Promise.all([
      projects.then(result => {
        if (current() && result.status === "fulfilled") {
          const changed = JSON.stringify(this.projects) !== JSON.stringify(result.value);
          this.projects = result.value;
          if (changed) this.renderFilters();
          if (this.mode === "projects" || this.tasks.length) this.renderList();
        }
        return result;
      }),
      tasks.then(result => {
        if (current() && result.status === "fulfilled") {
          this.dispatched.reconcile(result.value);
          this.tasks = result.value;
          this.renderList();
        }
        return result;
      }),
    ]);
    const relevant = this.mode === "projects" ? projectResult : taskResult;
    if (current() && relevant.status === "rejected" && !quiet) {
      this.listSignature = undefined;
      clear(this.list, failure(errorText(relevant.reason), () => this.load()));
    }
  }

  private renderList(): void {
    const q = this.query.value.trim();
    const signature = JSON.stringify([this.projects, this.tasks, this.tasks.map(task => this.dispatched.target(task)), q, this.statusFilter, this.projectFilter, this.tagFilter]);
    if (signature === this.listSignature) return;
    this.listSignature = signature;
    if (this.mode === "projects") {
      const visible = this.projects.filter(p => (!this.statusFilter || p.status === this.statusFilter) && (!q || p.title.toLowerCase().includes(q.toLowerCase())));
      const groups = PROJECT_ORDER.map(status => [status, visible.filter(project => project.status === status)] as const)
        .filter(([, list]) => list.length);
      this.renderGroups(groups, p => this.projectRow(p), PROJECT_LABELS, statusIcon,
        q || this.statusFilter ? t("No matching projects") : t("No projects yet. A project groups the tasks behind one goal."));
      return;
    }
    const classify = (task: WorkTask) => this.dispatched.target(task) ? "agents" : turnGroup(task);
    const tasks = this.tasks.filter(task => (!this.statusFilter || classify(task) === this.statusFilter) && (!this.tagFilter || task.tags.includes(this.tagFilter)));
    this.renderGroups(groupTasksByTurn(tasks, classify), task => this.taskRow(task), TURN_GROUP_LABELS, turnIcon,
      q || this.statusFilter || this.projectFilter || this.tagFilter ? t("No matching tasks. Try another search or clear the filters.") : t("No tasks yet. Press C to create the first one."));
  }

  private applyRecord(record: WorkTask | WorkProject): void {
    this.listGeneration++;
    if (record.type === "task") this.tasks = this.tasks.map(task => task.id === record.id && task.revision <= record.revision ? record : task);
    else this.projects = this.projects.map(project => project.id === record.id && project.revision <= record.revision ? record : project);
    this.renderList();
  }

  private renderGroups<Group extends string, Item extends WorkTask | WorkProject>(
    groups: readonly (readonly [Group, Item[]])[], row: (item: Item) => HTMLElement, labels: Record<Group, string>,
    glyph: (group: Group) => SVGSVGElement, emptyText: string,
  ): void {
    if (!groups.length) { clear(this.list, empty(emptyText, this.mode === "tasks" ? { label: t("New task"), run: () => this.create() } : { label: t("New project"), run: () => this.create() })); return; }
    clear(this.list, ...groups.map(([status, list]) => {
      const group = h("section", { class: `group${this.folded.has(status) && !this.statusFilter ? " collapsed" : ""}` });
      const head = h("button", { type: "button", class: "group-head", "data-pad-row": `group:${status}`, "aria-expanded": String(!group.classList.contains("collapsed")), onclick: () => {
        const collapsed = group.classList.toggle("collapsed");
        head.setAttribute("aria-expanded", String(!collapsed));
        if (collapsed) this.folded.add(status); else this.folded.delete(status);
      } }, icon("chevron", "icon caret"), glyph(status), labels[status] ?? status, h("span", { class: "count" }, list.length));
      group.append(head, h("div", { class: "group-body" }, ...list.map(row)));
      return group;
    }));
    markSelected(this.list, this.selected);
  }

  private taskRow(task: WorkTask): HTMLElement {
    const due = dueLabel(task.due);
    const target = this.dispatched.target(task);
    const group = target ? "agents" : turnGroup(task);
    const project = !this.projectFilter && task.project ? this.projects.find(p => p.id === task.project)?.title : undefined;
    const statusBtn = h("button", { type: "button", class: "status-btn", disabled: !!target, "data-pad-action": "more", title: turnText(task), "aria-label": t("Change who has it (now: {0})", turnText(task)),
      onclick: (event: Event) => { event.stopPropagation(); this.quickTurn(task, statusBtn); } }, turnIcon(group));
    // 不是轮到你的待办时，副标题说明轮到谁（agent、外部、搁置、需要你处理的原因）。
    const holder = target ? t("Delegation submitted to {0}", target) : group === "todo" || group === "blocked" || group === "done" || group === "cancelled" ? undefined : turnText(task);
    const sub = [project && h("span", { class: "project-chip" }, icon("folder", "icon"), project),
      holder && h("span", { class: `who-chip${group === "needs" ? " is-needs" : ""}` }, icon(group === "agents" ? "bot" : group === "external" ? "clock" : group === "hold" ? "pause" : "alert"), holder),
      task.plan && h("span", { class: "who-chip", title: t("Has a handoff plan") }, icon("route")),
      // 被阻塞（ADR 0039）：叠加在轮到谁之上；悬停列出还没完成的前置。
      isBlocked(task) && h("span", { class: "who-chip is-blocked", title: t("Waiting on: {0}", blockingTitles(task, new Map(this.tasks.map(item => [item.id, item]))).join(t(", "))) },
        icon("link"), t("Waiting on {0}", task.blocked_by!.length))].filter(Boolean) as HTMLElement[];
    const row = h("div", { class: `row t-${group}`, "data-id": task.id, "data-pad-menu": true,
      "data-pad-delegate": !target && task.outcome === "open" && task.turn.reason !== "working" && task.turn.holder !== "nobody" && !isBlocked(task), role: "button", tabindex: "0",
      onclick: () => void this.open(task.id), onkeydown: (event: Event) => { if ((event as KeyboardEvent).key === "Enter" && event.target === event.currentTarget) void this.open(task.id); } },
      statusBtn,
      h("span", { class: "row-main" }, h("span", { class: "row-title" }, task.title), sub.length ? h("span", { class: "row-sub" }, ...sub) : null),
      h("span", { class: "row-meta" },
        due && task.outcome === "open" && h("span", { class: `due${due.overdue ? " overdue" : due.soon ? " soon" : ""}`, title: t("Due") }, due.text)));
    row.addEventListener("lumio-task-menu", () => { if (!target) this.quickTurn(task, row, [{ label: t("Delete"), run: () => void this.deleteWork(task) }]); });
    return deletableRow(row, task.title, () => void this.deleteWork(task));
  }

  private projectRow(project: WorkProject): HTMLElement {
    const related = this.tasks.filter(t => t.project === project.id && t.outcome !== "cancelled");
    const done = related.filter(t => t.outcome === "done").length;
    const fill = h("span", { class: "progress-fill" });
    fill.style.width = `${related.length ? Math.round((done / related.length) * 100) : 0}%`;
    const row = h("div", { class: `row ${project.status}`, "data-id": project.id, "data-pad-menu": true, role: "button", tabindex: "0", onclick: () => void this.open(project.id),
      onkeydown: (event: Event) => { if ((event as KeyboardEvent).key === "Enter") void this.open(project.id); } },
      statusIcon(project.status),
      h("span", { class: "row-main" }, h("span", { class: "row-title" }, project.title), project.goal && h("span", { class: "row-sub" }, project.goal)),
      h("span", { class: "row-meta" }, related.length ? h("span", { class: "progress", title: t("{0} of {1} done", done, related.length) }, fill) : null, related.length ? `${done}/${related.length}` : t("No tasks")));
    row.addEventListener("lumio-task-menu", () => {
      openMenu(row, [{ value: "delete", label: t("Delete"), icon: icon("trash") }], () => void this.deleteWork(project));
    });
    return deletableRow(row, project.title, () => void this.deleteWork(project));
  }

  private async deleteWork(item: WorkTask | WorkProject): Promise<void> {
    const editor = this.selected === item.id ? this.editor : undefined;
    // If this record is open, save pending edits and use the saved revision.
    const record = editor ? await editor.prepareDelete() : item;
    if (!record) return;

    const consequences: string[] = [];
    if (record.type === "task" && record.turn.reason === "working") {
      consequences.push(t("{0} is working on this task. That round will be stopped first; its run record is kept.", record.turn.holder));
    }
    if (record.type === "task") consequences.push(...referenceConsequence(await knowledgeReferences(this.client, record.id)));
    if (record.type === "project") {
      const tasks = await this.client.workTasks({ project: record.id }).catch(() => undefined);
      consequences.push(tasks === undefined ? t("Tasks in this project will be kept and moved to No project.")
        : tasks.length ? t("Its {0} tasks will be kept and moved to No project. Restoring the project puts them back.", tasks.length) : t("This project has no tasks."));
    }
    if (!this.active || this.root.hidden || document.querySelector("dialog[open]")) return;
    if (editor?.dirty || editor?.isBusy || editor !== (this.selected === record.id ? this.editor : undefined)) return;
    const store = drafts();
    confirmDelete(this.client, {
      title: record.type === "task" ? t("Delete this task?") : t("Delete this project?"),
      name: record.title,
      consequences,
      run: async requestId => {
        const result = await this.client.workCommand(record.type === "task"
          ? { request_id: requestId, operation: { op: "work.task.delete", args: { task: record.id, expected_revision: record.revision } } }
          : { request_id: requestId, operation: { op: "work.project.delete", args: { project: record.id, expected_revision: record.revision } } });
        if (result.kind !== "trashed") throw new Error("unexpected result");
        return result.item;
      },
      deleted: () => {
        if (this.active && this.selected === record.id) {
          this.closeDetail();
          if (!this.root.hidden) history.replaceState(null, "", `#work/${this.mode}`);
        }
        store.remove(`work:${record.id}`);
        store.remove(`comment:${record.id}`);
        if (this.active) {
          this.listGeneration++;
          this.tasks = this.tasks.filter(task => task.id !== record.id);
          this.projects = this.projects.filter(project => project.id !== record.id);
          this.renderList();
          this.changed();
          void this.load(true);
        }
      },
      restored: restored => {
        if (!this.active) return;
        this.changed(); void this.load();
        if (editor && !this.root.hidden && !this.selected) this.navigate("work", restored.id);
      },
    });
  }

  private quickTurn(task: WorkTask, anchor: HTMLElement, extra?: { label: string; run(): void }[]): void {
    taskTurnMenu(this.client, task, anchor, updated => {
      if (updated) this.applyRecord(updated);
      this.changed();
      void this.load(true);
      if (this.selected === task.id) this.refreshDetail();
    }, () => { void this.load(true); }, extra);
  }

  // ───────────── 详情 ─────────────

  private showPlaceholder(): void {
    this.split.classList.remove("has-detail");
    this.clearDock();
    clear(this.detail, placeholder(this.mode === "tasks" ? "work" : "folder"));
  }

  private clearDock(): void {
    this.dock.hidden = true;
    clear(this.dock);
  }

  private markDetailRead(): void {
    if (!this.active || this.root.hidden) return;
    const detail = this.focus;
    if (detail) this.onReadSubject?.(detail.id);
  }

  async open(id: string, quiet = false, live = false): Promise<void> {
    if (!quiet && id === this.selected && this.editor) {
      this.markDetailRead();
      return;
    }
    if (!quiet && (!(await this.beforeLeave()) || !this.active)) return;
    if (id.startsWith("prj_") !== (this.mode === "projects")) { this.navigate("work", id); return; }
    const generation = ++this.detailGeneration;
    this.selected = id; markSelected(this.list, id);
    // Preserve a deep link; replaceState does not notify the workbench of focus changes.
    if (!quiet && !this.root.hidden) {
      const hash = `#work/${encodeURIComponent(id)}`;
      if (location.hash !== hash) history.replaceState(null, "", hash);
    }
    this.split.classList.add("has-detail");
    if (!quiet || this.focus?.id !== id) this.clearFocus(!quiet);
    if (!quiet) { this.editor?.dispose(); this.editor = undefined; this.clearDock(); clear(this.detail, loading()); }
    try {
      // 任务和它的「需要你处理」一起读，详情一次画完，不会在卡片晚到时整页往下跳。
      const isTask = id.startsWith("task_");
      const [object, attention] = await Promise.all([
        isTask ? this.client.workTask(id) : this.client.workProject(id),
        isTask ? attentionFor(this.hub, id).then(item => item ?? null, () => undefined) : Promise.resolve(null),
      ]);
      if (!this.active || generation !== this.detailGeneration) return;
      if (live && !this.canRefreshDetail()) { this.detailRefreshPending = true; return; }
      this.detailRefreshPending = false;
      if (live && "task" in object && this.editor?.awaitingDispatch?.(object.task)) return;
      if (live && JSON.stringify(object) === JSON.stringify(this.displayed) && JSON.stringify(attention) === JSON.stringify(this.displayedAttention)) {
        if ("task" in object) void this.editor?.refreshRelatedTasks(() => this.canRefreshDetail());
        else this.editor?.refreshProjectTasks?.();
        return;
      }
      const scroll = this.detail.scrollTop;
      this.editor?.dispose();
      this.clearDock();
      clear(this.detail);
      this.displayed = object; this.displayedAttention = attention;
      this.renderEditor(object, id, attention);
      this.focusChanged?.(false);
      if (!quiet) this.markDetailRead();
      if (quiet) this.detail.scrollTop = scroll;
    } catch (error) {
      if (!live && this.active && generation === this.detailGeneration) {
        this.editor?.dispose(); this.editor = undefined;
        this.clearFocus();
        this.clearDock();
        clear(this.detail, failure(errorText(error), () => this.open(id, quiet)));
      }
    }
  }

  private renderEditor(object: WorkTaskDetail | WorkProject, id: string, attention?: WorkAttention | null): void {
    this.editor = new WorkEditor(this.detail, this.dock, this.client, this.hub, object, this.projects, {
      changed: record => {
        if (record) {
          this.applyRecord(record);
          if (this.selected === record.id) this.detailGeneration++;
        }
        this.changed(record ? ["tasks", "attention"] : undefined);
        this.focusChanged?.(false);
        void this.load(true);
        if (this.detailRefreshPending) this.refreshDetail();
      },
      reload: () => { if (this.selected === id) this.refreshDetail(); },
      dispatched: (task, target) => {
        if (!this.active) return;
        this.listGeneration++;
        this.dispatched.add(task, target);
        this.renderList();
      },
      back: () => { if (this.canLeave()) this.closeDetail(); },
      navigate: this.navigate,
      openProject: projectId => this.navigate("work", projectId),
      newTask: projectId => this.create("tasks", projectId),
      newSubtask: (parent, projectId) => this.create("tasks", projectId, parent),
    }, attention);
  }

  // ───────────── 新建 ─────────────

  /** kind 缺省跟随当前视图；从项目页新建任务时带 preset，创建后回到该项目。 */
  /** parent：从任务详情新建子任务时预填父任务，创建后回到父任务。 */
  private create(kind: Mode = this.mode, preset?: string, parent?: string, sources: ResourceRef[] = []): void {
    const isTask = kind === "tasks";
    const title = h("input", { name: "title", required: true, placeholder: isTask ? t("What needs to get done?") : t("Project name"), autocomplete: "off" });
    const description = autosize(h("textarea", { name: "description", rows: "4", placeholder: isTask ? t("Background, approach or definition of done (optional, Markdown)") : t("Project background (optional, Markdown)") }));
    const goal = h("input", { name: "goal", placeholder: t("What should this phase achieve?"), autocomplete: "off" });
    const project = select("project", [["", t("No project")], ...this.projects.filter(p => p.status !== "done" || p.id === preset).map(p => [p.id, p.title] as [string, string])], preset ?? this.projectFilter);
    const workdir = h("input", { name: "workdir", placeholder: t("~ (runtime's home directory)"), autocomplete: "off", spellcheck: "false" });
    const autoWorktree = h("input", { name: "auto-worktree", type: "checkbox" });
    const worktreeBase = h("input", { name: "worktree-base", placeholder: "origin/main", spellcheck: "false" });
    const concurrency = h("input", { name: "max-concurrent", type: "number", min: "1", step: "1", placeholder: "1" });
    autoWorktree.addEventListener("change", () => {
      workdir.required = autoWorktree.checked;
      worktreeBase.required = autoWorktree.checked;
    });
    const error = h("div", { class: "form-message", role: "alert" });
    const formId = `create-${newRequestId()}`;
    const form = h("form", { id: formId, class: "form-stack" },
      field(isTask ? t("Title") : t("Name"), title),
      isTask ? field(t("Project"), project) : field(t("Goal"), goal),
      isTask ? null : field(t("Project working directory"), workdir),
      isTask ? null : field(t("Automatic Git worktrees"), autoWorktree),
      isTask ? null : field(t("Worktree base"), worktreeBase),
      isTask ? null : field(t("Project concurrency"), concurrency),
      field(t("Description"), description), error);
    const save = h("button", { type: "submit", form: formId, class: "btn btn-primary" }, isTask ? t("Create task") : t("Create project"), h("kbd", {}, "⌘↵"));
    const parentTitle = parent ? this.tasks.find(task => task.id === parent)?.title ?? parent : undefined;
    if (sources.length) form.prepend(h("p", { class: "muted" }, t("Source: {0}", sources.map(ref => ref.label ?? ref.id).join(" · "))));
    if (parentTitle) form.prepend(h("p", { class: "muted" }, t("Subtask of “{0}”", parentTitle)));
    const dialog = openDialog(parent ? t("New subtask") : isTask ? t("New task") : t("New project"), form, [save], { draftKey: `new-${isTask ? "task" : "project"}:${preset ?? ""}:${parent ?? ""}${sources.map(ref => ":" + ref.id).join("")}` });
    form.addEventListener("keydown", event => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); form.requestSubmit(); } });
    if (isTask && !this.projects.length) {
      void this.client.workProjects().then(items => {
        if (!dialog.open) return;
        for (const item of items) if (item.status !== "done" && !Array.from(project.options).some(option => option.value === item.id)) {
          project.add(new Option(item.title, item.id));
        }
      }).catch(() => { /* The task can still be saved without a project. */ });
    }
    let pending = false, prior = dialog.dataset.previous ?? "", requestId = dialog.dataset.requestId ?? newRequestId();
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (pending) return;
      pending = true; save.disabled = true; save.textContent = t("Saving…"); clear(error);
      // 同样的内容重试时复用 request_id，Hub 据此去重；内容变了才换新的。
      const key = JSON.stringify([title.value, description.value, project.value, goal.value, workdir.value, autoWorktree.checked, worktreeBase.value, concurrency.value]);
      if (prior && key !== prior) requestId = newRequestId();
      prior = key; dialog.dataset.previous = prior; dialog.dataset.requestId = requestId;
      try {
        const request = isTask
          ? taskCreateCommand({ title: title.value, description: description.value, project: project.value || undefined, parent, references: sources }, requestId)
          : projectCreateCommand({ title: title.value, description: description.value, goal: goal.value, workdir: workdir.value,
            auto_worktree: autoWorktree.checked, worktree_base: worktreeBase.value,
            max_concurrent: concurrency.value ? Number(concurrency.value) : undefined }, requestId);
        const result = await this.client.workCommand(request);
        if (!this.active) return;
        if (sources.length) observeAction(this.root, sources[0]?.module === "execution" ? "routine-followup" : "task-from-source", "succeeded");
        dialog.dataset.dirty = "false"; dialog.close();
        toast(isTask ? t("Task created") : t("Project created"));
        this.changed();
        if (result.kind === "task" && this.mode === "tasks" && !this.query.value.trim() &&
          (!this.projectFilter || result.task.project === this.projectFilter)) {
          if (!this.tasks.some(task => task.id === result.task.id)) this.tasks = [result.task, ...this.tasks];
          this.renderList();
        }
        if (result.kind === "project" && this.mode === "projects") {
          if (!this.projects.some(project => project.id === result.project.id)) this.projects = [result.project, ...this.projects];
          this.renderList();
        }
        void this.load(true);
        if (result.kind === "task" && (parent || preset)) await this.open((parent || preset)!, true);
        else if (result.kind === "task" || result.kind === "project") await this.open(result.kind === "task" ? result.task.id : result.project.id);
      } catch (cause) {
        clear(error, failure(t("{0} Your input is kept; if the connection dropped, refresh the list to check whether it was created.", errorText(cause))));
      } finally { pending = false; save.disabled = false; save.textContent = t("Save"); }
    });
    title.focus();
  }
}

function spin(event: Event): void {
  const button = event.currentTarget as HTMLElement;
  button.classList.remove("spin"); void button.offsetWidth; button.classList.add("spin");
}
