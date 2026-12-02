import { isProjectDeployment, projectDeploymentCard } from "../project-operation-controls.ts";
/**
 * 今日：先是需要你处理的事（轮到你回答 / 验收 / 处理失败、待批准），再是你的待办，
 * 然后是 agent 在做的和在等外部的（ADR 0032）；旁边是 agent 动态与项目进度。
 * 各区块独立加载失败；不在这里放统计大字。
 */
import type { ExecutionOverview, ExecutionOverviewItem, JobAttention, Notice, Proposal, WorkAttention, WorkProject, WorkTask } from "@lumio/schema";
import { openResource } from "../resources.ts";
import { noticePreview, noticeTitle } from "../workbench-assist.ts";
import { errorText, type Client, type HubExtras } from "../api.ts";
import { attentionCard } from "../attention-card.ts";
import { formatTime, newRequestId } from "../commands.ts";
import { ConfirmedDispatches, quickDelegateActions } from "../delegate.ts";
import { clear, failure, h, icon, loading, select, statusIcon, toast } from "../dom.ts";
import { ago, dueLabel } from "../format.ts";
import { JOB_LABELS } from "../labels.ts";
import type { Navigate } from "../navigation.ts";
import { taskTurnMenu } from "../turn-menu.ts";
import { locale, t } from "../i18n.ts";
import { isBlocked, turnGroup, turnIcon, turnText } from "../turn.ts";
import { isWorkProposal, proposalCard } from "../proposal-card.ts";
import { jobActivityBadge } from "../job-activity.ts";
import { personalSchedule } from "./personal.ts";
import { LiveData, settled, settleRead, type AttentionSnapshot, type LiveSnapshot, type LiveSource } from "../live-data.ts";

type Personal = Awaited<ReturnType<NonNullable<HubExtras["personalView"]>>>;
const WORK_SOURCES = ["tasks", "attention", "execution", "proposals", "jobAttention", "notices"] as const;

type Region = "header" | "tasks" | "needs" | "notices" | "personal" | "activity" | "projects";

const LIVE = ["queued", "assigned", "running"];
const NOTICE_READ_BATCH = 100;


function overviewTitle(run: ExecutionOverviewItem, tasks: WorkTask[]): string {
  if (run.task) return tasks.find(task => task.id === run.task)?.title ?? t("Task round {0}", run.round ?? "");
  if (run.routine) return t("Routine");
  return run.engine ? t("{0} run", run.engine) : run.label || t("Command");
}

export class OverviewPane {
  private body = h("div", { class: "today-inner" });
  private generation = 0;
  private active = true;
  private regions = new Map<Region, { element: HTMLElement; signature?: string }>();
  private deferred = new Map<Region, () => void>();
  private readonly release = () => queueMicrotask(() => {
    if (this.active) for (const draw of [...this.deferred.values()]) draw();
  });
  private readonly observer = new MutationObserver(this.release);
  private readonly dispatched = new ConfirmedDispatches();
  private taskSnapshot?: LiveSnapshot["tasks"];
  private decisionSnapshot?: { snapshot: AttentionSnapshot; tasks: LiveSnapshot["tasks"] };
  private completedDecisions = new Set<string>();
  private notices: Notice[] = [];
  private readNoticeIds = new Set<string>();
  private pendingNoticeIds = new Set<string>();
  private projectData: WorkProject[] = [];
  private projectRequest?: Promise<PromiseSettledResult<WorkProject[]>>;
  private projectRead?: ReturnType<LiveData["read"]>;
  private personalRequest?: Promise<Personal>;
  /** 「需要你处理」里展开了完整汇报的卡片（按轮次），刷新后保持展开。 */
  private decisionFilter = "";
  private expanded = new Set<string>();
  private live: LiveData;
  private markingAllRead = false;

  constructor(owner: HTMLElement, private client: Client, private hub: HubExtras, private navigate: Navigate, private name: string, private changed: (sources?: readonly LiveSource[]) => void = () => {}, live?: LiveData) {
    this.live = live ?? new LiveData(client, hub);
    owner.append(h("div", { class: "today" }, this.body));
    const group = (key: Region, ...children: HTMLElement[]) => {
      const element = h("div", { class: "today-group" }, ...children);
      this.regions.set(key, { element });
      return element;
    };
    clear(this.body, group("header"),
      h("div", { class: "today-grid" },
        h("div", { class: "today-col" }, group("needs"), group("tasks", loading(t("Gathering today's work…"))), group("notices")),
        h("div", { class: "today-col today-side" }, group("personal"), group("activity"), this.ask(), group("projects"))));
    this.body.addEventListener("focusout", this.release);
    this.body.addEventListener("input", this.release);
    this.body.addEventListener("lumio-refresh-unblocked", this.release);
    this.observer.observe(this.body, { subtree: true, attributes: true, attributeFilter: ["class", "data-menu-open", "aria-busy"] });
    void this.load();
  }
  dispose(): void { this.active = false; this.generation++; this.observer.disconnect(); this.deferred.clear(); }
  liveRefresh(): void { void this.load(2000); }

  async refreshPersonal(afterWrite = false): Promise<void> {
    if (!this.active || this.personalRequest && !afterWrite) return;
    const request = this.personalRequest = Promise.resolve(this.hub.personalView?.()).catch(() => undefined);
    const value = await request;
    if (!this.active || this.personalRequest !== request) return;
    this.personalRequest = undefined;
    if (value) this.draw("personal", [value.events, value.todos, value.sync_ok, value.timezone, new Date().toDateString()], () => [this.personal(value)]);
  }

  private header(): HTMLElement {
    const now = new Date();
    const date = new Intl.DateTimeFormat(locale(), { month: "long", day: "numeric", weekday: "long" }).format(now);
    return h("header", { class: "today-head" },
      h("div", { class: "today-head-text" },
        h("h1", { class: "today-title", tabindex: "-1" }, t("Today")),
        h("time", { class: "today-date", datetime: new Intl.DateTimeFormat("sv-SE", { dateStyle: "short" }).format(now) }, date)),
      h("div", { class: "today-actions" },
        h("button", { type: "button", class: "btn btn-small", title: t("Save source"), "aria-label": t("Save source"), onclick: () => this.navigate("inbox", undefined, "capture") }, icon("inbox"), h("span", {}, t("Save source"))),
        h("button", { type: "button", class: "btn btn-primary", "aria-label": t("New task"), onclick: () => this.navigate("work", undefined, "new") },
          icon("plus"), h("span", {}, t("New task"))),
        h("button", { type: "button", class: "avatar-btn mobile-flex", title: t("Settings"), "aria-label": t("Settings"), onclick: () => this.navigate("settings") },
          this.name.slice(0, 1).toUpperCase())));
  }

  /** Each section owns its DOM. A late response must not replace another section's input, focus or expanded cards. */
  private draw(key: Region, data: unknown, render: () => (HTMLElement | null)[]): void {
    const region = this.regions.get(key)!;
    const signature = JSON.stringify(data);
    const apply = () => {
      this.deferred.delete(key);
      if (region.signature === signature) return;
      const focused = document.activeElement as HTMLElement | null;
      const ownsFocus = !!focused && region.element.contains(focused);
      const editing = ownsFocus && focused.matches?.("input, textarea, select, [contenteditable=true]");
      const hasDraft = [...region.element.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, input:not([type="checkbox"], [type="radio"], [type="hidden"])')].some(field => field.value.trim());
      if (editing || hasDraft || region.element.querySelector(".is-busy, [data-menu-open], [aria-busy=true]")) {
        this.deferred.set(key, apply);
        return;
      }
      const controls = ownsFocus ? Array.from(region.element.querySelectorAll<HTMLButtonElement>("button")) : [];
      const row = focused?.closest?.<HTMLElement>("[data-pad-row]")?.dataset.padRow ??
        focused?.closest?.<HTMLElement>(".task-action-row")?.querySelector<HTMLElement>("[data-pad-row]")?.dataset.padRow;
      const index = controls.indexOf(focused as HTMLButtonElement);
      clear(region.element, ...render());
      region.signature = signature;
      if (ownsFocus) {
        const buttons = Array.from(region.element.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const next = buttons.find(button => row && button.dataset.padRow === row) ??
          buttons[Math.min(Math.max(index, 0), buttons.length - 1)] ?? this.body.querySelector<HTMLElement>(".today-title");
        next?.focus({ preventScroll: true });
      }
    };
    apply();
  }

  private async load(maxAge = 0, workOnly = false): Promise<void> {
    const generation = ++this.generation;
    const read = this.live.read(maxAge);
    const current = () => this.active && generation === this.generation && this.live.isCurrent(read);
    this.draw("header", new Date().toDateString(), () => [this.header()]);
    const projects = workOnly ? Promise.resolve({ status: "fulfilled", value: this.projectData } as const)
      : this.projectRequest ??= settleRead(this.client.workProjects()).finally(() => { this.projectRequest = undefined; });
    if (!workOnly) {
      this.projectRead = read;
      void this.refreshPersonal();
    }
    let tasks: LiveSnapshot["tasks"] | undefined;
    let execution: LiveSnapshot["execution"] | undefined;
    await Promise.all([
      read.tasks.then(result => {
        if (!current()) return;
        tasks = result;
        if (result.status === "fulfilled") this.dispatched.reconcile(result.value);
        if (result.status === "fulfilled" || this.taskSnapshot?.status !== "fulfilled") this.taskSnapshot = result;
        this.renderTasks(this.taskSnapshot, this.projectData);
        if (execution) this.renderActivity(execution, settled(tasks) ?? []);
      }),
      read.execution.then(result => {
        if (!current()) return;
        execution = result;
        this.renderActivity(result, tasks ? settled(tasks) ?? [] : []);
      }),
      Promise.all([read.attention, read.tasks]).then(([result, tasks]) => {
        if (current()) {
          const { attention, proposals } = result;
          if (attention.status === "fulfilled") {
            const present = new Set((attention.value ?? []).map(round => this.decisionId(round)));
            for (const id of this.completedDecisions) if (id.startsWith("[") && !present.has(id)) this.completedDecisions.delete(id);
          }
          if (proposals.status === "fulfilled") {
            const present = new Set(proposals.value.map(proposal => proposal.id));
            for (const id of this.completedDecisions) if (id.startsWith("prop_") && !present.has(id)) this.completedDecisions.delete(id);
          }
          this.decisionSnapshot = { snapshot: result, tasks };
          this.renderAttention(result, tasks);
        }
      }),
      read.notices.then(notices => {
        if (current() && this.live.isCurrent(read) && notices.status === "fulfilled") this.applyNotices(notices.value);
      }),
      Promise.all([projects, read.tasks]).then(([result, tasks]) => {
        if (!this.active || (workOnly ? !current() : this.projectRead !== read)) return;
        const projectData = settled(result) ?? this.projectData;
        const currentTasks = this.taskSnapshot ?? tasks;
        if (projectData.length !== this.projectData.length || projectData.some((project, i) =>
          project.id !== this.projectData[i]?.id || project.title !== this.projectData[i]?.title)) {
          this.renderTasks(currentTasks, projectData);
        }
        this.projectData = projectData;
        const taskData = settled(currentTasks) ?? [];
        this.draw("projects", [result, taskData.map(task => [task.project, task.outcome])], () => [
          this.section("projects", t("Projects"), projectData.filter(p => p.status !== "done").length, () => this.navigate("work", "projects"),
            result.status === "rejected" ? failure(errorText(result.reason)) : this.projects(projectData, taskData)),
        ]);
      }),
    ]);
  }

  private renderTasks(tasks: LiveSnapshot["tasks"], projectData: WorkProject[]): void {
    const taskData = settled(tasks);
    const now = new Date();
    const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    const mine = taskData?.filter(task => turnGroup(task) === "todo" && !this.dispatched.target(task)) ?? [];
    const dueSoon = (task: WorkTask) => !!task.due && new Date(task.due).getTime() < endOfToday;
    // 今天：今天到期或已逾期的待办；没有的话，最近交回给你的排在前面。
    const focus = mine.filter(dueSoon).sort(byFocus);
    const next = mine.filter(task => !focus.includes(task)).sort(byDue);
    this.draw("tasks", [tasks, mine.map(task => task.id), projectData.map(project => [project.id, project.title]), now.toDateString()], () => [
      focus.length || tasks.status === "rejected" ? this.section("due", t("Due or overdue"), focus.length, () => this.navigate("work", "tasks"),
        tasks.status === "rejected" ? failure(errorText(tasks.reason)) : this.taskList(focus, projectData, "")) : null,
      tasks.status === "fulfilled" && (next.length || !focus.length) ? this.section("todo", t("Ready to start"), next.length, () => this.navigate("work", "tasks"), this.taskList(next.slice(0, 6), projectData, t("Your to-do list is clear."))) : null,
    ]);
  }

  private renderAttention(snapshot: AttentionSnapshot, tasks: LiveSnapshot["tasks"]): void {
    const { execution, proposals, attention, jobAttention } = snapshot;
    const taskData = settled(tasks);
    const overview = settled(execution);
    const standalone = overview?.standalone_attention;
    const issue = [execution, proposals, attention, jobAttention, tasks].find(result => result.status === "rejected");
    const visible = visibleDecisions(snapshot, taskData);
    const { liveRequests } = visible;
    const approvals = visible.approvals.filter(proposal => !this.completedDecisions.has(proposal.id));
    const rounds = visible.rounds.filter(round => !this.completedDecisions.has(this.decisionId(round)));
    const visibleNow = { approvals, rounds, liveRequests };
    const requestTitles = liveRequests.map(request => taskData?.find(task => task.id === request.task)?.title);
    this.draw("needs", [visibleNow, standalone, requestTitles, issue && errorText(issue.reason)], () => [
      this.needsYou(approvals, standalone, issue?.reason, taskData ?? [], rounds, liveRequests),
    ]);
  }

  private renderActivity(execution: LiveSnapshot["execution"], tasks: WorkTask[]): void {
    const overview = settled(execution);
    const activity = overview?.activity ?? [];
    this.draw("activity", [execution.status, overview?.activity_live_count, activity, activity.map(job => overviewTitle(job, tasks))], () => [
      this.section("runs", t("Agent activity"), overview?.activity_live_count ?? 0, () => this.navigate("execution"),
        execution.status === "rejected" ? failure(errorText(execution.reason)) : this.runs(activity.slice(0, 1), tasks)),
    ]);
  }

  private personal(personal: Personal): HTMLElement | null {
    if (!personal) return null;
    const personalToday = new Intl.DateTimeFormat("sv-SE", { timeZone: personal.timezone, dateStyle: "short" }).format(new Date());
    const dateOf = (value: string, zone: string) =>
      new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short" }).format(new Date(value));
    const personalEvents = personal.events.filter(({ schedule }) => schedule.kind === "all_day"
      ? schedule.start <= personalToday && personalToday < schedule.end
      : dateOf(schedule.start, personal.timezone) <= personalToday && personalToday <= dateOf(new Date(Date.parse(schedule.end) - 1).toISOString(), personal.timezone));
    const personalTodos = personal.todos.filter(todo => todo.status === "open" && todo.due &&
      (todo.due.kind === "date" ? todo.due.date : dateOf(todo.due.at, personal.timezone)) <= personalToday);
    return this.section("personal", t("Personal"), personalEvents.length + personalTodos.length, () => this.navigate("personal"),
      h("div", { class: "today-personal", "data-private-personal": "true" },
        !personal.sync_ok ? h("p", { class: "today-empty" }, t("Calendar sync is pending or unavailable.")) : null,
        ...personalEvents.slice(0, 5).map(item => h("div", { class: "today-row" }, icon("calendar"),
          h("span", { class: "row-main" }, item.title, h("span", { class: "row-sub" }, personalSchedule(item.schedule))))),
        ...personalTodos.slice(0, 5).map(item => h("div", { class: "today-row" }, statusIcon("todo"), h("span", { class: "row-main" }, item.title))),
        personal.sync_ok && !personalEvents.length && !personalTodos.length
          ? h("p", { class: "today-empty" }, t("No personal events or to-dos due today.")) : null));
  }

  private async refreshNotices(): Promise<void> {
    const read = this.live.read(2000);
    const result = await read.notices;
    if (this.active && this.live.isCurrent(read) && result.status === "fulfilled") this.applyNotices(result.value);
  }

  private applyNotices(notices: Notice[]): void {
    this.notices = pendingNotices(notices);
    const unread = new Set(notices.map(notice => notice.id));
    for (const id of this.readNoticeIds) if (!unread.has(id)) this.readNoticeIds.delete(id);
    this.renderPending(this.notices.filter(notice => !this.readNoticeIds.has(notice.id)));
  }

  private renderPending(notices: Notice[]): void {
    const region = this.regions.get("notices")!;
    const signature = JSON.stringify(notices);
    if (region.signature === signature) return;
    const focused = document.activeElement as HTMLElement | null;
    const index = focused && region.element.contains(focused)
      ? Array.from(region.element.querySelectorAll("button")).indexOf(focused as HTMLButtonElement) : -1;
    clear(region.element, notices.length ? this.pending(notices) : null);
    region.signature = signature;
    if (index < 0) return;
    const buttons = Array.from(region.element.querySelectorAll("button"));
    const next = buttons.find(button => button.dataset.padRow === focused?.dataset.padRow)
      ?? buttons[Math.min(index, buttons.length - 1)] ?? this.body.querySelector<HTMLElement>(".today-title");
    next?.focus({ preventScroll: true });
  }

  private async updateNoticeReads(write: () => Promise<void>): Promise<void> {
    try { await write(); }
    catch (cause) { if (this.active) toast(errorText(cause), "error"); }
    finally {
      if (this.active) {
        this.changed(["notices"]);
        void this.refreshNotices();
      }
    }
  }

  private async markAllRead(button: HTMLButtonElement): Promise<void> {
    if (this.markingAllRead) return;
    this.markingAllRead = true;
    button.setAttribute("aria-disabled", "true");
    await this.updateNoticeReads(async () => {
      try {
        while (this.active) {
          const { notices } = await this.client.notices({ unread: true, limit: NOTICE_READ_BATCH });
          if (!this.active || !notices.length) break;
          await this.readNotices(notices.map(notice => notice.id));
        }
      } finally {
        this.markingAllRead = false;
        this.regions.get("notices")?.element.querySelector(".notice-mark-all")?.removeAttribute("aria-disabled");
      }
    });
  }

  private async readNotices(ids: string[]): Promise<void> {
    await this.client.readNotices(newRequestId("notice"), ids);
    if (!this.active) return;
    for (const id of ids) this.readNoticeIds.add(id);
    this.renderPending(this.notices.filter(notice => !this.readNoticeIds.has(notice.id)));
  }

  /** 待处理（ADR 0059 第 4 节）：后台预读与提醒里还没看的；点开对象即标为已读。 */
  private pending(notices: Notice[]): HTMLElement {
    const rows = h("div", { class: "today-rows" }, ...notices.map(notice => h("button", { type: "button", class: "today-row notice-row", "data-pad-row": notice.id,
      onclick: () => {
        if (this.pendingNoticeIds.has(notice.id)) return;
        this.pendingNoticeIds.add(notice.id);
        void this.updateNoticeReads(() => this.readNotices([notice.id])).finally(() => this.pendingNoticeIds.delete(notice.id));
        if (notice.subject) void openResource(this.client, this.navigate, notice.subject.id);
      } },
      icon(notice.source === "watchdog" ? "alert" : notice.source === "exploration" ? "knowledge" : "bell"),
      h("span", { class: "row-main" }, h("span", { class: "row-title" }, noticeTitle(notice)),
        notice.summary && h("span", { class: "row-sub" }, noticePreview(notice.summary))),
      h("span", { class: "row-time" }, ago(notice.created)))));
    const all = h("button", { type: "button", class: "text-btn notice-mark-all", "aria-disabled": this.markingAllRead ? "true" : undefined,
      onclick: event => void this.markAllRead(event.currentTarget as HTMLButtonElement) }, t("Mark all read"));
    return h("section", { class: "today-section", "data-pad-region": "pending" },
      h("header", { class: "today-section-head" }, h("h2", {}, t("To look at")), h("span", { class: "count" }, notices.length), all),
      h("div", { class: "today-card" }, rows));
  }

  private section(region: string, title: string, count: number, all: (() => void) | undefined, body: Node | null): HTMLElement {
    return h("section", { class: "today-section", "data-pad-region": region },
      h("header", { class: "today-section-head" }, h("h2", {}, title), count ? h("span", { class: "count" }, count) : null,
        all && h("button", { type: "button", class: "today-section-link", onclick: all }, t("All"), icon("chevron"))),
      h("div", { class: "today-card" }, body));
  }

  private taskList(tasks: WorkTask[], projects: WorkProject[], emptyText: string): HTMLElement {
    if (!tasks.length) return h("p", { class: "today-empty" }, emptyText);
    return h("div", { class: "today-rows" }, ...tasks.map(task => {
      const due = dueLabel(task.due);
      const project = projects.find(p => p.id === task.project)?.title;
      const row = h("button", { type: "button", class: "today-row", "data-pad-row": task.id, "data-pad-menu": true, onclick: () => this.navigate("work", task.id) },
        turnIcon(turnGroup(task)),
        h("span", { class: "row-main" }, h("span", { class: "row-title" }, task.title),
          (project || task.turn.holder !== "human") && h("span", { class: "row-sub" },
            project && h("span", { class: "project-chip" }, icon("folder"), project),
            task.turn.holder !== "human" && h("span", { class: "who-chip" }, icon(task.turn.holder === "external" ? "clock" : "bot"), turnText(task)))),
        due && h("span", { class: `due-tag${due.overdue ? " overdue" : due.soon ? " soon" : ""}` }, due.overdue ? t("Overdue · {0}", due.text) : due.text));
      let wrapper: HTMLElement = row;
      const applyLocal = () => {
        if (!this.active || !this.taskSnapshot) return;
        this.renderTasks(this.taskSnapshot, projects);
        // Another row's in-flight action can defer the full render. Retire this row now.
        if (this.deferred.has("tasks")) {
          const focused = document.activeElement;
          wrapper.hidden = true;
          if (focused && wrapper.contains(focused)) this.body.querySelector<HTMLElement>(".today-title")?.focus({ preventScroll: true });
        }
      };
      const delegation = quickDelegateActions(this.client, task, this.navigate, {
        dispatched: target => { this.dispatched.add(task, target); applyLocal(); },
        refresh: changed => {
          if (changed) this.changed(WORK_SOURCES);
          if (!this.active) return;
          const tasks = this.live.read().tasks;
          void this.load(0, true);
          return tasks;
        },
        settled: this.release,
      });
      row.addEventListener("lumio-task-menu", () => {
        const pick = delegation?.controls.querySelector<HTMLButtonElement>(".quick-delegate-pick:not(:disabled)");
        taskTurnMenu(this.client, task, row, updated => {
          if (updated && this.taskSnapshot?.status === "fulfilled") {
            this.taskSnapshot = { status: "fulfilled", value: this.taskSnapshot.value.map(previous => previous.id === updated.id ? updated : previous) };
            if (turnGroup(updated) !== "todo") applyLocal();
            else this.renderTasks(this.taskSnapshot, projects);
          }
          this.changed(WORK_SOURCES); if (this.active) void this.load(0, true);
        }, () => { if (this.active) void this.load(); },
          pick ? [{ label: t("Delegate to someone else"), run: () => pick.click() }] : []);
      });
      if (delegation) wrapper = h("div", { class: "task-action-row" }, row, delegation.controls, delegation.error);
      return wrapper;
    }));
  }

  private decisionId(round: WorkAttention): string {
    return JSON.stringify([round.task, round.job, round.round, round.stage, round.kind, round.since]);
  }

  private completeDecision(id: string): void {
    this.completedDecisions.add(id);
    if (this.active && this.decisionSnapshot) this.renderAttention(this.decisionSnapshot.snapshot, this.decisionSnapshot.tasks);
    this.changed(WORK_SOURCES);
    if (this.active) void this.load(0, true);
  }

  private needsYou(approvals: Proposal[], standalone: ExecutionOverview["standalone_attention"] | undefined, error: unknown, tasks: WorkTask[], rounds: WorkAttention[], liveRequests: JobAttention): HTMLElement | null {
    const context = { client: this.client, hub: this.hub, navigate: this.navigate, expanded: this.expanded };
    const after = (id: string) => () => this.completeDecision(id);
    const cards = [
      ...liveRequests.map(request => this.needCard(request.job, request.kind === "approval" ? "approvals" : "help", "ochre",
        tasks.find(task => task.id === request.task)?.title ?? t("Agent run"), t("Expires at {0}", formatTime(request.expires)),
        request.kind === "approval" ? t("Waiting for your approval") : t("Agent has a question"), t("View run"),
        () => this.navigate("execution", request.job))),
      ...rounds.map(item => attentionCard(item, { ...context, changed: after(this.decisionId(item)) }, "today")),
      ...approvals.filter(isWorkProposal).map(p => proposalCard(p, { ...context, changed: after(p.id) })),
      ...approvals.filter(isProjectDeployment).map(p => projectDeploymentCard(p, { ...context, changed: after(p.id) })),
      ...approvals.filter(p => !isWorkProposal(p) && !isProjectDeployment(p)).map(p => this.needCard(p.id, "approvals", "ochre",
        p.operation.op === "exec.privileged" ? p.operation.args.argv.join(" ") : p.operation.op, p.reason, t("Approval"), t("Review"), () => this.navigate("approvals"))),
      ...(standalone?.items ?? []).map(item => this.standaloneCard(item)),
    ];
    const count = cards.length + (standalone ? standalone.total - standalone.items.length : 0);
    if (!count && !error) return null;
    const kinds: string[] = [
      ...liveRequests.map(request => request.kind === "approval" ? "approval" : "question"),
      ...rounds.map(item => item.kind),
      ...approvals.map(() => "approval"),
      ...(standalone?.items ?? []).map(item => item.status === "waiting_for_human" ? "question" : "failed"),
    ];
    const list = h("div", { class: "needs" }, ...cards);
    const noMatch = h("p", { class: "muted", hidden: true }, t("No matching decisions in the loaded items."));
    const filter = select("decision-filter", [["", t("All decisions")], ["question", t("Waiting for your answer")],
      ["review", t("Ready for your review")], ["approval", t("Waiting for your approval")], ["failed", t("Run failed")]], this.decisionFilter);
    filter.setAttribute("aria-label", t("Filter decisions"));
    const applyFilter = () => {
      cards.forEach((card, i) => { card.hidden = !!this.decisionFilter && kinds[i] !== this.decisionFilter; });
      noMatch.hidden = !this.decisionFilter || cards.some(card => !card.hidden);
    };
    filter.addEventListener("change", () => { this.decisionFilter = filter.value; applyFilter(); });
    applyFilter();
    let before = standalone?.next_before;
    const more = h("button", { type: "button", class: "text-btn", onclick: async () => {
      if (!before || more.disabled) return;
      more.disabled = true;
      try {
        const page = (await this.client.executionOverview(before)).standalone_attention;
        if (!this.active || !this.body.contains(more)) return;
        for (const item of page.items) {
          const card = this.standaloneCard(item);
          cards.push(card); kinds.push(item.status === "waiting_for_human" ? "question" : "failed"); list.append(card);
        }
        applyFilter();
        before = page.next_before;
        if (!before) more.remove();
      } catch (cause) { toast(errorText(cause), "error"); }
      finally { more.disabled = false; }
    } }, t("Show older runs"));
    return h("section", { class: "today-section", "data-pad-region": "needs" },
      h("header", { class: "today-section-head" }, h("h2", {}, t("Needs you")), h("span", { class: "count attention" }, count),
        (count > 8 || this.decisionFilter) ? filter : null),
      error ? failure(errorText(error)) : null, list, noMatch, before ? more : null);
  }

  private standaloneCard(item: ExecutionOverviewItem): HTMLElement {
    const question = item.status === "waiting_for_human";
    return this.needCard(item.id, question ? "help" : "alert", question ? "ochre" : "red", overviewTitle(item, []),
      item.preview ?? "", JOB_LABELS[item.status] ?? item.status, question ? t("Answer") : t("View"), () => this.navigate("execution", item.id));
  }

  private needCard(id: string, glyph: string, tone: "ochre" | "red", title: string, detail: string, kind: string, action: string, go: () => void): HTMLElement {
    return h("article", { class: `need need-${tone}`, "data-pad-row": id, tabindex: "0" },
      h("span", { class: "need-icon" }, icon(glyph)),
      h("div", { class: "need-main" },
        h("p", { class: "need-kind" }, kind),
        h("button", { type: "button", class: "need-title", onclick: go }, title),
        detail && h("p", { class: "need-detail" }, detail)),
      h("button", { type: "button", class: "btn btn-small need-action", "data-pad-action": "primary", onclick: go }, action));
  }

  private runs(shown: ExecutionOverviewItem[], tasks: WorkTask[]): HTMLElement {
    if (!shown.length) return h("p", { class: "today-empty" }, t("No current agent activity."));
    return h("div", { class: "today-rows" }, ...shown.map(job => h("button", { type: "button", class: "today-row", "data-pad-row": job.id, onclick: () => this.navigate("execution", job.id) },
      statusIcon(job.status),
      h("span", { class: "row-main" }, h("span", { class: "row-title" }, overviewTitle(job, tasks)),
        h("span", { class: "row-sub" }, job.engine ?? t("Command"), " · ",
          LIVE.includes(job.status) ? jobActivityBadge(this.client, job.id, JOB_LABELS[job.status] ?? job.status) : JOB_LABELS[job.status] ?? job.status)),
      h("span", { class: "row-time", title: formatTime(job.created) }, ago(job.created)))));
  }

  private projects(projects: WorkProject[], tasks: WorkTask[]): HTMLElement {
    const open = projects.filter(p => p.status !== "done").slice(0, 5);
    if (!open.length) return h("p", { class: "today-empty" }, t("No active projects."));
    return h("div", { class: "today-rows" }, ...open.map(project => {
      const related = tasks.filter(task => task.project === project.id && task.outcome !== "cancelled");
      const done = related.filter(task => task.outcome === "done").length;
      const fill = h("span", { class: "progress-fill" });
      fill.style.width = `${related.length ? Math.round((done / related.length) * 100) : 0}%`;
      return h("button", { type: "button", class: "today-row project-row", "data-pad-row": project.id, onclick: () => this.navigate("work", project.id) },
        h("span", { class: "row-main" }, h("span", { class: "row-title" }, project.title),
          h("span", { class: "project-progress" }, h("span", { class: "progress" }, fill), h("span", { class: "ratio" }, related.length ? `${done}/${related.length}` : t("No tasks")))));
    }));
  }

  /** 一行输入框：问题直接带到助手页。 */
  private ask(): HTMLElement {
    const input = h("input", { type: "text", placeholder: t("Ask the assistant"), "aria-label": t("Ask the assistant"), autocomplete: "off", enterkeyhint: "send" });
    const send = h("button", { type: "submit", class: "icon-btn", title: t("Ask"), "aria-label": t("Ask"), disabled: true }, icon("send"));
    const form = h("form", { class: "today-ask" }, icon("assistant"), input, send);
    input.addEventListener("input", () => { send.disabled = !input.value.trim(); });
    form.addEventListener("submit", event => { event.preventDefault(); const text = input.value.trim(); if (text) this.navigate("assistant", undefined, `ask:${text}`); });
    return form;
  }
}

/** 逾期在前，其次是今天到期，最后是进行中但没有期限的。 */
function byFocus(a: WorkTask, b: WorkTask): number {
  if (a.due && b.due) return a.due.localeCompare(b.due);
  if (a.due) return -1;
  if (b.due) return 1;
  return b.updated.localeCompare(a.updated);
}
const byDue = byFocus;

/** 规则判为重要的（需要你回答、验收、处理失败、待批准）已经在「需要你处理」里，这里不重复。 */
export function pendingNotices(notices: readonly Notice[]): Notice[] {
  return notices.filter(notice => !notice.read && notice.level !== "silent" && !(notice.level === "important" && notice.graded.by === "rule"));
}

function visibleDecisions(snapshot: AttentionSnapshot, tasks: WorkTask[] | undefined) {
  const blocked = new Set(tasks?.filter(isBlocked).map(task => task.id));
  const taskVisible = (id: string) => tasks !== undefined && !blocked.has(id);
  return {
    approvals: (settled(snapshot.proposals) ?? []).filter(proposal => {
      if (!isWorkProposal(proposal)) return true;
      const { args } = proposal.operation.args.operation;
      return !("task" in args) || taskVisible(args.task);
    }),
    rounds: (settled(snapshot.attention) ?? []).filter(item => taskVisible(item.task)),
    liveRequests: (settled(snapshot.jobAttention) ?? []).filter(item => item.task === null || taskVisible(item.task)),
  };
}

/** 「需要你处理」的卡片数；侧栏 Today 的数字用同一套前置筛选。 */
export function needsYouCount(snapshot: LiveSnapshot): number {
  const { approvals, rounds, liveRequests } = visibleDecisions(snapshot, settled(snapshot.tasks));
  return rounds.length + liveRequests.length
    + (settled(snapshot.execution)?.standalone_attention.total ?? 0) + approvals.length;
}
