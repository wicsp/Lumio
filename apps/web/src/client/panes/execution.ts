import { sourceTaskIntent } from "../source-task.ts";
import { artifactRow } from "../artifact-row.ts";
import { observeAction } from "../usage-observations.ts";
/**
 * 执行：运行记录（Job）、例行任务（Routine）与设备。
 * 运行列表每 5 秒静默刷新；正在运行的详情状态变化时自动更新。
 * 产物下载前核对大小与 SHA-256；取消要确认，不自动重跑。
 */
import { JOB_STATUSES, type Job, type ExecutionRoutine, type ExecutionRoutineInfo, type RuntimeInfo, type WorkAttention, type WorkTask } from "@lumio/schema";
import { errorText, type Client, type HubExtras } from "../api.ts";
import { executionGroups, type ExecutionGroup } from "../execution-groups.ts";
import { attentionCard, attentionFor } from "../attention-card.ts";
import { formatTime, routineStatusCommand } from "../commands.ts";
import { clear, empty, failure, h, icon, loading, onDetailInput, openDialog, openMenu, placeholder, statusIcon, toast } from "../dom.ts";
import { ago, jobSubtitle, jobTitle } from "../format.ts";
import { JOB_LABELS } from "../labels.ts";
import { listKeys, markSelected } from "../list-keys.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import type { Navigate } from "../navigation.ts";
import { editRoutine } from "./routine-editor.ts";
import { t } from "../i18n.ts";
import { jobActivityPanel } from "../job-activity.ts";

type Mode = "jobs" | "routines" | "devices";
const LIVE = ["queued", "assigned", "running"];
const GROUPS: Array<[string, ExecutionGroup]> = [["Needs attention", "needs"], ["In progress", "live"], ["Finished", "history"]];

export class ExecutionPane {
  private mode: Mode = "jobs";
  private body = h("div", { class: "pane" });
  private split = h("div", { class: "split" });
  private list = h("div", { class: "list-scroll" });
  private detail = h("section", { class: "detail-pane", "aria-live": "polite" });
  private statusFilter = "";
  private statusButton = h("button", { type: "button", class: "filter-btn" });
  private createButton = h("button", { type: "button", class: "btn btn-primary bar-create", hidden: true, "aria-label": t("New routine"), title: t("New routine"), onclick: () => this.newRoutine() },
    icon("plus"), h("span", { class: "full-label" }, t("New routine")));
  private segments = new Map<Mode, HTMLButtonElement>();
  private listGeneration = 0;
  private detailGeneration = 0;
  private active = true;
  private timer: ReturnType<typeof setInterval>;
  /** 最近一次列表里是否有进行中的运行（决定要不要快速刷新）。 */
  private hasLive = false;
  private selected?: string;
  private currentJob?: Job;
  private jobs: Job[] = [];
  private jobContext?: WorkAttention[];
  private jobListSignature?: string;
  private currentRoutine?: ExecutionRoutine;
  private routines: ExecutionRoutineInfo[] = [];
  private readonly pendingRoutineInfo = new Set<string>();
  private tasks?: WorkTask[];
  private taskTitles: Array<{ id: string; title: string }> = [];
  private runtimeNames = new Map<string, string>();
  private runtimeName = (id: string) => this.runtimeNames.get(id) ?? id;
  private cancellationRequested = new Set<string>();
  private unbindKeys: () => void;

  constructor(private root: HTMLElement, private client: Client, private hub: HubExtras, initialJob: string | undefined, private navigate: Navigate,
    private changed: () => void = () => {}, private onReadSubject?: (id: string) => void) {
    onDetailInput(this.detail, () => this.markJobRead());
    const seg = h("div", { class: "segmented", role: "group", "aria-label": t("Execution view") });
    for (const [mode, label] of [["jobs", t("Runs")], ["routines", t("Routine")], ["devices", t("Devices")]] as const) {
      const button = h("button", { type: "button", "aria-pressed": String(mode === this.mode), onclick: () => this.switchMode(mode) }, label);
      this.segments.set(mode, button); seg.append(button);
    }
    this.statusButton.addEventListener("click", () => openMenu(this.statusButton,
      [{ value: "", label: t("All statuses"), selected: !this.statusFilter }, ...JOB_STATUSES.map(s => ({ value: s, label: JOB_LABELS[s]!, icon: statusIcon(s), selected: this.statusFilter === s }))],
      value => { this.statusFilter = value; this.renderFilter(); void this.load(); }));
    root.append(h("header", { class: "bar" }, h("h1", { class: "bar-title" }, t("Execution")), seg, h("span", { class: "bar-spacer" }),
      h("button", { type: "button", class: "icon-btn", title: t("Refresh"), "aria-label": t("Refresh"), onclick: () => this.refresh() }, icon("refresh")), this.createButton), this.body);
    this.split.append(h("div", { class: "list-pane" }, h("div", { class: "list-tools" }, this.statusButton), this.list), this.detail);
    this.unbindKeys = listKeys(this.list, id => void (this.mode === "jobs" ? this.openJob(id) : this.openRoutine(id)));
    this.renderFilter();
    this.layout();
    if (initialJob) { this.selected = initialJob; this.split.classList.add("has-detail"); clear(this.detail, loading()); }
    void this.load();
    if (initialJob) void this.openJob(initialJob);
    // 常规刷新由工作台统一触发（liveRefresh，15 秒）；只有列表里有进行中的运行或打开的运行还在跑时，才每 5 秒快速刷新。
    this.timer = setInterval(() => {
      if (document.visibilityState !== "visible" || this.root.hidden || this.mode !== "jobs") return;
      const openLive = !!this.currentJob && LIVE.includes(this.currentJob.status) && !!this.selected;
      if (!this.hasLive && !openLive) return;
      void this.load(true);
      if (openLive) void this.pollJob(this.selected!);
    }, 5000);
  }

  liveRefresh(): void {
    if (this.root.hidden) return;
    void this.load(true);
    if (this.mode === "jobs" && this.selected && this.currentJob && LIVE.includes(this.currentJob.status)) void this.pollJob(this.selected);
  }

  dispose(): void { this.active = false; this.listGeneration++; this.detailGeneration++; clearInterval(this.timer); this.unbindKeys(); }
  intent(name: string): void { if (name === "new-routine") { this.switchMode("routines"); this.newRoutine(); } }
  open(id: string): void { if (this.mode !== "jobs") this.switchMode("jobs"); void this.openJob(id); }

  private newRoutine(): void {
    void editRoutine(this.root, this.client, routine => { toast(t("Routine saved")); this.applyRoutine(routine); });
  }

  private switchMode(mode: Mode): void {
    if (mode === this.mode) return;
    this.mode = mode; this.selected = undefined; this.currentJob = undefined; this.currentRoutine = undefined; this.detailGeneration++;
    this.jobListSignature = undefined;
    for (const [key, button] of this.segments) button.setAttribute("aria-pressed", String(key === mode));
    this.createButton.hidden = mode !== "routines";
    this.layout(); clear(this.list); void this.load();
  }

  private layout(): void {
    this.statusButton.hidden = this.mode !== "jobs";
    this.statusButton.parentElement!.hidden = this.mode !== "jobs";
    if (this.mode === "devices") clear(this.body, this.list);
    else { clear(this.body, this.split); this.split.querySelector(".list-pane")!.append(this.list); this.showPlaceholder(); }
    this.list.className = this.mode === "devices" ? "list-scroll cards" : "list-scroll";
  }

  private renderFilter(): void {
    clear(this.statusButton, this.statusFilter ? statusIcon(this.statusFilter) : icon("down"), this.statusFilter ? JOB_LABELS[this.statusFilter]! : t("All statuses"));
    this.statusButton.classList.toggle("is-set", !!this.statusFilter);
  }

  private showPlaceholder(): void {
    this.split.classList.remove("has-detail");
    clear(this.detail, placeholder(this.mode === "jobs" ? "execution" : "repeat"));
  }

  private refresh(): void {
    void this.load();
    if (this.selected && this.mode === "jobs") void this.openJob(this.selected);
    if (this.selected && this.mode === "routines") void this.openRoutine(this.selected);
  }

  private async pollJob(id: string): Promise<void> {
    try {
      const job = await this.client.job(id);
      if (this.active && this.selected === id && this.currentJob && job.status !== this.currentJob.status) void this.openJob(id, true);
    } catch { /* 下次刷新可恢复；短暂失败不清空正在阅读的内容 */ }
  }

  private async load(quiet = false): Promise<void> {
    const generation = ++this.listGeneration;
    if (!quiet && !this.list.childElementCount) clear(this.list, loading());
    try {
      if (this.mode === "jobs") {
        const details = Promise.all([
          this.client.workTasks().catch(() => undefined),
          this.client.runtimes().catch(() => undefined),
          this.hub.attention().catch(() => undefined),
        ]).then(([tasks, runtimes, attention]) => {
          if (!this.active || generation !== this.listGeneration) return;
          if (tasks) { this.tasks = tasks; this.taskTitles = tasks.map(task => ({ id: task.id, title: task.title })); }
          if (runtimes) this.runtimeNames = new Map(runtimes.map(runtime => [runtime.actor, runtime.registration.name]));
          if (attention) this.jobContext = attention;
          if (this.jobs.length) this.renderJobs();
        });
        const jobs = await this.client.jobs();
        if (!this.active || generation !== this.listGeneration) return;
        this.jobs = jobs;
        this.renderJobs();
        await details;
      } else if (this.mode === "routines") {
        const routines = await this.client.executionRoutines();
        if (!this.active || generation !== this.listGeneration) return;
        const changed = this.pendingRoutineInfo.size > 0 || JSON.stringify(this.routines) !== JSON.stringify(routines);
        this.pendingRoutineInfo.clear();
        this.routines = routines;
        this.renderRoutines();
        if (changed && this.currentRoutine?.id === this.selected && !this.detail.querySelector("[aria-busy=true]")) {
          const fresh = routines.find(info => info.routine.id === this.selected)?.routine;
          if (fresh) this.renderRoutine(fresh);
        }
      } else {
        const [runtimes, running] = await Promise.all([this.client.runtimes(), this.client.jobs("running").catch(() => [] as Job[])]);
        if (!this.active || generation !== this.listGeneration) return;
        if (!runtimes.length) { clear(this.list, empty(t("No runtimes connected. Run lumio runtime add in a configured terminal to add a device."))); return; }
        clear(this.list, ...runtimes.map(runtime => this.deviceCard(runtime,
          running.filter(job => job.spec.runtime === runtime.actor || job.spec.runtime === runtime.registration.name).length)));
      }
    } catch (cause) {
      if (this.active && generation === this.listGeneration && !quiet) {
        this.jobListSignature = undefined;
        clear(this.list, failure(errorText(cause), () => this.load()));
      }
    }
  }

  private renderJobs(): void {
    const sorted = this.jobs.slice().sort((a, b) => b.spec.created.localeCompare(a.spec.created));
    const groups = executionGroups(sorted, this.tasks, this.jobContext, (this.statusFilter || undefined) as Job["status"] | undefined);
    const signature = JSON.stringify([groups, this.statusFilter, this.taskTitles, [...this.runtimeNames]]);
    if (signature === this.jobListSignature) return;
    this.jobListSignature = signature;
    this.hasLive = sorted.some(job => LIVE.includes(job.status));
    if (!Object.values(groups).some(items => items.length)) {
      clear(this.list, empty(this.statusFilter ? t("No runs with this status.") : t("No runs yet. Click Delegate on a task and each round shows up here.")));
      return;
    }
    clear(this.list, ...GROUPS.map(([label, group]) => {
      const items = groups[group];
      return items.length ? h("section", { class: "group" }, h("div", { class: "group-head" }, t(label), h("span", { class: "count" }, items.length)),
        h("div", { class: "group-body" }, ...items.map(job => this.jobRow(job)))) : null;
    }));
    markSelected(this.list, this.selected);
  }

  private jobRow(job: Job): HTMLElement {
    return h("div", { class: "row", "data-id": job.spec.id, role: "button", tabindex: "0", onclick: () => void this.openJob(job.spec.id),
      onkeydown: (event: Event) => { if ((event as KeyboardEvent).key === "Enter") void this.openJob(job.spec.id); } },
      statusIcon(job.status),
      h("span", { class: "row-main" }, h("span", { class: "row-title" }, jobTitle(job, this.taskTitles)), h("span", { class: "row-sub" }, jobSubtitle(job, this.runtimeName))),
      h("span", { class: "row-meta", title: formatTime(job.spec.created) }, ago(job.spec.created)));
  }

  private renderRoutines(): void {
    if (!this.routines.length) {
      clear(this.list, empty(t("No routines yet. Have an agent repeat something on a schedule — for example, summarize experiment results every Monday."), { label: t("New routine"), run: () => this.newRoutine() }));
      return;
    }
    clear(this.list, ...this.routines.map(info => this.routineRow(info)));
    markSelected(this.list, this.selected);
  }

  private applyRoutine(routine: ExecutionRoutine): void {
    if (!this.active || this.mode !== "routines") return;
    this.listGeneration++;
    this.pendingRoutineInfo.add(routine.id);
    const prior = this.routines.find(info => info.routine.id === routine.id);
    const info = { ...(prior ? { last: prior.last } : {}), routine };
    this.routines = prior ? this.routines.map(item => item === prior ? info : item) : [info, ...this.routines];
    this.renderRoutines();
    if (this.selected === routine.id) { this.detailGeneration++; this.renderRoutine(routine); }
    void this.load(true);
  }

  private routineRow(info: ExecutionRoutineInfo): HTMLElement {
    const r = info.routine;
    return h("div", { class: "row", "data-id": r.id, role: "button", tabindex: "0", onclick: () => void this.openRoutine(r.id),
      onkeydown: (event: Event) => { if ((event as KeyboardEvent).key === "Enter") void this.openRoutine(r.id); } },
      statusIcon(r.status === "active" ? "active" : "paused"),
      h("span", { class: "row-main" }, h("span", { class: "row-title" }, r.title),
        h("span", { class: "row-sub" }, info.problem ?? (info.next ? t("Next: {0}", formatTime(info.next, r.timezone)) : r.status === "active" && this.pendingRoutineInfo.has(r.id) ? t("Loading…") : t("No upcoming run")))),
      h("span", { class: "row-meta" }, h("span", { class: "cron" }, r.schedule)));
  }

  /** One horizontal row per device: who it is and its state on the left, its engines as copyable targets, then tags. */
  private deviceCard(runtime: RuntimeInfo, running: number): HTMLElement {
    const reg = runtime.registration;
    const meta = [t("Last seen {0}", ago(runtime.last_seen)), t("Up to {0} at a time", reg.max_concurrent), running ? t("{0} running", running) : ""].filter(Boolean).join(" · ");
    return h("article", { class: "card device-card" },
      h("div", { class: "device-main" },
        h("span", { class: `device-icon${runtime.online ? " is-online" : ""}` }, icon("device")),
        h("div", { class: "device-text" },
          h("div", { class: "device-name" }, h("strong", {}, reg.name), h("span", { class: `pill ${runtime.online ? "pill-green" : ""}` }, runtime.online ? t("Online") : t("Offline"))),
          h("p", { class: "muted" }, meta))),
      h("div", { class: "device-engines" },
        ...(reg.engines.length ? reg.engines.map(engine => {
          const target = `${engine.name}@${reg.name}`;
          return h("button", { type: "button", class: "engine-chip", title: t("Copy delegation target {0}", target),
            onclick: () => void navigator.clipboard?.writeText(target).then(() => toast(t("Copied {0}", target))) },
          icon("bot"), h("span", { class: "engine-name" }, engine.name), h("span", { class: "mono" }, engine.version),
          engine.sandbox === "os" && h("span", { class: "pill" }, t("OS sandbox")), icon("copy"));
        }) : [h("span", { class: "muted" }, t("No engines registered"))])),
      reg.tags.length > 0 && h("div", { class: "device-tags" }, ...reg.tags.map(tag => h("span", { class: "pill" }, tag))));
  }

  // ───────────── 运行详情 ─────────────

  private markJobRead(): void {
    if (!this.active || this.root.hidden || document.visibilityState === "hidden" || this.mode !== "jobs") return;
    if (this.currentJob && this.currentJob.spec.id === this.selected) this.onReadSubject?.(this.currentJob.spec.id);
  }

  private async openJob(id: string, quiet = false, receipt?: Job): Promise<void> {
    const generation = ++this.detailGeneration;
    this.selected = id; markSelected(this.list, id);
    this.split.classList.add("has-detail");
    if (!quiet) { this.currentJob = undefined; clear(this.detail, loading()); }
    try {
      const job = receipt ?? await this.client.job(id);
      if (!this.active || generation !== this.detailGeneration) return;
      if (!quiet) observeAction(this.root, "run-history", "opened");
      const report = h("div", { class: "markdown" });
      report.innerHTML = renderMarkdown(job.result?.report ?? "");
      const artifacts = h("div", {});
      const includePrivate = h("input", { type: "checkbox", name: "private-artifacts" });
      let artifactGeneration = 0;
      const readArtifacts = async () => {
        const request = ++artifactGeneration;
        const privateScope = includePrivate.checked;
        clear(artifacts, loading(t("Looking for files…")));
        try {
          const files = await this.client.jobArtifacts(id, { includePrivate: privateScope });
          if (!this.active || generation !== this.detailGeneration || request !== artifactGeneration || privateScope !== includePrivate.checked) return;
          clear(artifacts, files.length
            ? h("div", { class: "files" }, ...files.map(file => artifactRow(this.client, file, () => this.active && privateScope === includePrivate.checked && generation === this.detailGeneration, privateScope)))
            : h("p", { class: "muted" }, t("No archived files")));
        } catch (cause) {
          if (this.active && generation === this.detailGeneration && request === artifactGeneration) clear(artifacts, failure(errorText(cause)));
        }
      };
      includePrivate.addEventListener("change", () => { artifactGeneration++; clear(artifacts); void readArtifacts(); });

      const meta: Array<[string, Node | string]> = [
        [t("Runtime"), this.runtimeName(job.spec.runtime)],
        [t("Engine"), job.spec.run.kind === "agent" ? job.spec.run.engine : t("Command")],
        [t("Working directory"), h("span", { class: "mono" }, job.result?.workspace?.path ?? job.spec.workdir)],
        [t("Created"), formatTime(job.spec.created)],
        [t("Time limit"), t("{0} min", Math.round(job.spec.timeout_seconds / 60))],
      ];
      if (job.result?.workspace) {
        meta.push([t("Worktree branch"), h("span", { class: "mono" }, job.result.workspace.branch)]);
        meta.push([t("Worktree base"), h("span", { class: "mono" }, job.result.workspace.base_commit)]);
      }
      if (job.result?.finished) meta.push([t("Finished"), formatTime(job.result.finished)]);
      if (job.result?.exit_code !== undefined) meta.push([t("Exit code"), String(job.result.exit_code)]);
      const live = LIVE.includes(job.status);
      const cancelling = this.cancellationRequested.has(id) && live;
      const task = job.spec.source?.task;
      const routine = job.spec.source?.routine;
      // 这一轮还在等你（ADR 0030）：直接在这里回答、验收或标为已查看；旧轮次只显示原来的问题。
      // 注意：如果有 attention card，它会显示完整的汇报和操作，不需要重复显示 question
      const question = h("div", { class: "markdown" });
      question.innerHTML = renderMarkdown(job.result?.question ?? "");
      const attentionSlot = h("div", { class: "attn-slot" },
        job.result?.question ? h("section", { class: "question" }, h("h3", {}, t("Waiting for you")), question) : null);
      // 创建 Report section，但如果有 attention card（包含完整汇报）则隐藏以避免重复
      const reportSection = h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, t("Report"))),
        job.result?.report ? report : h("p", { class: "muted" }, live ? t("Report pending") : t("This run has no report.")));
      if (task && !live) void attentionFor(this.hub, task).then(item => {
        if (!item || item.job !== job.spec.id || !this.active || generation !== this.detailGeneration) return;
        // attention card 已包含汇报，隐藏独立的 Report section
        reportSection.hidden = true;
        clear(attentionSlot, attentionCard(item, { client: this.client, hub: this.hub, navigate: this.navigate,
          changed: () => { this.changed(); void this.load(true); void this.openJob(job.spec.id, true); } }, "job"));
      }).catch(() => { /* 旧 Hub 或网络问题：保留原来的问题显示 */ });

      clear(this.detail, h("div", { class: "detail" },
        h("div", { class: "detail-crumbs" },
          h("button", { type: "button", class: "icon-btn mobile-only", "aria-label": t("Back to list"), "data-pad-back": true, onclick: () => {
            this.detailGeneration++;
            this.selected = undefined;
            this.currentJob = undefined;
            markSelected(this.list, undefined);
            this.showPlaceholder();
          } }, icon("back")),
          task ? h("button", { type: "button", onclick: () => this.navigate("work", task) }, icon("work"), t("View task")) : h("span", {}, job.spec.source?.routine ? t("Routine") : t("Standalone run")),
          h("div", { class: "detail-actions" },
            routine && job.result && h("button", { type: "button", class: "btn btn-small",
              onclick: () => this.navigate("work", "tasks", sourceTaskIntent([{ module: "execution", id: routine }, { module: "execution", id: job.spec.id, label: jobTitle(job, this.taskTitles).slice(0, 200) }])) }, t("Follow up on this run")),
            live && h("button", { type: "button", class: "btn btn-small", disabled: cancelling, onclick: () => this.cancel(job) }, icon("stop"), cancelling ? t("Cancelling…") : t("Cancel run")))),
        h("div", { class: "detail-head" },
          h("h2", { class: "run-title" }, statusIcon(job.status), h("span", {}, jobTitle(job, this.taskTitles))),
          h("p", { class: "detail-sub button-row" }, h("span", { class: `pill ${pillFor(job.status)}` }, JOB_LABELS[job.status]), h("span", {}, jobSubtitle(job, this.runtimeName)), h("span", { class: "mono" }, job.spec.id))),
        job.status === "unknown" && h("div", { class: "notice" }, icon("alert"), h("span", {}, t("This run's result can't be confirmed. Check the device and files first; it won't be rerun automatically."))),
        job.result?.error && failure(job.result.error),
        cancelling && h("p", { class: "success", role: "status" }, t("Cancellation requested. Waiting for the device to confirm.")),
        attentionSlot,
        h("dl", { class: "meta-grid" }, ...meta.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))),
        job.spec.run.kind === "command" && h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, t("Command"))),
          h("pre", { class: "code-block" }, job.spec.run.argv.map(arg => JSON.stringify(arg)).join(" "))),
        jobActivityPanel(this.client, job.spec.id, job.spec.workdir, job.spec.run.kind === "agent" ? job.spec.run.engine : t("Command")),
        reportSection,
        h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, t("Files and logs")), h("div", { class: "detail-actions" }, h("label", { class: "check" }, includePrivate, t("Include private files")))), artifacts)));
      this.currentJob = job;
      if (!quiet) this.markJobRead();
      void readArtifacts();
    } catch (cause) {
      if (this.active && generation === this.detailGeneration) {
        this.currentJob = undefined;
        clear(this.detail, failure(errorText(cause)));
      }
    }
  }

  private cancel(job: Job): void {
    const error = h("div", { role: "alert" });
    const button = h("button", { type: "button", class: "btn btn-danger", onclick: async () => {
      button.disabled = true;
      button.textContent = t("Submitting…");
      try {
        const updated = await this.client.cancelJob(job.spec.id);
        this.cancellationRequested.add(job.spec.id);
        dialog.close(); toast(t("Cancellation requested"));
        if (this.active && this.mode === "jobs") {
          this.listGeneration++;
          this.jobs = this.jobs.map(current => current.spec.id === updated.spec.id ? updated : current);
          this.renderJobs();
          if (this.selected === job.spec.id) void this.openJob(job.spec.id, true, updated);
          void this.load(true);
        }
        if (this.active) this.changed();
      } catch (cause) {
        clear(error, failure(t("{0} Refresh to check the current state first.", errorText(cause))));
        button.disabled = false;
        button.textContent = t("Cancel run");
      }
    } }, t("Cancel run"));
    const dialog = openDialog(t("Cancel this run?"), h("div", { class: "form-stack" }, h("p", {}, t("The device running it will be asked to stop, which may take a moment. Changes it already made won't be undone.")), h("p", { class: "mono muted" }, job.spec.id), error), [button]);
  }

  // ───────────── 例行任务详情 ─────────────

  private async openRoutine(id: string): Promise<void> {
    const generation = ++this.detailGeneration;
    this.selected = id; markSelected(this.list, id);
    this.split.classList.add("has-detail");
    clear(this.detail, loading());
    try {
      const routine = await this.client.executionRoutine(id);
      if (!this.active || generation !== this.detailGeneration) return;
      this.renderRoutine(routine);
    } catch (cause) {
      if (this.active && generation === this.detailGeneration) clear(this.detail, failure(errorText(cause)));
    }
  }

  private renderRoutine(routine: ExecutionRoutine): void {
    this.currentRoutine = routine;
    const id = routine.id;
    const info = this.routines.find(r => r.routine.id === id);
    const description = h("div", { class: "markdown" });
    description.innerHTML = renderMarkdown(routine.description || "");
    const toggle = h("button", { type: "button", class: "btn btn-small", onclick: async () => {
      toggle.disabled = true;
      toggle.setAttribute("aria-busy", "true");
      clear(toggle, h("span", { class: "spinner", "aria-hidden": "true" }), t("Submitting…"));
      try {
        const updated = await this.client.executionCommand(routineStatusCommand(routine, routine.status === "active" ? "paused" : "active"));
        toast(updated.status === "paused" ? t("Paused") : t("Enabled"));
        this.applyRoutine(updated);
      } catch (cause) {
        toast(t("{0} Refresh to check.", errorText(cause)), "error");
        toggle.disabled = false;
        toggle.removeAttribute("aria-busy");
        clear(toggle, icon(routine.status === "active" ? "stop" : "play"), routine.status === "active" ? t("Pause") : t("Enable"));
      }
    } }, icon(routine.status === "active" ? "stop" : "play"), routine.status === "active" ? t("Pause") : t("Enable"));
    clear(this.detail, h("div", { class: "detail" },
      h("div", { class: "detail-crumbs" },
        h("button", { type: "button", class: "icon-btn mobile-only", "aria-label": t("Back to list"), "data-pad-back": true, onclick: () => { this.selected = undefined; markSelected(this.list, undefined); this.showPlaceholder(); } }, icon("back")),
        h("span", {}, t("Routine")),
        h("div", { class: "detail-actions" }, toggle,
          h("button", { type: "button", class: "btn btn-small", onclick: () => void editRoutine(this.root, this.client, updated => { toast(t("Routine saved")); this.applyRoutine(updated); }, routine) }, icon("edit"), t("Edit")))),
      h("div", { class: "detail-head" }, h("h2", { class: "inline-title" }, routine.title),
        h("p", { class: "detail-sub" }, h("span", { class: `pill ${routine.status === "active" ? "pill-green" : ""}` }, routine.status === "active" ? t("Enabled") : t("Paused")))),
      info?.problem && h("div", { class: "notice" }, icon("alert"), h("span", {}, info.problem)),
      h("dl", { class: "meta-grid" },
        ...([[t("Schedule"), h("span", { class: "cron" }, routine.schedule)], [t("Time zone"), routine.timezone], [t("Target"), routine.assignee],
          [t("Next run"), info?.next ? formatTime(info.next, routine.timezone) : "—"], [t("Context"), routine.context === "previous" ? t("Include a summary of the last result") : t("Run independently each time")],
          [t("Working directory"), routine.workdir ?? "~"]] as Array<[string, Node | string]>).map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))),
      h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, t("What to do each time"))), routine.description ? description : h("p", { class: "muted" }, t("No description."))),
      info?.last && h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, t("Last run"))),
        h("div", { class: "runs" }, h("button", { type: "button", class: "run", onclick: () => { this.switchMode("jobs"); void this.openJob(info.last!.job); } },
          icon("execution"), h("span", { class: "mono" }, info.last.job), h("span", { class: "row-meta" }, icon("chevron")))))));
  }
}

function pillFor(status: string): string {
  if (LIVE.includes(status)) return "pill-blue";
  if (status === "done") return "pill-green";
  if (status === "waiting_for_human") return "pill-ochre";
  if (status === "failed" || status === "unknown") return "pill-red";
  return "";
}
