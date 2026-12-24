import { taskTopicChoices } from "../execution-groups.ts";
import { chooseGitHubRepository } from "../github-settings.ts";
import { editProjectHelpers } from "../project-helpers.ts";
import { openProjectDeliverySetup } from "../project-delivery-setup.ts";
import { editProjectOperations } from "../project-operation-controls.ts";
import { artifactRow } from "../artifact-row.ts";
import { observeAction } from "../usage-observations.ts";
/**
 * 任务 / 项目详情。
 * - 属性：点一下就改，立即带 revision 保存；冲突时不覆盖，提示载入最新内容。
 * - 标题与正文实时编辑、串行自动保存；讨论保留草稿，显式发布。
 * - 任务没有状态和负责人（ADR 0032）：显示「轮到谁」，用交回 / 完成 / 取消 / 重新打开改变它。
 * - 委派是单独的明确动作；一轮成功也不会自动完成任务。有交接计划时，下一轮交给计划里写明的 agent。
 * - 讨论、轮次和交接记录按时间合并成一条时间线。
 */
import { lumioLink, PROJECT_STATUSES, type DeskTopic, type ResourceRef, type WorkAttention, type WorkProject, type WorkTask, type WorkTaskDetail, type WorkCommandRequest } from "@lumio/schema";
import { errorText, isConflict, type Client, type HubExtras } from "../api.ts";
import { attentionCard, attentionFor } from "../attention-card.ts";
import { jobActivityBadge } from "../job-activity.ts";
import { jobInteractionChoice, jobInteractionStatus } from "../job-interaction-settings.ts";
import { answerCommand, commentCommand, dispatchCommand, engineTargets, formatTime, newRequestId, workPatchCommand } from "../commands.ts";
import { ConfirmedDispatches, dispatchToast, nextTargetText, quickDelegateActions } from "../delegate.ts";
import { permissionFact, roundPermissionBase, roundPermissionsText } from "../round-permissions.ts";
import { autosize, clear, confirmDialog, failure, field, h, icon, openDialog, openMenu, promptDialog, select, statusIcon, toast, type MenuItem } from "../dom.ts";
import { speechButton } from "../speech-input.ts";
import { ago, dateInputValue, dueLabel, isoFromDateInput } from "../format.ts";
import { PROJECT_LABELS } from "../labels.ts";
import { checkpointCommand, openPlanEditor, planProgress, stageLabel } from "../plan.ts";
import { MessageRail } from "../side-rail.ts";
import { TURN_ACTION_DONE, TURN_ACTION_ICONS, TURN_ACTION_LABELS, TURN_GROUP_LABELS, groupTasksByTurn, isBlocked, reasonLabel, turnActionCommand, turnActions, turnGroup, turnIcon, turnText, workingAgent, type TurnAction } from "../turn.ts";
import { allTags, blockingTitles, childProgress, normalizeTag, parentCandidates, prerequisiteCandidates, prerequisiteState, type PrerequisiteState } from "../task-structure.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import { referenceInput } from "../reference-input.ts";
import { WorkSave, type WorkDraft } from "../work-save.ts";
import { MAX_TASK_NODES, taskGraph } from "../graph/data.ts";
import { dependencyGraph } from "../graph/view.ts";
import { drafts, textDraft } from "../drafts.ts";
import type { Navigate } from "../navigation.ts";
import { t, tParts } from "../i18n.ts";

export type EditableWork = WorkTask | WorkProject;

export interface EditorHooks {
  changed(record?: EditableWork): void;
  reload(): void;
  dispatched?(task: WorkTask, target: string): void;
  back(): void;
  navigate: Navigate;
  openProject(id: string): void;
  /** 在这个项目里新建任务（项目页用）。 */
  newTask?(project: string): void;
  /** 新建子任务：预填父任务与项目（ADR 0039）。 */
  newSubtask?(parent: string, project?: string): void;
}

export class WorkEditor {
  private record: EditableWork;
  private title: HTMLTextAreaElement;
  private titleResize?: ResizeObserver;
  private writer: WorkSave;
  private bodyDraft?: HTMLTextAreaElement;
  private disposeBodyReferences?: () => void;
  private disposeReferences?: () => void;
  private store = drafts();
  private recovery: ReturnType<ReturnType<typeof drafts>["claim"]>;
  private timer?: ReturnType<typeof setTimeout>;
  private saveStatus = h("div", { class: "note-save-status work-save-status", role: "status", hidden: true });
  private note = h("div", { class: "conflict", role: "alert" });
  private props = h("div", { class: "props" });
  private extraProps = h("div", { class: "property-groups" });
  private bodyHost = h("div", {});
  private commentDraft?: HTMLTextAreaElement;
  private messageNav?: MessageRail;
  private busy = false;
  private active = true;
  refreshProjectTasks?: () => void;
  private updated = h("p", { class: "detail-sub" });
  /** 其他任务（不含回收站）：显示前置 / 父任务 / 子任务的标题，挑选候选（ADR 0039）。 */
  private allTasks: WorkTask[] = [];
  private byId = new Map<string, WorkTask>();
  private relations = h("div", {});
  private delegateButton?: HTMLButtonElement;
  private dispatchReceipt?: { target: string; job: string; revision: number };
  private detailInput?: WorkTaskDetail;
  private topics?: DeskTopic[];

  /** 讨论输入框聚焦并按提醒类型改写提示（「需要你处理」的回答、意见、带修改重试都在这里写）。 */
  private reply?: (kind: WorkAttention["kind"]) => void;
  private applyAttention: (kind: WorkAttention["kind"], docked: boolean) => void = () => {};

  /** attention：这个任务当前的「需要你处理」；null 表示确认没有，undefined 表示还不知道（自己去读）。 */
  constructor(private root: HTMLElement, private dock: HTMLElement, private client: Client, private hub: HubExtras, input: WorkProject | WorkTaskDetail, private projects: WorkProject[], private hooks: EditorHooks,
    attention_?: WorkAttention | null) {
    this.record = "task" in input ? input.task : input;
    const isTask = this.record.type === "task";
    this.recovery = this.store.claim(`work:${this.record.id}`);
    this.writer = new WorkSave(this.record, client, () => this.saved());
    const draft = this.recovery.read<WorkDraft>();
    if (draft?.base?.id === this.record.id && typeof draft.title === "string" && typeof draft.description === "string") {
      this.writer.base = draft.base; this.writer.title = draft.title; this.writer.description = draft.description; this.writer.pending = draft.pending; this.writer.properties = draft.properties ?? {};
    }
    // A wrapping single-paragraph title: long titles stay readable on narrow screens; Enter never inserts a line break.
    this.title = h("textarea", { class: "reader-title note-title work-title", rows: "1", "aria-label": t("Title"), maxlength: 500 });
    this.title.value = this.writer.title;
    const fitTitle = () => { this.title.style.height = "auto"; this.title.style.height = `${this.title.scrollHeight}px`; };
    this.titleResize = new ResizeObserver(fitTitle);
    this.titleResize.observe(this.title);
    this.title.addEventListener("input", event => {
      if (/[\r\n]/.test(this.title.value)) this.title.value = this.title.value.replace(/[\r\n]+/g, " ");
      fitTitle();
      this.changed((event as InputEvent).isComposing);
    });
    this.title.addEventListener("compositionstart", () => clearTimeout(this.timer));
    this.title.addEventListener("compositionend", () => this.changed(false));
    this.title.addEventListener("blur", () => void this.flush());
    this.title.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Enter") { event.preventDefault(); this.title.blur(); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void this.flush(); }
    });
    const rec = this.record;
    const references = h("div", {});
    const attention = h("div", { class: "attn-slot" });
    const back = h("button", { type: "button", class: "icon-btn mobile-only", "aria-label": t("Back to list"), "data-pad-back": true, onclick: () => hooks.back() }, icon("back"));
    const actions = h("div", { class: "object-actions" },
      isTask && (this.delegateButton = h("button", { type: "button", class: "btn btn-primary btn-small", "data-pad-action": "delegate", onclick: () => void this.dispatch() }, icon("play"), t("Delegate"))),
      !isTask && hooks.newTask && h("button", { type: "button", class: "btn btn-primary btn-small", onclick: () => hooks.newTask?.(rec.id) }, icon("plus"), t("New task")),
      !isTask && h("button", { type: "button", class: "icon-btn", title: t("Copy ID"), "aria-label": t("Copy ID"), onclick: () => void this.copyId() }, icon("link")),
      isTask && h("button", { type: "button", class: "icon-btn", title: t("More"), "aria-label": t("More"), "aria-haspopup": "listbox", "aria-expanded": "false",
        onclick: (event: Event) => this.taskActions(event.currentTarget as HTMLButtonElement) }, icon("more")));
    const followup = h("div", { class: "work-followup" });
    const detail = h("div", { class: "detail object-detail" },
      h("header", { class: "object-header" },
        h("div", { class: "object-title", "data-pad-row": rec.id + ":detail", tabindex: "-1" }, back, this.title),
        actions, attention),
      h("div", { class: "object-properties" }, this.props,
        h("details", { class: "object-disclosure" },
          h("summary", {}, icon("chevron"), t("More properties")), this.extraProps)),
      h("div", { class: "work-content" },
        h("div", {}, this.note, this.bodyHost, this.saveStatus), references),
      followup);
    root.append(detail);
    this.renderMeta();
    this.renderProps();
    this.renderBody();
    this.saved();
    if (this.writer.dirty) void this.flush();
    if ("task" in input) {
      if (input.task.plan) followup.append(this.planSection(input.task));
      this.detailInput = input;
      void client.deskState().then(state => {
        if (!this.active || !state.topics) return;
        this.topics = state.topics;
        this.renderProps();
      }).catch(() => { /* Tasks are also available without desk access. */ });
      followup.append(this.relations);
      this.renderRelations();
      void this.refreshRelatedTasks();
      followup.append(this.timeline(input));
      // 这个任务需要你处理时（ADR 0030）：标题下面显示完整的汇报或问题，决定按钮固定在底部，和讨论输入框在一起。
      const show = (item: WorkAttention | undefined) => {
        if (!item || !this.active) return;
        const bar = h("div", { class: "attn-bar", role: "group", "aria-label": t("Needs you") });
        const docked = this.reply ? { bar, input: this.commentDraft, reply: this.reply } : undefined;
        attention.append(attentionCard(item, { client, hub, navigate: hooks.navigate, changed: () => { hooks.changed(); hooks.reload(); }, docked }, "task"));
        if (item.kind === "review") {
          const files = h("div", {});
          const showFiles = h("button", { type: "button", class: "btn btn-small", onclick: async () => {
            showFiles.disabled = true;
            observeAction(showFiles, "evidence-list", "opened");
            try {
              const items = await client.jobArtifacts(item.job);
              if (!this.active) return;
              clear(files, ...(items.length ? items.map(file => artifactRow(client, file, () => this.active && !root.closest("[hidden]"), false))
                : [h("p", { class: "muted" }, t("No files delivered for this round."))]));
            } catch (cause) { if (this.active) clear(files, failure(errorText(cause))); }
            finally { showFiles.disabled = false; }
          } }, icon("file"), t("Files from round {0}", item.round));
          attention.append(showFiles, files);
        }
        if (docked && bar.childNodes.length) this.dock.prepend(bar);
        this.applyAttention(item.kind, !!docked);
      };
      if (attention_ !== undefined) show(attention_ ?? undefined);
      else void attentionFor(hub, input.task.id).then(show).catch(() => { /* 旧 Hub：没有这个接口 */ });
      if (input.task.references.length) references.append(h("section", { class: "section" },
        h("div", { class: "section-head" }, h("h3", {}, t("References")), h("span", { class: "count" }, input.task.references.length)),
        h("ul", {}, ...input.task.references.map(ref => {
          const label = ref.module === "assistant" ? t("Source conversation") + " · " + ref.id : ref.label ?? ref.id;
          return h("li", {}, ref.module === "knowledge"
            ? h("a", { href: lumioLink(ref.id), class: "resource-link", "data-resource": ref.id }, label)
            : ref.module === "execution" && ref.id.startsWith("job_")
              ? h("button", { type: "button", class: "text-btn", onclick: () => hooks.navigate("execution", ref.id) }, label) : label);
        }))));
    } else followup.append(this.projectTasks(input));
  }

  private taskActions(anchor: HTMLButtonElement): void {
    const task = this.record;
    if (task.type !== "task") return;
    const items: MenuItem[] = [{ value: "copy", label: t("Copy ID"), icon: icon("link") }];
    const project = this.projects.find(item => item.id === task.project);
    if (project) items.push({ value: "project", label: t("Open project"), icon: icon("folder") });
    if (!task.plan && task.outcome === "open" && task.turn.reason !== "working")
      items.push({ value: "plan", label: t("Add a plan"), icon: icon("plus") });
    openMenu(anchor, items, value => {
      if (value === "copy") void this.copyId();
      else if (value === "project" && project) this.hooks.openProject(project.id);
      else if (value === "plan") void this.editPlan();
    });
  }

  private async copyId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.record.id);
      toast(t("ID copied"));
    } catch { toast(t("Couldn't copy ID. Check clipboard permissions and try again."), "error"); }
  }

  dispose(): void { this.canLeave(); this.active = false; this.titleResize?.disconnect(); clearTimeout(this.timer); this.disposeBodyReferences?.(); this.disposeReferences?.(); this.messageNav?.dispose(); }
  get dirty(): boolean { return this.writer.dirty; }
  get focus(): ResourceRef {
    return { module: "work", id: this.record.id, label: this.record.title, revision: String(this.record.revision) };
  }
  get isBusy(): boolean { return this.busy; }
  get hasUnsentComment(): boolean { return !!this.commentDraft?.value.trim(); }
  /** Related task outcomes/titles can change while this task's own revision stays the same. */
  async refreshRelatedTasks(canApply = () => true): Promise<void> {
    try {
      const tasks = await this.client.workTasks();
      if (!this.active || !canApply() || JSON.stringify(tasks) === JSON.stringify(this.allTasks)) return;
      this.allTasks = tasks; this.byId = new Map(tasks.map(task => [task.id, task]));
      this.renderProps(); this.renderRelations();
    } catch { /* Keep the last visible relationship facts until the next refresh. */ }
  }
  canLeave(): boolean { this.persist(); void this.flush(); return true; }
  async beforeLeave(): Promise<boolean> { this.persist(); await this.flush(); return true; }
  private persist(): void {
    if (this.writer.dirty) this.recovery.write(this.writer.snapshot);
    else this.recovery.remove();
  }
  private changed(composing: boolean): void {
    this.writer.change(this.title.value, this.bodyDraft?.value ?? this.writer.description);
    clearTimeout(this.timer);
    if (!composing && !this.writer.error) this.timer = setTimeout(() => void this.flush(), 800);
  }
  private async flush(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.busy || this.writer.error) return !this.writer.dirty;
    return this.writer.save();
  }
  private saved(): void {
    this.persist();
    if (!this.active) return;
    const changed = this.record.revision !== this.writer.base.revision;
    this.record = this.writer.base;
    this.saveStatus.hidden = !this.writer.error && !(this.writer.dirty && !this.store.persistent);
    this.saveStatus.textContent = this.writer.error ? t("Draft saved on this device") : "";
    if (this.writer.dirty && !this.store.persistent) this.saveStatus.textContent = t("Browser storage unavailable; keep this page open until saved.");
    if (changed) { this.renderMeta(); this.hooks.changed(this.record); }
    if (this.writer.error) this.showFailure(this.writer.error);
    else clear(this.note);
  }

  awaitingDispatch(task: WorkTask): boolean {
    return !!this.dispatchReceipt && task.revision <= this.dispatchReceipt.revision && task.turn.reason !== "working";
  }

  private renderMeta(): void {
    const by = this.record.updated_by;
    this.updated.textContent = t("Updated {0}", ago(this.record.updated)); this.updated.title = formatTime(this.record.updated);
    // 最近修改者（ADR 0029）：agent 改的要让人一眼看出来。
    if (by) void actorName(this.client, by).then(name => {
      if (name && this.active && this.record.updated_by === by) this.updated.textContent = t("Updated {0} by {1}", ago(this.record.updated), name);
    });
  }

  // ───────────── 属性 ─────────────

  private renderProps(): void {
    const r = this.record;
    const primary: HTMLElement[] = [];
    const row = (label: string, iconName: string, value: Node) =>
      h("div", { class: "prop-row", role: "group", "aria-label": label },
        h("div", { class: "prop-label" }, icon(iconName), label), h("div", { class: "prop-value" }, value));
    const group = (title: string, ...fields: HTMLElement[]) =>
      h("section", { class: "property-group" }, h("h3", {}, title), h("div", { class: "props" }, ...fields));
    const tags = row(t("Tags"), "flag", this.tagControl(r));

    if (r.type === "task") {
      const receipt = this.dispatchReceipt;
      const turn = h("button", { type: "button", class: "prop-btn", title: t("Who has the task now"), disabled: !!receipt,
        onclick: () => this.pickTurn(turn) }, turnIcon(receipt ? "agents" : turnGroup(r)),
        h("span", {}, receipt ? t("Delegation submitted to {0}", receipt.target) : turnText(r)));
      const jobs = receipt ? [{ job: receipt.job, agent: receipt.target }] : r.turn.reason === "working" ? (r.turn.parallel?.map(branch => ({ job: branch.job, agent: branch.agent }))
        ?? (r.turn.job ? [{ job: r.turn.job, agent: r.turn.holder }] : [])) : [];
      const rounds = jobs.length ? h("div", { class: "property-rounds" }, ...jobs.map(({ job, agent }) =>
        h("button", { type: "button", class: "prop-btn", onclick: () => this.hooks.navigate("execution", job) },
          icon("execution"), h("span", {}, agent, " · ", jobActivityBadge(this.client, job, t("View run")))))) : null;
      primary.push(row(t("Turn"), "clock", h("div", {}, turn, rounds)));

      const project = this.projects.find(p => p.id === r.project);
      const projectBtn = h("button", { type: "button", class: `prop-btn${project ? "" : " placeholder-value"}` }, icon("folder"), h("span", {}, project?.title ?? t("None")));
      projectBtn.addEventListener("click", () => openMenu(projectBtn,
        [{ value: "", label: t("No project"), selected: !r.project }, ...this.projects.map(p => ({ value: p.id, label: p.title, icon: icon("folder"), selected: p.id === r.project }))],
        value => void this.patch({ project: value || null }, projectBtn, t("Project updated")), { filter: this.projects.length > 6, placeholder: t("Find a project") }));
      primary.push(row(t("Project"), "folder", projectBtn), row(t("Due"), "calendar", this.dateInput("due", r.due)));

      if (this.topics) {
        const { owned, ids, label } = taskTopicChoices(r, this.topics);
        const button = h("button", { type: "button", class: "prop-btn" }, owned.map(label).join(" / ") || t("No topic"));
        button.onclick = () => openMenu(button, [
          { value: "", label: t("No topic"), selected: !owned.length },
          ...[...ids].map(id => ({ value: id, label: label(id), selected: owned.includes(id) })),
        ], id => {
          const topic_ids = !id ? [] : owned.includes(id) ? owned.filter(t => t !== id) : [...owned, id];
          void this.patch({ topic_ids }, button, t("Topics updated"));
        }, { filter: ids.size > 6 });
        primary.push(row(t("Owning topics"), "link", button));
      }

      // Without an override, delegation inherits the project's working directory.
      const inherited = project?.workdir;
      const target = r.outcome === "open" ? row(t("Next delegation"), "bot", h("span", { class: "prop-text" },
        r.next_target ? nextTargetText(r.next_target) : t("Choose when delegating"))) : null;
      clear(this.extraProps,
        group(t("Run settings"),
          ...(target ? [target] : []),
          row(t("Working directory"), "terminal", this.textInput("workdir", r.workdir, inherited ? t("From project: {0}", inherited) : t("~ (runtime's home directory)"))),
          row(t("Model"), "bot", this.textInput("model", r.model, t("Use the engine's default model"))),
          row(t("Time limit"), "clock", this.textInput("timeout_minutes", r.timeout_minutes?.toString(), t("120 minutes"), "number"))),
        group(t("Task relationships"),
          row(t("Parent task"), "route", this.parentControl(r)), row(t("Prerequisites"), "link", this.prerequisiteControl(r)), tags),
        this.updated);
    } else {
      const status = h("button", { type: "button", class: "prop-btn" }, statusIcon(r.status), h("span", {}, PROJECT_LABELS[r.status] ?? r.status));
      status.addEventListener("click", () => openMenu(status,
        PROJECT_STATUSES.map(s => ({ value: s, label: PROJECT_LABELS[s]!, icon: statusIcon(s), selected: s === r.status })),
        value => void this.patch({ status: value }, status, t("Status changed to “{0}”", PROJECT_LABELS[value]))));
      primary.push(row(t("Status"), "clock", status),
        row(t("Goal"), "check", this.textInput("goal", r.goal, t("What should this phase achieve?"), "textarea")),
        row(t("Due"), "calendar", this.dateInput("deadline", r.deadline)));

      const worktree = h("input", { type: "checkbox", "aria-label": t("Automatic Git worktrees") });
      worktree.checked = r.auto_worktree ?? false;
      worktree.addEventListener("change", () => void this.patch({ auto_worktree: worktree.checked }, worktree, t("Project settings saved")));
      clear(this.extraProps,
        group(t("Run settings"),
          row(t("Default agent"), "bot", this.defaultTargetControl(r)),
          row(t("Default plan"), "route", this.defaultPlanControl(r)),
          row(t("Default working directory"), "terminal", this.textInput("workdir", r.workdir, t("~ (runtime's home directory)"))),
          row(t("Helper permissions"), "bot", h("button", { type: "button", class: "prop-btn", onclick: async () => {
            try {
              if (!await this.flush() || this.record.type !== "project") return;
              await editProjectHelpers(this.client, this.record, project => {
                if (!this.active || this.record.id !== project.id) return;
                this.record = project; this.writer.accept(project); this.renderMeta(); this.renderProps(); this.hooks.changed();
              });
            } catch (cause) { this.showFailure(cause); }
          } }, r.helpers ? t("Edit limits") : t("Require individual approval"))),
          row(t("Project concurrency"), "clock", this.textInput("max_concurrent", r.max_concurrent?.toString(), "1", "number"))),
        group(t("Repository and worktrees"),
          row(t("Remote repository"), "link", h("button",{type:"button",class:"prop-btn",onclick:async()=>{
            if (!await this.flush() || this.record.type !== "project") return;
            await chooseGitHubRepository(this.client,this.record,next=>{
              if (this.active && this.record.id === next.id) { this.record=next; this.writer.accept(next); this.renderProps(); this.hooks.changed(); }
            });
          }},r.repo ?? t("Select a repository"))),
          row(t("Automatic Git worktrees"), "folder", worktree),
          row(t("Worktree base"), "route", this.textInput("worktree_base", r.worktree_base, "origin/main")),
          row(t("Project operations"), "check", h("div", { class: "button-row" },
            h("button", { type: "button", class: "prop-btn",
              onclick: () => void openProjectDeliverySetup(this.client, r.id).catch(cause => this.showFailure(cause)) }, t("Set up managed delivery")),
            h("button", { type: "button", class: "prop-btn",
              onclick: () => void editProjectOperations(this.client, r).catch(cause => this.showFailure(cause)) }, t("Advanced"))))),
        h("div", { class: "props" }, tags), this.updated);
    }
    clear(this.props, ...primary);
    this.updateDelegate();
  }

  /** 项目默认执行者（ADR 0044）：只用于还没派过的任务；选项来自已登记的执行器与引擎。 */
  private defaultTargetControl(project: WorkProject): HTMLElement {
    const current = project.default_target;
    const button = h("button", { type: "button", class: `prop-btn${current ? "" : " placeholder-value"}`, title: t("New tasks in this project are delegated here until someone picks another agent.") },
      icon("bot"), h("span", {}, current ?? t("None")));
    button.addEventListener("click", async () => {
      try {
        const targets = engineTargets(await this.client.runtimes());
        const items = [{ value: "", label: t("No default agent"), selected: !current },
          ...(current && !targets.some(x => x.target === current) ? [{ value: current, label: t("{0} (not registered)", current), selected: true, icon: icon("alert") }] : []),
          ...targets.map(x => ({ value: x.target, label: x.label, selected: x.target === current, icon: icon("bot") }))];
        openMenu(button, items, value => {
          if ((value || undefined) === current) return;
          void this.patch({ default_target: value || null }, button, value ? t("Default agent set to {0}", value) : t("Default agent cleared"));
        });
      } catch (cause) { this.showFailure(cause); }
    });
    return button;
  }

  /** 项目默认计划（ADR 0049 第 6 节）：在 Today 点「委托」、任务还没有计划时套用。选项来自计划模板。 */
  private defaultPlanControl(project: WorkProject): HTMLElement {
    const current = project.default_plan;
    const label = h("span", {}, current ? t("Loading…") : t("None"));
    const button = h("button", { type: "button", class: `prop-btn${current ? "" : " placeholder-value"}`, title: t("When you delegate a task of this project that has no plan yet, this plan is applied first.") },
      icon("route"), label);
    if (current) void this.client.workPlanTemplates().then(list => { label.textContent = list.find(item => item.id === current)?.name ?? t("{0} (deleted)", current); }, () => { label.textContent = current; });
    button.addEventListener("click", async () => {
      try {
        const templates = await this.client.workPlanTemplates();
        const items = [{ value: "", label: t("No default plan"), selected: !current },
          ...templates.map(item => ({ value: item.id, label: item.name, selected: item.id === current, icon: icon("route") }))];
        if (!templates.length) items.push({ value: "-", label: t("No templates yet — save one from a task's plan editor"), selected: false });
        openMenu(button, items, value => {
          if (value === "-" || (value || undefined) === current) return;
          const name = templates.find(item => item.id === value)?.name;
          void this.patch({ default_plan: value || null }, button, name ? t("Default plan set to {0}", name) : t("Default plan cleared"));
        });
      } catch (cause) { this.showFailure(cause); }
    });
    return button;
  }

  // ───────────── 结构：父任务、前置、标签（ADR 0039） ─────────────

  private titleOf(id: string): string { return this.byId.get(id)?.title ?? id; }

  /** 被阻塞时不能委派（Hub 也会拒绝）；按钮说明还差哪些前置。 */
  private updateDelegate(): void {
    const r = this.record, button = this.delegateButton;
    if (!button || r.type !== "task") return;
    const blocked = isBlocked(r);
    const available = !this.dispatchReceipt && r.outcome === "open" && r.turn.reason !== "working" && r.turn.reason !== "on_hold" && !blocked;
    if (available) button.setAttribute("data-pad-action", "delegate");
    else button.removeAttribute("data-pad-action");
    button.disabled = blocked || !!this.dispatchReceipt;
    if (this.dispatchReceipt) clear(button, icon("check"), t("Delegation submitted to {0}", this.dispatchReceipt.target));
    button.title = blocked ? t("Prerequisites not done: {0}", blockingTitles(r, this.byId).join(t(", "))) : "";
  }

  private parentControl(task: WorkTask): HTMLElement {
    const button = h("button", { type: "button", class: `prop-btn${task.parent ? "" : " placeholder-value"}` }, icon("route"), h("span", {}, task.parent ? this.titleOf(task.parent) : t("None")));
    button.addEventListener("click", () => {
      const candidates = parentCandidates(task, this.allTasks);
      openMenu(button, [{ value: "", label: t("No parent task"), selected: !task.parent },
        ...candidates.map(other => ({ value: other.id, label: other.title, icon: turnIcon(turnGroup(other)), selected: other.id === task.parent }))],
        value => void this.patch({ parent: value || null }, button, value ? t("Parent task set") : t("Parent task cleared")), { filter: true, placeholder: t("Find a task") });
    });
    const parent = task.parent;
    return h("span", { class: "button-row" }, button,
      parent ? h("button", { type: "button", class: "icon-btn", title: t("Open parent task"), "aria-label": t("Open parent task"), onclick: () => this.hooks.navigate("work", parent) }, icon("chevron")) : null);
  }

  private prerequisiteControl(task: WorkTask): HTMLElement {
    const labels: Record<PrerequisiteState, string> = { open: t("Not done"), done: t("Done"), cancelled: t("Cancelled"), deleted: t("Deleted") };
    const chips = task.dependencies.map(id => {
      const state = prerequisiteState(id, this.byId);
      const tone = state === "open" ? " pill-ochre" : state === "done" ? " pill-green" : "";
      const remove = h("button", { type: "button", class: "pill-x", title: t("Remove prerequisite"), "aria-label": t("Remove prerequisite {0}", this.titleOf(id)),
        onclick: () => void this.patch({ dependencies: task.dependencies.filter(value => value !== id) }, remove, t("Prerequisite removed")) }, icon("close"));
      const name = state === "deleted" ? h("span", {}, t("Deleted task"))
        : h("button", { type: "button", class: "pill-link", onclick: () => this.hooks.navigate("work", id) }, this.titleOf(id));
      return h("span", { class: `pill dep-chip${tone}`, title: labels[state] }, statusIcon(state === "deleted" ? "cancelled" : state === "open" ? "blocked" : state), name,
        state === "cancelled" || state === "deleted" ? h("span", { class: "dep-note" }, labels[state]) : null, remove);
    });
    const add = h("button", { type: "button", class: "text-btn" }, icon("plus"), t("Add"));
    add.addEventListener("click", () => {
      const candidates = prerequisiteCandidates(task, this.allTasks);
      if (!candidates.length) { toast(this.allTasks.length ? t("No other task can be a prerequisite") : t("Loading…")); return; }
      openMenu(add, candidates.map(other => ({ value: other.id, label: other.title, icon: turnIcon(turnGroup(other)) })),
        value => void this.patch({ dependencies: [...task.dependencies, value] }, add, t("Prerequisite added")), { filter: true, placeholder: t("Find a task") });
    });
    return h("span", { class: "button-row dep-list" }, ...chips, add);
  }

  private tagControl(record: EditableWork): HTMLElement {
    const known = allTags(this.allTasks).filter(tag => !record.tags.includes(tag));
    const listId = `tags-${record.id}`;
    const input = h("input", { class: "prop-input tag-input", name: "prop-tag", placeholder: t("Add a tag"), autocomplete: "off", list: listId, "aria-label": t("Add a tag") });
    const commit = () => {
      const tag = normalizeTag(input.value);
      input.value = "";
      if (tag && !record.tags.includes(tag)) void this.patch({ tags: [...record.tags, tag] }, input, t("Tag added"));
    };
    input.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Enter" || event.key === ",") { event.preventDefault(); commit(); }
      if (event.key === "Escape") { input.value = ""; input.blur(); }
    });
    input.addEventListener("change", () => { if (known.includes(input.value)) commit(); });
    input.addEventListener("blur", () => { if (normalizeTag(input.value)) commit(); });
    const pills = record.tags.map(tag => {
      const remove = h("button", { type: "button", class: "pill-x", title: t("Remove tag"), "aria-label": t("Remove tag {0}", tag),
        onclick: () => void this.patch({ tags: record.tags.filter(value => value !== tag) }, remove, t("Tag removed")) }, icon("close"));
      return h("span", { class: "pill" }, `#${tag}`, remove);
    });
    return h("span", { class: "button-row tag-list" }, ...pills, input, h("datalist", { id: listId }, ...known.map(tag => h("option", { value: tag }))));
  }

  /** 后续任务与子任务（来自详情的推导字段）。 */
  private renderRelations(): void {
    const input = this.detailInput;
    if (!input) return;
    const item = (id: string) => {
      const task = this.byId.get(id);
      return h("button", { type: "button", class: "run", onclick: () => this.hooks.navigate("work", id) },
        task ? turnIcon(turnGroup(task)) : statusIcon("todo"), h("span", { class: "run-round" }, task?.title ?? id),
        task && isBlocked(task) ? h("span", { class: "muted" }, t("Waiting on {0}", task.blocked_by!.length)) : null,
        h("span", { class: "row-meta" }, icon("chevron")));
    };
    const sections: HTMLElement[] = [];
    if (input.dependents.length) sections.push(h("section", { class: "section" },
      h("div", { class: "section-head" }, h("h3", {}, t("Waiting on this task")), h("span", { class: "count" }, input.dependents.length)),
      h("div", { class: "runs" }, ...input.dependents.map(item))));
    const progress = childProgress(input.children, this.byId);
    const task = input.task;
    const add = this.hooks.newSubtask && task.outcome === "open"
      ? h("button", { type: "button", class: "btn btn-small", onclick: () => this.hooks.newSubtask?.(task.id, task.project) }, icon("plus"), t("New subtask")) : null;
    sections.push(h("section", { class: "section" },
      h("div", { class: "section-head" }, h("h3", {}, t("Subtasks")),
        progress.total ? h("span", { class: "count", title: t("{0} of {1} done", progress.done, progress.total) }, `${progress.done}/${progress.total}`) : null,
        h("div", { class: "detail-actions" }, add)),
      input.children.length ? h("div", { class: "runs" }, ...input.children.map(item)) : h("p", { class: "muted" }, t("No subtasks"))));
    clear(this.relations, ...sections);
  }

  private textInput(key: string, value: string | undefined, placeholder: string, type: "text" | "number" | "textarea" = "text"): HTMLInputElement | HTMLTextAreaElement {
    const attrs = { class: "prop-input", name: `prop-${key}`, placeholder, autocomplete: "off" };
    const input = type === "textarea" ? h("textarea", { ...attrs, rows: 2 }) :
      h("input", { ...attrs, type, ...(type === "number" ? { min: "1", step: "1" } : {}) });
    input.value = key in this.writer.properties ? String(this.writer.properties[key] ?? "") : value ?? "";
    const commit = () => {
      const raw = input.value.trim();
      const next = !raw ? null : type === "number" ? Number(raw) : raw;
      if (type === "number" && next !== null && (!Number.isInteger(next) || (next as number) < 1)) { this.writer.property(key, raw); this.writer.error = {code:"INVALID",message:t(key === "max_concurrent" ? "Enter a positive whole number" : "Enter a whole number of minutes")}; this.saved(); return; }
      this.writer.property(key, next);
      clearTimeout(this.timer); this.timer = setTimeout(() => void this.flush(), 800);
    };
    input.addEventListener("input", event => { commit(); if ((event as InputEvent).isComposing) clearTimeout(this.timer); });
    input.addEventListener("compositionstart", () => clearTimeout(this.timer));
    input.addEventListener("compositionend", commit);
    input.addEventListener("blur", () => { commit(); void this.flush(); });
    input.addEventListener("keydown", event => {
      const key = event as KeyboardEvent;
      if (key.key === "Enter" && !key.isComposing) { event.preventDefault(); input.blur(); }
      if (key.key === "Escape") input.blur();
    });
    return input;
  }

  private dateInput(key: "due" | "deadline", value: string | undefined): HTMLElement {
    const input = h("input", { class: "prop-input", type: "date", name: `prop-${key}` });
    input.value = dateInputValue(value);
    input.addEventListener("change", () => void this.patch({ [key]: isoFromDateInput(input.value) }, input, input.value ? t("Due date set") : t("Due date cleared")));
    const due = dueLabel(value);
    return h("span", { class: "button-row" }, input, due?.overdue && (this.record.type === "task" ? this.record.outcome === "open" : this.record.status !== "done") ? h("span", { class: "pill pill-red" }, t("Overdue")) : null);
  }

  private pickTurn(anchor: HTMLElement): void {
    if (this.record.type !== "task") return;
    openMenu(anchor, turnActions(this.record).map(action => ({ value: action, label: TURN_ACTION_LABELS[action], icon: icon(TURN_ACTION_ICONS[action]) })),
      value => void this.turnAction(value as TurnAction, anchor));
  }

  /** 交回 / 完成 / 取消 / 重新打开。交给外部要先说明在等什么；完成或取消会停掉正在进行的一轮。 */
  private async turnAction(action: TurnAction, control: HTMLElement): Promise<void> {
    if (this.busy || this.record.type !== "task" || !(await this.flush())) return;
    let note: string | undefined;
    if (action === "external") {
      note = await promptDialog({ title: t("What are you waiting for?"), placeholder: t("e.g. a reply from someone, a delivery…"), confirm: t("Continue") });
      if (!note) return;
    }
    if (this.record.turn.reason === "working" && action !== "external" && !(await confirmDialog({ title: t("Stop the running round?"), message: t("An agent is still working on this task. Stop its round and continue?"), confirm: t("Continue"), danger: true }))) return;
    this.setBusy(true); control.classList.add("prop-saving");
    try {
      await this.commit(turnActionCommand(this.record, action, note));
      toast(TURN_ACTION_DONE[action]);
      this.hooks.reload();
    } catch (cause) { this.showFailure(cause); }
    finally { control.classList.remove("prop-saving"); this.setBusy(false); if (this.active) this.renderProps(); }
  }

  private async patch(patch: Record<string, unknown>, control: HTMLElement, done: string): Promise<void> {
    if (this.busy || !(await this.flush())) return;
    const request = workPatchCommand(this.record, patch);
    if (!request) return;
    this.setBusy(true); control.classList.add("prop-saving");
    try {
      await this.commit(request);
      toast(done);
    } catch (cause) {
      this.showFailure(cause);
    } finally {
      control.classList.remove("prop-saving");
      this.setBusy(false);
      if (this.active) this.renderProps();
    }
  }

  private async commit(request: WorkCommandRequest): Promise<void> {
    clear(this.note);
    const result = await this.client.workCommand(request);
    if (result.kind !== "task" && result.kind !== "project") throw new Error("unexpected result");
    this.record = result.kind === "task" ? result.task : result.project;
    this.writer.accept(this.record);
    this.renderMeta();
    this.hooks.changed(this.record);
  }

  private setBusy(value: boolean): void {
    this.busy = value;
    if (!value) {
      if (this.writer.dirty && !this.writer.error) this.timer = setTimeout(() => void this.flush(), 0);
      this.root.dispatchEvent(new Event("lumio-refresh-unblocked", { bubbles: true }));
    }
  }

  private showFailure(cause: unknown): void {
    const conflict = isConflict(cause);
    clear(this.note, failure(conflict ? t("This was changed elsewhere. Your draft is kept.") : errorText(cause)), h("div", { class: "button-row" },
      h("button", { type: "button", class: "btn btn-small", onclick: () => this.exportDraft() }, icon("download"), t("Download draft")),
      h("button", { type: "button", class: "btn btn-small", onclick: async () => {
        if (!conflict) { await this.writer.save(); return; }
        try {
          const latest = this.record.type === "task" ? (await this.client.workTask(this.record.id)).task : await this.client.workProject(this.record.id);
          if (!this.active) return;
          const comparison = h("section", { class: "note-conflict" }, h("h3", {}, t("Latest saved version")), h("strong", {}, latest.title), h("pre", {}, latest.description),
            h("p", {}, t("Merge any changes into your draft below, then resume saving.")),
            h("button", { type: "button", class: "btn", onclick: () => { this.writer.rebase(latest); void this.writer.save(); } }, t("I have merged; resume saving")));
          this.note.append(comparison);
        } catch (error) { this.note.append(failure(errorText(error))); }
      } }, conflict ? t("Compare saved version") : t("Retry same save"))));
  }

  private exportDraft(): void {
    const r = this.record;
    const fields = r.type === "task" ? t("Turn: {0}\nProject: {1}\nWorking directory: {2}\nModel: {3}\nTime limit: {4}", turnText(r), r.project ?? "", r.workdir ?? "", r.model ?? "", r.timeout_minutes ?? "") : t("Status: {0}\nGoal: {1}", r.status, r.goal ?? "");
    const blob = new Blob([t("# {0}\n\n{1}\n\n---\n{2}\n\nUnposted comment:\n{3}", this.title.value, this.writer.description, fields, this.commentDraft?.value ?? "")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    h("a", { href: url, download: `lumio-draft-${r.id}.md` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private renderBody(): void {
    this.disposeBodyReferences?.(); this.disposeBodyReferences = undefined;
    this.bodyDraft = undefined;
    const view = h("div", { class: "body-view markdown", role: "button", tabindex: "0", "aria-label": t("Description"), title: t("Click to edit the description") });
    if (this.writer.description.trim()) view.innerHTML = renderMarkdown(this.writer.description);
    else view.append(h("p", { class: "body-empty" }, t("Add a description: background, approach or definition of done…")));
    view.addEventListener("click", event => {
      if ((event.target as Element).closest("a,button") || !window.getSelection()?.isCollapsed) return;
      this.editBody();
    });
    view.addEventListener("keydown", event => { if (event.target === view && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); this.editBody(); } });
    clear(this.bodyHost, view);
  }

  private editBody(): void {
    if (this.bodyDraft) return;
    const height = this.bodyHost.getBoundingClientRect().height;
    const area = h("textarea", { name: "edit-description", rows: "1", class: "work-description-input", "aria-label": t("Description"), placeholder: t("Add a description: background, approach or definition of done…") });
    // Enter without a layout jump; grow only as the user changes the content.
    area.style.height = `${height}px`;
    area.style.minHeight = `${height}px`;
    area.style.maxHeight = `max(${height}px, 45vh)`;
    area.addEventListener("input", () => { area.style.height = "auto"; area.style.height = `${area.scrollHeight}px`; });
    area.value = this.writer.description; this.bodyDraft = area;
    area.addEventListener("input", event => this.changed((event as InputEvent).isComposing));
    area.addEventListener("compositionstart", () => clearTimeout(this.timer));
    area.addEventListener("compositionend", () => this.changed(false));
    area.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void this.flush(); }
      if (event.key === "Escape") { event.preventDefault(); area.blur(); }
    });
    area.addEventListener("blur", () => {
      if (!this.active || this.bodyDraft !== area) return;
      this.changed(false); void this.flush(); this.renderBody();
    });
    clear(this.bodyHost, h("div", { class: "body-editor work-description-editor" }, area));
    this.disposeBodyReferences = referenceInput(area, this.client, () => this.title.value);
    area.focus({ preventScroll: true }); area.setSelectionRange(area.value.length, area.value.length);
  }

  /** 一轮实际会用的工作目录：任务 → 项目 → ~（ADR 0033）。 */
  private effectiveWorkdir(task: WorkTask): { path: string; inherited: boolean } {
    if (task.workdir) return { path: task.workdir, inherited: false };
    const inherited = this.projects.find(p => p.id === task.project)?.workdir;
    return { path: inherited ?? "~", inherited: Boolean(inherited) };
  }

  // ───────────── 项目里的任务 ─────────────

  private projectTasks(project: WorkProject): HTMLElement {
    const body = h("div", {}, h("p", { class: "muted" }, t("Loading…")));
    // 列表 / 依赖图（ADR 0039，T1-5）：选择保存在本浏览器。
    const VIEW_KEY = "lumio.web.project-task-view";
    let view = (() => { try { return localStorage.getItem(VIEW_KEY) === "graph" ? "graph" : "list"; } catch { return "list"; } })();
    const listBtn = h("button", { type: "button" }, t("List")), graphBtn = h("button", { type: "button" }, t("Dependency graph"));
    let tasks: WorkTask[] | undefined, generation = 0, deferred = false;
    const dispatched = new ConfirmedDispatches();
    const render = () => {
      listBtn.setAttribute("aria-pressed", String(view === "list")); graphBtn.setAttribute("aria-pressed", String(view === "graph"));
      if (!tasks || !this.active) return;
      if (body.querySelector(".is-busy, [data-menu-open]")) { deferred = true; return; }
      deferred = false;
      if (view === "graph") {
        const current = tasks;
        void this.renderProjectGraph(body, current, project.id, () => view === "graph" && tasks === current, dispatched);
        return;
      }
      if (!tasks.length) { clear(body, h("p", { class: "muted" }, t("No tasks in this project yet."))); return; }
      const groups = groupTasksByTurn(tasks, task => dispatched.target(task) ? "agents" : turnGroup(task));
      const materials = tasks.filter(task => task.references.some(ref => ref.module === "knowledge"));
      clear(body, ...groups.map(([group, list]) => h("div", { class: "project-task-group" },
        h("p", { class: "project-task-head" }, turnIcon(group), TURN_GROUP_LABELS[group], h("span", { class: "count" }, list.length)),
        h("div", { class: "runs" }, ...list.map(task => {
          const target = dispatched.target(task);
          const row = h("button", { type: "button", class: "run", "data-pad-row": task.id, onclick: () => this.hooks.navigate("work", task.id) },
            turnIcon(group), h("span", { class: "run-round" }, task.title),
            target ? h("span", { class: "muted" }, t("Delegation submitted to {0}", target)) :
            group === "todo" || group === "done" || group === "cancelled" ? null : group === "blocked" ? h("span", { class: "muted" }, t("Waiting on {0}", task.blocked_by!.length)) : h("span", { class: "muted" }, turnText(task)),
            h("span", { class: "row-meta" }, icon("chevron")));
          let wrapper: HTMLElement = row;
          const delegation = target ? undefined : quickDelegateActions(this.client, task, this.hooks.navigate, {
            dispatched: actualTarget => {
              dispatched.add(task, actualTarget);
              this.hooks.dispatched?.(task, actualTarget);
              const focused = !!document.activeElement && wrapper.contains(document.activeElement);
              render();
              if (deferred) wrapper.hidden = true;
              if (focused) {
                const next = [...body.querySelectorAll<HTMLElement>("[data-pad-row]")].find(item => item.dataset.padRow === task.id && !item.closest("[hidden]"));
                (next ?? listBtn).focus({ preventScroll: true });
              }
            },
            refresh: changed => { if (changed) this.hooks.changed(); return load(); },
            settled: () => { if (deferred) render(); },
          });
          if (delegation) wrapper = h("div", { class: "task-action-row" }, row, delegation.controls, delegation.error);
          return wrapper;
        })))));
      if (materials.length) body.append(h("details", { class: "project-materials" },
        h("summary", {}, t("Sources used by these tasks")),
        ...materials.map(task => h("section", {}, h("h4", {}, task.title), ...task.references.filter(ref => ref.module === "knowledge")
          .map(ref => h("a", { href: lumioLink(ref.id), class: "resource-link", "data-resource": ref.id }, ref.label ?? ref.id))))));
    };
    const load = async () => {
      if (!this.active) return;
      const request = ++generation;
      try {
        const list = await this.client.workTasks({ project: project.id });
        if (!this.active || request !== generation || JSON.stringify(tasks) === JSON.stringify(list)) return;
        dispatched.reconcile(list);
        tasks = list;
        render();
      } catch (cause) {
        if (!this.active || request !== generation) return;
        if (tasks) toast(errorText(cause), "error");
        else clear(body, failure(errorText(cause), load));
      }
    };
    const choose = (next: "list" | "graph") => { view = next; try { localStorage.setItem(VIEW_KEY, next); } catch { /* 只在本次显示 */ } render(); };
    listBtn.addEventListener("click", () => choose("list")); graphBtn.addEventListener("click", () => choose("graph"));
    this.refreshProjectTasks = () => void load();
    body.addEventListener("lumio-refresh-unblocked", () => queueMicrotask(() => { if (deferred) render(); }));
    void load();
    render();
    return h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, t("Tasks")),
      h("div", { class: "detail-actions" }, h("div", { class: "segmented segmented-small", role: "group", "aria-label": t("View mode") }, listBtn, graphBtn))), body);
  }

  /** 项目依赖图：未完成任务自左向右按依赖分层，可开工的高亮；项目外未完成的前置以虚线标出。 */
  private async renderProjectGraph(body: HTMLElement, tasks: WorkTask[], projectId: string, canRender: () => boolean, dispatched: ConfirmedDispatches): Promise<void> {
    const open = tasks.filter(task => task.outcome === "open");
    if (!open.length) { clear(body, h("p", { class: "muted" }, t("No unfinished tasks to draw."))); return; }
    if (open.length > MAX_TASK_NODES) { clear(body, h("p", { class: "muted" }, t("This project has {0} unfinished tasks — too many for a readable graph. Use the list instead.", open.length))); return; }
    // 项目外的前置要标题：需要时才读一次全部任务。
    const needsAll = open.some(task => task.dependencies.some(id => !tasks.some(other => other.id === id)));
    const all = needsAll ? await this.client.workTasks().catch(() => tasks) : tasks;
    if (!this.active || !canRender()) return;
    const projectTitle = (id?: string) => this.projects.find(p => p.id === id)?.title;
    const { nodes, edges } = taskGraph(tasks, all, task => {
      const target = dispatched.target(task);
      const group = target ? "agents" : turnGroup(task), outside = task.project !== projectId;
      const sub = target ? t("Delegation submitted to {0}", target) : group === "blocked" ? t("Waiting on {0}", task.blocked_by!.length) : group === "todo" ? t("Ready to start") : turnText(task);
      return { state: group, sub: outside ? t("{0} · {1}", projectTitle(task.project) ?? t("No project"), sub) : sub };
    });
    const legend = h("div", { class: "graph-legend" },
      h("span", { class: "lg lg-ready" }, t("Ready to start")), h("span", { class: "lg lg-blocked" }, t("Waiting on prerequisites")),
      h("span", { class: "lg lg-agents" }, t("Agents working")), h("span", { class: "lg lg-external" }, t("Prerequisite outside this project")),
      h("span", { class: "graph-hint" }, t("⌘/Ctrl + scroll to zoom · drag to move")));
    const graph = dependencyGraph(nodes, edges, id => this.hooks.navigate("work", id));
    graph.setAttribute("aria-label", t("Dependency graph of {0} unfinished tasks", nodes.length));
    clear(body, h("div", { class: "graph-frame" }, graph), legend,
      edges.length ? null : h("p", { class: "muted" }, t("No dependencies yet. Add prerequisites on a task to see the order here.")));
  }

  // ───────────── 交接计划 ─────────────

  private planButton(task: WorkTask): HTMLButtonElement {
    const working = task.turn.reason === "working";
    return h("button", { type: "button", class: "btn btn-small", disabled: working || task.outcome !== "open",
      title: working ? t("Wait for the current round to finish before changing the plan") : "",
      onclick: () => void this.editPlan() },
      icon(task.plan ? "edit" : "plus"), task.plan ? t("Edit plan") : t("Add a plan"));
  }

  private async editPlan(): Promise<void> {
    if (this.busy || !(await this.flush()) || !this.active || this.root.closest("[hidden]")) return;
    const task = this.record;
    if (task.type !== "task" || task.outcome !== "open" || task.turn.reason === "working") return;
    await openPlanEditor(this.client, task, () => { this.hooks.changed(); this.hooks.reload(); },
      () => this.active && !this.root.closest("[hidden]")).catch(cause => this.showFailure(cause));
  }

  private planSection(task: WorkTask): HTMLElement {
    return h("section", { class: "section" },
      h("div", { class: "section-head" }, h("h3", {}, t("Handoff plan")), h("div", { class: "detail-actions" }, this.planButton(task))),
      planProgress(task));
  }

  async prepareDelete(): Promise<EditableWork | undefined> {
    if (!this.busy && await this.flush() && this.active) return this.writer.base;
  }

  // ───────────── 委派 ─────────────

  private async dispatch(): Promise<void> {
    if (this.record.type !== "task" || this.busy || this.dispatchReceipt) return;
    if (!(await this.flush())) return;
    const task = this.record;
    if (task.outcome !== "open") { toast(t("Reopen the task before delegating it."), "error"); return; }
    if (task.turn.reason === "working") { toast(t("{0} is still working on this task.", task.turn.parallel ? task.turn.parallel.map(branch => branch.agent).join(t(", ")) : task.turn.holder), "error"); return; }
    if (task.turn.reason === "on_hold") { toast(t("This task is on hold. Choose “I'll handle it” first."), "error"); return; }
    if (isBlocked(task)) { toast(t("Prerequisites not done: {0}", blockingTitles(task, this.byId).join(t(", "))), "error"); return; }
    const run = task.plan;
    const stage = run && run.stage !== "end" ? run.plan.stages.find(value => value.id === run.stage) : undefined;
    if (run && stage?.kind !== "agent") { this.planStop(task, run.stage); return; }
    this.setBusy(true);
    try {
      const [runtimes, activityCaps] = await Promise.all([this.client.runtimes(), this.client.jobActivityCapabilities().catch(() => undefined)]);
      const targets = engineTargets(runtimes);
      if (!this.active || this.root.closest("[hidden]")) return;
      const fixed = stage?.kind === "agent" ? stage.agent : undefined;
      const options = fixed ? [[fixed, targets.find(x => x.target === fixed)?.label ?? fixed] as [string, string]] : targets.map(x => [x.target, x.label] as [string, string]);
      const suggested = task.next_target?.target;
      const preferred = fixed ?? (suggested && targets.some(x => x.target === suggested) ? suggested : targets.find(x => x.online)?.target) ?? "";
      const target = select("dispatch-target", fixed ? options : [["", t("Choose a runtime and engine")], ...options], preferred);
      target.required = true; target.disabled = !!fixed;
      const workdir = this.effectiveWorkdir(task);
      const interactive = h("input", { type: "checkbox", name: "dispatch-interactive" });
      const fixedInteractive = stage?.kind === "agent" && stage.interaction === "interactive";
      let preferInteractive = true;
      const connection = select("dispatch-connection", [], "");
      const connectionField = field(t("Codex connection"), connection);
      let choices: ReadonlyArray<{ id: string; name: string }> = [];
      const selectedConnection = () => !interactive.checked ? undefined : choices.length === 1 ? choices[0]?.id : connection.value || undefined;
      const interactionHint = h("p", { class: "muted" });
      const permissions = h("dl", { class: "permission-facts", "aria-live": "polite" });
      const roundPolicy = roundPermissionBase(task);
      const interactionSettings = h("button", { type: "button", class: "btn btn-quiet btn-small", hidden: true }, t("View task execution in AI settings"));
      const updateConnectionField = () => {
        connectionField.hidden = !interactive.checked || choices.length < 2;
        connection.disabled = connectionField.hidden;
        connection.required = !connectionField.hidden;
      };
      const refreshInteraction = () => {
        const [engine, name] = target.value.split("@");
        const runtime = runtimes.find(value => value.registration.name === name);
        const registered = runtime?.registration.engines.find(value => value.name === engine);
        const reported = activityCaps?.find(value => value.runtime === runtime?.actor);
        const cap = reported?.engines.find(value => value.engine === engine && value.version === registered?.version);
        choices = cap?.account_reuse ? reported?.codex_connections ?? [] : [];
        const selected = connection.value;
        clear(connection, h("option", { value: "" }, t("Choose an existing Codex connection")),
          ...choices.map(choice => h("option", { value: choice.id }, choice.name)));
        connection.value = choices.some(choice => choice.id === selected) ? selected : "";
        const fullAccess = roundPolicy.permissions.access === "full";
        const state = runtime && registered ? jobInteractionStatus(runtime.online && (reported?.online ?? true), cap, choices.length) : undefined;
        const choice = jobInteractionChoice({ available: state === "Live questions and approvals enabled", required: fixedInteractive,
          fullAccess, workdir: workdir.path, preferInteractive });
        interactive.disabled = choice.disabled;
        interactive.checked = choice.checked;
        const authHint = choices.length === 1 ? t("Uses your existing Codex connection {0}", choices[0]!.name)
          : choices.length === 0 ? t("Uses the runtime’s API key") : undefined;
        interactionHint.textContent = !target.value ? t("Choose a runtime and engine")
          : fullAccess ? t("Live questions and approvals require a sandboxed plan step")
          : choice.needsProjectDirectory ? t("Set a project working directory to allow questions and approvals")
          : choice.selectable ? (interactive.checked && authHint ? authHint : t("OS sandbox"))
          : !activityCaps ? t("Could not load runtime capabilities")
          : t(state ?? "Runtime has not reported interaction support");
        updateConnectionField();
        interactionSettings.hidden = !target.value || choice.selectable || fullAccess || choice.needsProjectDirectory;
        const policy = roundPolicy.permissions;
        const unsupported = runtime && !runtime.registration.features?.includes("stage_permissions")
          && (policy.access === "read" || policy.access === "full" || policy.git || policy.secrets?.length);
        clear(permissions, ...(target.value ? [
          permissionFact(t("Round permissions"), unsupported ? t("This runtime does not support the configured permissions")
            : roundPermissionsText(policy, interactive.checked ? cap?.sandbox : registered?.sandbox)),
          permissionFact(t("Authorization source"), roundPolicy.source),
        ] : []));
      };
      target.addEventListener("change", refreshInteraction);
      interactive.addEventListener("change", () => { preferInteractive = interactive.checked; refreshInteraction(); });
      refreshInteraction();
      const formId = `dispatch-${newRequestId()}`, error = h("div", { role: "alert" });
      const form = h("form", { id: formId, class: "form-stack" },
        h("p", {}, ...tParts("“{0}” will be handed to the runtime as currently saved.", h("strong", {}, task.title))),
        field(t("Target"), target, fixed ? t("Set by the plan step “{0}”.", stage!.id) : undefined),
        h("label", { class: "check-field" }, interactive, t("Allow questions and approvals during this round")),
        interactionHint, connectionField, interactionSettings, permissions,
        h("dl", { class: "meta-grid" }, h("div", {}, h("dt", {}, t("Working directory")), h("dd", {}, workdir.inherited ? t("{0} (from project)", workdir.path) : workdir.path)), h("div", {}, h("dt", {}, t("Time limit")), h("dd", {}, t("{0} min", task.timeout_minutes ?? 120)))),
        !targets.length && !fixed && h("div", { class: "notice" }, icon("alert"), h("span", {}, t("No device with a registered engine yet. Run lumio runtime add in a terminal to connect one."))),
        error);
      const submit = h("button", { type: "submit", form: formId, class: "btn btn-primary", disabled: !targets.length && !fixed }, icon("play"), t("Confirm"));
      const dialog = openDialog(t("Delegate a new round"), form, [submit]);
      interactionSettings.addEventListener("click", () => { dialog.close(); this.hooks.navigate("settings", "ai"); });
      let pending = false, requestId = newRequestId(), previousTarget = "";
      form.addEventListener("submit", async event => {
        event.preventDefault();
        if (pending) return;
        const selected = selectedConnection();
        const selection = JSON.stringify([target.value, interactive.checked, selected]);
        if (previousTarget && previousTarget !== selection) requestId = newRequestId();
        previousTarget = selection; pending = true; submit.disabled = true;
        clear(submit, h("span", { class: "spinner", "aria-hidden": "true" }), t("Delegating…"));
        try {
          const result = await this.client.workCommand(dispatchCommand(task, target.value, requestId, interactive.checked, selected));
          if (result.kind === "job") {
            const actualTarget = result.target ?? target.value;
            this.dispatchReceipt = { target: actualTarget, job: result.job.spec.id, revision: task.revision };
            this.hooks.dispatched?.(task, actualTarget);
            dispatchToast(actualTarget, () => this.hooks.navigate("execution", result.job.spec.id, "from-dispatch-toast"));
            if (this.active) this.renderProps();
          } else if (result.kind === "proposal") toast(t("Waiting for your approval"));
          dialog.close();
          if (this.active) { this.hooks.changed(); this.hooks.reload(); }
        } catch (cause) {
          clear(error, failure(t("{0} Check the runs to see whether it was dispatched.", errorText(cause))));
          submit.disabled = false; pending = false;
          clear(submit, icon("play"), t("Confirm"));
        }
      });
    } catch (cause) { if (this.active) this.showFailure(cause); }
    finally { this.setBusy(false); }
  }

  /** 计划停在检查点或已经走完：委派按钮改为「继续」或说明。 */
  private planStop(task: WorkTask, stage: string): void {
    const step = task.plan?.plan.stages.find(value => value.id === stage);
    const error = h("div", { role: "alert" });
    const end = stage === "end";
    const body = h("div", { class: "form-stack" },
      h("p", {}, end ? t("The plan is finished. Edit the plan to run more steps, or remove it to delegate freely.") : t("The plan is waiting at a checkpoint: {0}", stageLabel(step, stage))), error);
    const go = h("button", { type: "button", class: "btn btn-primary", disabled: end }, icon("play"), t("Continue"));
    const dialog = openDialog(t("Delegate a new round"), body, end ? [] : [go]);
    go.addEventListener("click", async () => {
      go.disabled = true;
      try {
        await this.client.workCommand(checkpointCommand(task.id, stage, "continue"));
        dialog.close(); toast(t("Continuing with the next step."));
        if (this.active) { this.hooks.changed(); this.hooks.reload(); }
      } catch (cause) { clear(error, failure(errorText(cause))); go.disabled = false; }
    });
  }

  // ───────────── 时间线：讨论、轮次、交接 ─────────────

  private timeline(input: WorkTaskDetail): HTMLElement {
    const names = new Map<string, string>();
    const who = (id: string, el: HTMLElement) => { el.textContent = names.get(id) ?? ""; void actorName(this.client, id).then(name => { if (name) { names.set(id, name); el.textContent = name; } }); };
    const comment = (value: { author: string; body: string; created: string }) => {
      const body = h("div", { class: "markdown" });
      body.innerHTML = renderMarkdown(value.body);
      const author = h("span", { class: "comment-author" });
      who(value.author, author);
      // 很长的消息（通常是 agent 的汇报）先收起，时间线保持可扫读；需要你处理的那份汇报已在顶部完整显示。
      const long = value.body.length > LONG_COMMENT_CHARS || value.body.split("\n").length > LONG_COMMENT_LINES;
      let more: HTMLButtonElement | null = null;
      if (long) {
        body.classList.add("is-clamped");
        more = h("button", { type: "button", class: "text-btn comment-more", "aria-expanded": "false" }, t("Show all"));
        more.addEventListener("click", () => {
          const open = body.classList.toggle("is-clamped") === false;
          more!.setAttribute("aria-expanded", String(open));
          more!.textContent = open ? t("Show less") : t("Show all");
        });
      }
      return h("article", { class: "comment" }, h("span", { class: "comment-avatar", "aria-hidden": "true" }, icon("user")),
        h("div", { class: "comment-content" }, h("p", { class: "comment-meta", title: formatTime(value.created) }, author, " ", ago(value.created)), body, more));
    };
    const event = (glyph: string, text: string, at: string, job?: string, by?: string) => {
      const actor = h("span", { class: "tl-by" });
      if (by) who(by, actor);
      return h("div", { class: "tl-event" }, h("span", { class: "tl-icon", "aria-hidden": "true" }, icon(glyph)),
        h("span", { class: "tl-text" }, text, by ? h("span", { class: "tl-sep" }, " · ") : null, actor),
        job ? h("button", { type: "button", class: "text-btn tl-run", onclick: () => this.hooks.navigate("execution", job) }, t("View run")) : null,
        h("span", { class: "tl-time", title: formatTime(at) }, ago(at)));
    };
    const items: Array<{ at: string; order: number; node: () => HTMLElement }> = [];
    const plan = input.task.plan?.plan;
    input.turns.forEach((change, index) => {
      if (index === 0 && JSON.stringify(change.from) === JSON.stringify(change.to) && change.outcome !== "done" && change.outcome !== "cancelled") return;
      const [glyph, text] = describeTurn(change, plan);
      items.push({ at: change.at, order: 1, node: () => event(glyph, text, change.at, change.to.reason === "working" ? change.to.job : undefined, change.by) });
    });
    const delegated = new Set(input.turns.map(change => change.to.job).filter(Boolean));
    for (const run of input.executions) {
      if (!delegated.has(run.job)) items.push({ at: run.created, order: 1, node: () => event("play", t("Round {0} started", run.round), run.created, run.job) });
    }
    for (const value of input.comments) items.push({ at: value.created, order: 0, node: () => comment(value) });
    items.sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order);

    const list = h("div", { class: "timeline" }, ...items.map(item => item.node()));
    this.messageNav = new MessageRail(this.root, list, ".comment", t("Jump to a message"), (index, excerpt) => t("Message {0}: {1}", index + 1, excerpt));
    this.root.after(this.messageNav.element);
    const count = h("span", { class: "count" }, input.comments.length || "");
    const text = autosize(h("textarea", { name: "comment", rows: "1", placeholder: t("Add thoughts, feedback, or questions for the next round…"), "aria-label": t("Discussion") }));
    this.commentDraft = text;
    this.disposeReferences = referenceInput(text, this.client, () => this.title.value);
    const captureComment = textDraft(text, `comment:${input.task.id}`);
    const error = h("div", { role: "alert" });
    const submit = h("button", { type: "submit", class: "btn btn-primary btn-small" }, t("Comment"));
    // 评论并交给 agent 继续：评论与委派在同一事务（ADR 0030）；继续的是计划当前步骤或上一轮的 agent。
    const next = continueTarget(input);
    let attentionKind: WorkAttention["kind"] | undefined;
    const onward = next ? h("button", { type: "button", class: "btn btn-small discussion-onward", "data-pad-action": "continue" }) : null;
    if (onward && next) {
      const setOnwardLabel = (glyph: string, full: string, short: string) => {
        onward.title = full;
        onward.setAttribute("aria-label", full);
        clear(onward, icon(glyph), h("span", { class: "full-label" }, full), h("span", { class: "compact-label" }, short));
      };
      setOnwardLabel("play", t("Comment and continue with {0}", next), t("Post & continue"));
      // 「需要你处理」时这里就是回答 / 意见 / 带修改重试的地方：主按钮换成「交给 … 继续」。
      this.applyAttention = (kind, docked) => {
        if (!docked) return;
        attentionKind = kind;
        onward.classList.add("btn-primary"); submit.classList.remove("btn-primary");
        setOnwardLabel(kind === "failed" ? "refresh" : "play", kind === "question" ? t("Answer and continue with {0}", next)
          : kind === "failed" ? t("Retry with {0}", next) : t("Send feedback to {0} and continue", next),
          kind === "failed" ? t("Retry") : t("Reply & continue"));
        text.placeholder = kind === "question" ? t("Your answer for {0}…", next) : kind === "failed" ? t("What should change this time?") : t("What should {0} change in the next round?", next);
      };
      this.reply = kind => { this.applyAttention(kind, true); text.focus(); };
    }
    const form = h("form", { class: "composer", "data-pad-input": "discussion" }, text, h("div", { class: "composer-foot" }, speechButton(text), onward, submit));
    text.addEventListener("keydown", event => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); form.requestSubmit(); } });
    let requestId = newRequestId(), previous = "";
    onward?.addEventListener("click", async () => {
      if (this.busy || !text.value.trim()) { text.focus(); return; }
      if (this.record.type !== "task" || !(await this.flush())) return;
      this.setBusy(true); onward.disabled = submit.disabled = true; clear(error);
      if (previous && previous !== `continue\n${text.value}`) requestId = newRequestId();
      previous = `continue\n${text.value}`;
      try {
        await this.client.workCommand(answerCommand(this.record, undefined, text.value, requestId));
        if (attentionKind) observeAction(form, `decision-${attentionKind}`, "succeeded");
        text.value = ""; captureComment(); this.commentDraft = undefined;
        dispatchToast(next!);
        this.hooks.changed(); this.hooks.reload();
      } catch (cause) {
        clear(error, failure(t("{0} Your input is kept; refresh to check whether it was posted.", errorText(cause))));
      } finally { this.setBusy(false); onward.disabled = submit.disabled = false; }
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (this.busy || !text.value.trim()) return;
      this.setBusy(true); submit.disabled = true; clear(error);
      if (previous && previous !== text.value) requestId = newRequestId();
      previous = text.value;
      try {
        const result = await this.client.workCommand(commentCommand(input.task.id, text.value, requestId));
        if (result.kind !== "comment") throw new Error("unexpected result");
        list.append(comment(result.comment));
        count.textContent = String(Number(count.textContent || 0) + 1);
        text.value = ""; text.dispatchEvent(new Event("input"));
        requestId = newRequestId(); previous = "";
      } catch (cause) {
        clear(error, failure(t("{0} Your input is kept; refresh to check whether it was posted.", errorText(cause))));
      } finally { this.setBusy(false); submit.disabled = false; }
    });
    this.dock.hidden = false;
    this.dock.append(form, error);
    return h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, t("Activity")), count), list);
  }
}

/** 超过这个长度或行数的讨论消息在时间线里先收起。 */
const LONG_COMMENT_CHARS = 1200;
const LONG_COMMENT_LINES = 18;

/** 一条交接记录的说明（时间线用）。 */
export function describeTurn(change: WorkTaskDetail["turns"][number], plan?: { stages: Array<{ id: string; kind: string; prompt?: string }> }): [string, string] {
  if (change.outcome === "done") return ["check", t("Marked done")];
  if (change.outcome === "cancelled") return ["close", t("Cancelled")];
  if (change.outcome === "open") return ["refresh", t("Reopened")];
  const to = change.to, from = change.from;
  const stage = to.stage ? plan?.stages.find(value => value.id === to.stage) : undefined;
  if (to.parallel) return ["play", t("Running in parallel: {0}", to.parallel.map(branch => t("{0} (step {1}, round {2})", branch.agent, branch.stage, branch.round)).join(t(", ")))];
  if (to.reason === "working") return ["play", to.stage ? t("Delegated to {0} (round {1}, step {2})", to.holder, to.round ?? "?", to.stage) : t("Delegated to {0} (round {1})", to.holder, to.round ?? "?")];
  if (to.holder === "external") return ["clock", to.note ? t("Waiting on others: {0}", to.note) : t("Waiting on others")];
  if (to.reason === "idle") return ["check", t("Delivered · ready to continue")];
  if (to.holder === "nobody") return ["pause", t("Put on hold")];
  const agent = workingAgent(from, to.stage);
  switch (to.reason) {
    case "answer": return ["help", agent ? t("{0} asked a question", agent) : t("Waiting for your answer")];
    case "failed": return ["alert", to.note ? t("Round failed: {0}", to.note) : t("Round failed")];
    case "review":
      if (stage?.kind === "checkpoint") return ["flag", t("Checkpoint: {0}", stage.prompt ?? to.stage)];
      if (to.stage === "end") return ["check", t("Plan finished · your turn to review")];
      return ["check", to.note ? t("Your turn to review: {0}", to.note) : agent ? t("{0} delivered · your turn to review", agent) : t("Your turn to review")];
    default: return ["user", agent ? t("Round cancelled · back to you") : t("Your turn · {0}", reasonLabel(to.reason))];
  }
}

let actorNames: Promise<Map<string, string>> | undefined;
/** 身份 ID → 名称（只读一次；失败时下次再试）。 */
function actorName(client: Client, id: string): Promise<string | undefined> {
  actorNames ??= client.actors().then(list => new Map(list.map(actor => [actor.id, actor.name.startsWith("work-system-") ? "Lumio" : actor.name])), () => { actorNames = undefined; return new Map<string, string>(); });
  return actorNames.then(map => map.get(id));
}

/** 「评论并继续」交给谁：计划当前的 agent 步骤，否则最近一轮的 agent；不能继续时返回 undefined。 */
export function continueTarget(input: WorkTaskDetail): string | undefined {
  const task = input.task;
  if (task.outcome !== "open" || task.turn.reason === "working" || task.turn.reason === "on_hold") return undefined;
  if (task.plan) {
    const stage = task.plan.stage === "end" ? undefined : task.plan.plan.stages.find(value => value.id === task.plan!.stage);
    return stage?.kind === "agent" ? stage.agent : undefined;
  }
  const last = input.turns.filter(change => change.to.reason === "working").at(-1)?.to;
  return last ? workingAgent(last, task.turn.stage) : undefined;
}
