import { verifyTopics, type TaskTopics, type TopicGuard } from "./task-topics.ts";
import { Jobs } from "./jobs.ts";
import { executionTargets } from "./targets.ts";
import { text as msg } from "./messages.ts";
import { type Job, type WorkProject, WorkCommandRequest, WorkCommandResult, WorkCommandProposal, DispatchTargetSource } from "@lumio/schema";
import { WorkService, type WorkStore } from "@lumio/work";
import { authorize } from "./authorize.ts";
import { HubError } from "./errors.ts";
import type { HubStore, Identity } from "./store.ts";

/** Shared HTTP/tool entry for Work writes. Approval never grants a human identity to the author. */
export class WorkCommands {
  constructor(private readonly assistantWork: import("./assistant-work.ts").AssistantWork, private readonly store: HubStore, private readonly work: WorkService, private readonly records: WorkStore, readonly topics: TaskTopics, private readonly decide: typeof authorize, private readonly localRuntime?: string,
    private readonly now = () => new Date(), private readonly managedGit = (_project: string) => false) {
    store.db.transaction(() => {
      store.db.exec(`CREATE TABLE IF NOT EXISTS work_proposal_requests(actor TEXT NOT NULL, request TEXT NOT NULL,
        operation TEXT NOT NULL, proposal TEXT NOT NULL REFERENCES proposals(id), target_source TEXT, PRIMARY KEY(actor,request))`);
      store.db.exec(`CREATE TABLE IF NOT EXISTS work_helper_children(task TEXT PRIMARY KEY, root TEXT NOT NULL, project TEXT NOT NULL, creator_job TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS work_helper_proposals(proposal TEXT PRIMARY KEY, root TEXT NOT NULL, parent_job TEXT NOT NULL, task TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS work_helper_runs(job TEXT PRIMARY KEY, root TEXT NOT NULL, parent_job TEXT NOT NULL,
          task TEXT NOT NULL, minutes INTEGER NOT NULL, gpu_minutes INTEGER NOT NULL, policy_revision INTEGER, project TEXT, scope TEXT,
          settled_minutes INTEGER, settled_gpu_minutes INTEGER, active INTEGER NOT NULL DEFAULT 1);
        CREATE INDEX IF NOT EXISTS work_helper_active ON work_helper_runs(job) WHERE scope IS NOT NULL AND active=1;
        CREATE INDEX IF NOT EXISTS work_helper_task ON work_helper_runs(task);
        CREATE INDEX IF NOT EXISTS work_helper_budget ON work_helper_runs(root)`);
      store.db.exec(`CREATE INDEX IF NOT EXISTS work_helper_parent ON work_helper_runs(parent_job);
        CREATE TABLE IF NOT EXISTS work_helper_waits(job TEXT PRIMARY KEY, root TEXT NOT NULL, project TEXT, approval TEXT);
        CREATE TABLE IF NOT EXISTS work_helper_review_receipts(actor TEXT NOT NULL, request TEXT NOT NULL, job TEXT NOT NULL, PRIMARY KEY(actor,request))`);
      const columns = store.db.query<{ name: string }, []>("PRAGMA table_info(work_proposal_requests)").all();
      if (!columns.some(column => column.name === "target_source")) store.db.exec("ALTER TABLE work_proposal_requests ADD COLUMN target_source TEXT");
    }).immediate();
  }
  private commandTargets(operation: WorkCommandRequest["operation"], result?: WorkCommandResult): string[] {
    if (result?.kind === "proposal") {
      const frozen = this.store.proposal(result.proposal)?.operation;
      return frozen?.op === "work.command" ? this.commandTargets(frozen.args.operation) : [];
    }
    let targets: string[] = [];
    switch (operation.op) {
      case "work.task.plan.set":
      case "work.plan_template.save":
        targets = operation.args.plan?.stages.flatMap(stage => stage.kind === "agent" ? [stage.agent] : []) ?? [];
        break;
      case "work.task.dispatch": {
        const target = result?.kind === "job" ? result.target ?? operation.args.to : result === undefined ? operation.args.to : undefined;
        if (target) targets = [target];
        break;
      }
      case "work.project.create":
      case "work.project.update": {
        const target = result?.kind === "project" ? result.project.default_target : undefined;
        if (target) targets = [target];
        break;
      }
    }
    return targets;
  }
  private matchesTarget(runtime: string, engine: string, targets: string[]): boolean {
    return targets.some(target => {
      const [agent, device] = target.split("@");
      return runtime === (device ?? this.localRuntime) && engine === agent;
    });
  }
  offlineTargets(operation: WorkCommandRequest["operation"], result?: WorkCommandResult): string[] {
    const targets = this.commandTargets(operation, result);
    if (!targets.length) return [];
    return executionTargets(this.store, this.now()).filter(value => !value.online && this.matchesTarget(value.runtime, value.engine, targets))
      .map(value => value.target);
  }
  advisoryTargets(operation: WorkCommandRequest["operation"], result?: WorkCommandResult): string[] {
    if (operation.op !== "work.task.plan.set" && operation.op !== "work.plan_template.save"
      && !(operation.op === "work.task.dispatch" && result?.kind === "job" && result.job.spec.run.kind === "agent"
        && result.job.spec.run.prompt.startsWith("Lumio stage ID: "))) return [];
    const targets = this.commandTargets(operation, result);
    if (!targets.length) return [];
    return this.store.runtimes(this.now()).flatMap(({ registration }) => registration.engines
      .filter(engine => engine.sandbox === "none" && this.matchesTarget(registration.name, engine.name, targets))
      .map(engine => `${engine.name}@${registration.name}`));
  }
  private helperScope(project: WorkProject) {
    return JSON.stringify([project.helpers, project.workdir, project.auto_worktree, project.worktree_base]);
  }

  private activeRoot(job: string, root: string) {
    const spec = this.store.executionStore.get(job)?.spec;
    const source = this.records.task(root);
    return !!source && !this.records.trash(root) && !!spec && new Jobs(this.store).live(spec.runtime, job) && source.outcome === "open" && source.turn.reason === "working"
      && (source.turn.job === job || source.turn.parallel?.some(branch => branch.job === job));
  }

  private rememberChild(identity: Identity, result: WorkCommandResult) {
    if (!identity.job || result.kind !== "task" || !result.task.parent || !result.task.project) return;
    const root = this.store.executionStore.get(identity.job)?.spec.source?.task;
    if (root !== result.task.parent || !this.activeRoot(identity.job, root) || this.work.task(root).project !== result.task.project) return;
    this.store.db.query("INSERT INTO work_helper_children(task,root,project,creator_job) VALUES(?,?,?,?)")
      .run(result.task.id, root, result.task.project, identity.job);
  }

  /** Reconcile queued or running automatic work with the owner's current grant. An admitted job must acknowledge cancellation. */
  reconcileHelpers(runtime?: string) {
    const rows = this.store.db.query<{ job: string; root: string; parent_job: string; task: string; project: string; scope: string }, []>(
      "SELECT job,root,parent_job,task,project,scope FROM work_helper_runs WHERE scope IS NOT NULL AND active=1").all();
    const jobs = new Jobs(this.store);
    for (const row of rows) {
      const job = this.store.executionStore.get(row.job);
      if (!job || (runtime && job.spec.runtime !== runtime)) continue;
      if (job.result) { this.settleHelper(job); continue; }
      if (job.status === "cancelled" && !job.admitted && !job.assigned) {
        this.store.db.query("UPDATE work_helper_runs SET settled_minutes=0,settled_gpu_minutes=0 WHERE job=?").run(row.job);
        this.settleHelper(job);
        continue;
      }
      const project = this.records.project(row.project), child = this.records.task(row.task), root = this.records.task(row.root);
      const parent = this.store.executionStore.get(row.parent_job);
      if (!parent || this.store.executionStore.cancelRequested(row.parent_job) || ["cancelled", "failed", "unknown"].includes(parent.status)
        || !project?.helpers || this.helperScope(project) !== row.scope || root?.outcome !== "open" || root.project !== row.project
        || child?.outcome !== "open" || child.project !== row.project || child.parent !== row.root
        || this.records.trash(row.task) || this.records.trash(row.root) || this.records.trash(row.project)) {
        jobs.cancel(row.job);
      }
    }
  }

  settleHelper(job: Job) {
    if (!["done", "waiting_for_human", "failed", "unknown", "cancelled"].includes(job.status)) return;
    const run = this.store.db.query<{ root: string; task: string }, [string]>(
      "SELECT root,task FROM work_helper_runs WHERE job=? AND active=1").get(job.spec.id);
    if (!run) return;
    this.store.db.query("UPDATE work_helper_runs SET active=0 WHERE job=?").run(job.spec.id);
    const root = this.records.task(run.root), child = this.records.task(run.task);
    if (root && child && root.project === child.project && !this.records.trash(root.id) && !this.records.trash(child.id)) {
      this.work.command({ request_id: "helper-report-" + job.spec.id, operation: { op: "work.task.comment", args: {
        task: root.id, body: msg("work.helper_report", child.id, job.spec.id, job.status),
      } } }, this.store.workActor().id, undefined, { role: "agent" });
    }
    if (!job.result || !job.assigned || job.result.status === "unknown") return;
    const elapsed = Math.max(1, Math.ceil((this.now().getTime() - Date.parse(job.assigned)) / 60000));
    this.store.db.query("UPDATE work_helper_runs SET settled_minutes=min(minutes,?),settled_gpu_minutes=min(gpu_minutes,?) WHERE job=? AND settled_minutes IS NULL")
      .run(elapsed, elapsed * (job.spec.gpus?.length ?? 0), job.spec.id);
  }

  private childOf(root: string, taskId: string): boolean {
    const coordinator = this.records.task(root), child = this.records.task(taskId);
    return !!coordinator && !!child && !child.plan && child.parent === root && child.project === coordinator.project
      && !this.records.trash(root) && !this.records.trash(taskId);
  }

  private helperTasks(parentJob: string, root: string) {
    return this.store.db.query<{ job: string; task: string }, [string, string]>(
      "SELECT job,task FROM work_helper_runs WHERE parent_job=? AND root=? ORDER BY rowid").all(parentJob, root)
      .filter(row => this.childOf(root, row.task));
  }

  applyWorkResult(job: Job): boolean {
    if (!["done", "waiting_for_human", "failed", "unknown", "cancelled"].includes(job.status)) return false;
    const task = job.spec.source?.task;
    this.settleHelper(job);
    const parent = task && this.store.db.query<{ root: string }, [string]>("SELECT root FROM work_helper_runs WHERE job=?").get(job.spec.id);
    if (parent && task && this.childOf(parent.root, task)) {
      const note = this.records.task(parent.root)?.outcome === "open" ? msg("work.helper_returned") : msg("work.helper_closed");
      this.work.applyResult(job, { kind: "helper", note });
      return true;
    }
    const needsReview = task && job.status === "done"
      && this.helperTasks(job.spec.id, task).some(child => this.records.task(child.task)?.outcome === "open");
    const waiting = this.assistantWork.dispatch(this.assistantWork.follow(job.spec.id), () =>
      this.work.applyResult(job, needsReview ? { kind: "coordinator", note: msg("work.helper_waiting") } : undefined));
    if (!waiting || !task) return false;
    const current = this.records.task(task);
    this.store.db.query("INSERT OR IGNORE INTO work_helper_waits(job,root,project,approval) VALUES(?,?,?,?)")
      .run(job.spec.id, task, current?.project ?? null, current?.plan ? JSON.stringify(current.plan.approved) : null);
    return true;
  }

  resumeCoordinators(): void {
    const waiting = this.store.db.query<{ job: string; root: string; project: string | null; approval: string | null }, []>(
      "SELECT job,root,project,approval FROM work_helper_waits ORDER BY rowid").all();
    for (const row of waiting) {
      this.store.db.transaction(() => {
        const parent = this.store.executionStore.get(row.job), task = this.records.task(row.root);
        if (!parent || parent.spec.run.kind !== "agent" || this.records.trash(row.root) || task?.outcome !== "open" || (task.project ?? null) !== row.project
          || (task.plan ? JSON.stringify(task.plan.approved) : null) !== row.approval
          || (task.turn.holder !== "external" && task.turn.reason !== "working")
          || (task.turn.job !== row.job && !task.turn.parallel?.some(branch => branch.job === row.job))) {
          this.store.db.query("DELETE FROM work_helper_waits WHERE job=?").run(row.job);
          return;
        }
        const children = this.helperTasks(row.job, row.root).map(helper => ({ ...helper, record: this.store.executionStore.get(helper.job) }));
        if (children.some(({ record }) => record && ["queued", "assigned", "running"].includes(record.status))) return;
        const runtime = this.store.runtimes(this.now()).find(value => value.actor === parent.spec.runtime);
        const target = runtime && parent.spec.run.engine + "@" + runtime.registration.name;
        const account = this.store.jobActivity.account(row.job);
        const details = children.flatMap(({ task, job, record }) => {
          const child = this.records.task(task);
          return [
            msg("work.helper_report", task, job, record?.status ?? "unknown"),
            ...(child?.outcome === "open" && child.turn.job === job && child.turn.reason === "waiting"
              && record && this.canTakeOverHelper(parent, record) ? [msg("work.helper_local_takeover", task)] : []),
          ];
        });
        const resumed = this.work.resumeCoordinator(parent, { target, unavailable: msg("work.helper_coordinator_unavailable"),
          inputSuffix: [msg("work.helper_resume_instruction"), ...details].join("\n"),
          account: account && { owner: account.owner, connection: account.connection } });
        if (resumed) this.store.db.query("DELETE FROM work_helper_waits WHERE job=?").run(row.job);
      })();
    }
  }

  private canTakeOverHelper(coordinator: Job, helper: Job): boolean {
    if (!helper.result || (helper.status !== "failed" && (helper.status !== "done" || helper.result.report?.trim()))) return false;
    return coordinator.spec.runtime === helper.spec.runtime && coordinator.spec.workdir === helper.spec.workdir
      && !coordinator.spec.worktree && !helper.spec.worktree;
  }

  private helperCompletion(identity: Identity, taskId: string): "review" | "takeover" | undefined {
    if (!identity.job || identity.actor.role !== "agent") return;
    const coordinator = this.store.executionStore.get(identity.job);
    const root = coordinator?.spec.source?.task;
    const task = this.records.task(taskId);
    const helper = task?.turn.job ? this.store.executionStore.get(task.turn.job) : undefined;
    if (!coordinator || !root || !task || task.outcome !== "open" || task.turn.reason !== "waiting" || !helper?.result
      || !this.activeRoot(identity.job, root) || !this.childOf(root, taskId)
      || coordinator.project !== (task.project ?? null)) return;
    const returned = this.store.db.query("SELECT 1 FROM work_helper_runs WHERE root=? AND task=? AND job=?").get(root, taskId, helper.spec.id);
    if (!returned || !this.records.executions(taskId).every(execution => execution.applied)) return;
    if (helper.status === "done" && helper.result.report?.trim()) return "review";
    if (this.canTakeOverHelper(coordinator, helper)) return "takeover";
  }

  decision(identity: Identity, request: WorkCommandRequest) {
    const { operation, request_id } = request;
    let helperReview = false;
    if (identity.actor.role === "agent" && identity.job && operation.op === "work.task.finish" && operation.args.outcome === "done") {
      const receipt = this.records.receipt(identity.actor.id, request_id);
      const replay = receipt?.operation === JSON.stringify(operation)
        && this.store.db.query("SELECT 1 FROM work_helper_review_receipts WHERE actor=? AND request=? AND job=?")
          .get(identity.actor.id, request_id, identity.job);
      helperReview = !!replay || !!this.helperCompletion(identity, operation.args.task);
    }
    return this.decide(identity.actor, { operation: "work.command", command: operation.op, args: operation.args, helperReview });
  }

  private delegation(identity: Identity, operation: WorkCommandRequest["operation"]) {
    if (!identity.job || identity.actor.role !== "agent" || !["work.task.dispatch","work.task.plan.set","work.plan_template.save"].includes(operation.op)) return;
    const parent = this.store.executionStore.get(identity.job);
    if (!parent?.spec.source?.task) return;
    const root = parent.spec.source.task;
    if (this.store.db.query("SELECT 1 FROM work_helper_runs WHERE job=? OR task=? LIMIT 1").get(parent.spec.id, root)) {
      throw new HubError("FORBIDDEN", { key: "work.helper_depth", args: [] }, { reason: "helper-cannot-delegate" });
    }
    if (!this.activeRoot(parent.spec.id, root)) throw new HubError("FORBIDDEN", { key: "work.helper_expired", args: [] });
    if (operation.op !== "work.task.dispatch" || operation.args.task === root) return;
    const task = this.work.task(operation.args.task);
    const source = this.work.task(root);
    const origin = { root, parent_job: parent.spec.id, task: task.id };
    if (!source.project || parent.project !== source.project || task.project !== source.project || !task.project || task.parent !== root || source.outcome !== "open"
      || parent.spec.run.kind !== "agent" || parent.spec.run.permissions?.access === "read"
      || task.plan || task.grants || task.workdir || task.model || operation.args.interaction || !operation.args.to) return { origin };
    const initial = task.turn.reason === "todo" && this.records.executions(task.id).length === 0
      && this.store.db.query("SELECT 1 FROM work_helper_children WHERE task=? AND root=? AND project=? AND creator_job=?").get(task.id, root, task.project, identity.job);
    const returned = task.turn.reason === "waiting" && task.turn.job
      && this.store.db.query("SELECT 1 FROM work_helper_runs WHERE task=? AND root=? AND job=?").get(task.id, root, task.turn.job);
    if (!initial && !returned) return { origin };
    const project = this.work.project(task.project), policy = project.helpers;
    const grant = policy?.targets.find(entry => entry.target === operation.args.to);
    if (!policy || !grant || (project.auto_worktree && !project.workdir)) return { origin };
    if (!this.store.runtimes(this.now()).some(runtime => runtime.online && runtime.actor === grant.runtime
      && runtime.registration.engines.some(engine => engine.name + "@" + runtime.registration.name === grant.target))) return { origin };
    const used = this.store.db.query<{ jobs: number; minutes: number; gpu_minutes: number }, [string]>(
      "SELECT count(*) jobs,COALESCE(sum(coalesce(settled_minutes,minutes)),0) minutes,COALESCE(sum(coalesce(settled_gpu_minutes,gpu_minutes)),0) gpu_minutes FROM work_helper_runs WHERE root=?"
    ).get(root)!;
    const minutes = task.timeout_minutes ?? Math.min(10, policy.max_minutes - used.minutes);
    const gpus = [...new Set(task.gpus ?? [])];
    if (minutes < 1 || used.jobs >= policy.max_jobs || minutes + used.minutes > policy.max_minutes
      || gpus.some(id => !policy.gpu_ids.includes(id)) || used.gpu_minutes + gpus.length * minutes > policy.max_gpu_minutes) return { origin };
    return { origin, limits: { timeout_minutes: minutes, gpus }, grant: { revision: project.revision, project: project.id, scope: this.helperScope(project) } };
  }

  private recordHelper(origin: { root: string; parent_job: string; task: string }, value: WorkCommandResult, grant?: { revision: number; project: string; scope: string }) {
    if (value.kind !== "job") return;
    const minutes = Math.ceil(value.job.spec.timeout_seconds / 60);
    this.store.db.query("INSERT INTO work_helper_runs(job,root,parent_job,task,minutes,gpu_minutes,policy_revision,project,scope) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(value.job.spec.id, origin.root, origin.parent_job, origin.task, minutes, minutes * (value.job.spec.gpus?.length ?? 0), grant?.revision ?? null, grant?.project ?? null, grant?.scope ?? null);
  }

  private ownerWork(identity: Identity, operation: WorkCommandRequest["operation"], owner?: string) {
    if (!owner || identity.job || identity.actor.id !== this.store.assistantActor().id) return false;
    if (operation.op === "work.task.dispatch") {
      if (operation.args.expected_revision === undefined)
        throw new HubError("INVALID", { key: "capability.invalid_args", args: [] }, { reason: "expected_revision_required" });
      return true;
    }
    return operation.op === "work.task.plan.set" && !operation.args.plan?.stages.some(stage =>
      stage.kind === "agent" && (stage.access === "full" || stage.secrets?.length || stage.hooks));
  }

  execute(input: WorkCommandRequest, identity: Identity, authorizedOwner?: string, source?: { owner: string; turn: string }, checkTopics?: TopicGuard): WorkCommandResult {
    const request = WorkCommandRequest.parse(input), { operation } = request;
    if ((operation.op === "work.task.delete" || operation.op === "work.project.delete") && identity.actor.role !== "human") {
      throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] }, { reason: "agent-cannot-delete-or-archive" });
    }
    if (operation.op === "work.task.dispatch" && operation.args.connection && identity.actor.role !== "human") {
      throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
    }
    const decision = this.decision(identity, request);
    if (decision.result === "deny") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] }, { reason: decision.reason });
    return this.store.db.transaction(() => {
      const previous = this.store.db.query<{ operation: string; proposal: string }, [string, string]>("SELECT operation,proposal FROM work_proposal_requests WHERE actor=? AND request=?").get(identity.actor.id, request.request_id);
      if (previous) {
        if (previous.operation !== JSON.stringify(operation)) throw new HubError("CONFLICT", { key: "index.request_id_was_used_for_a_different_operation", args: [] });
        return WorkCommandResult.parse({ kind: "proposal", proposal: previous.proposal });
      }
      const replay = this.work.replay(request, identity.actor.id);
      if (replay) return replay;
      verifyTopics(operation, checkTopics);
      if (operation.op === "work.task.grant" && (operation.args.permissions.git || operation.args.permissions.access === "full")) {
        const project = this.work.task(operation.args.task).project;
        if (project && this.managedGit(project)) throw new HubError("FORBIDDEN", { key: "project-operation.managed-permissions", args: [] });
      }
      const policy = operation.op === "work.project.create" ? operation.args.helpers
        : operation.op === "work.project.update" ? operation.args.patch.helpers : undefined;
      if (identity.actor.role === "human" && policy) {
        const devices = this.store.runtimes(this.now());
        for (const grant of policy.targets) {
          if (!devices.some(device => device.actor === grant.runtime && device.registration.engines.some(engine =>
            engine.name + "@" + device.registration.name === grant.target))) throw new HubError("INVALID", { key: "work.helper_target_changed", args: [] });
        }
      }
      const helper = this.delegation(identity, operation);
      const direct = this.ownerWork(identity, operation, authorizedOwner);
      const route = operation.op === "work.task.dispatch" && identity.actor.id === this.store.assistantActor().id
        ? this.assistantWork.route(source, operation.args.task, direct) : undefined;
      if (decision.result === "needs_approval" && !helper?.limits && !direct) {
        if (operation.op !== "work.task.dispatch" && operation.op !== "work.task.plan.set" && operation.op !== "work.plan_template.save") throw new HubError("INVALID", { key: "capability.invalid", args: [] });
        const { request: frozenRequest, source } = this.work.proposalRequest(request);
        const frozen = WorkCommandProposal.parse({ op: "work.command", args: frozenRequest });
        const task = operation.op === "work.plan_template.save" ? undefined : this.work.task(operation.args.task);
        const subject = operation.op === "work.plan_template.save" ? operation.args.name : task!.title;
        const offline = this.offlineTargets(frozen.args.operation), advisory = this.advisoryTargets(frozen.args.operation);
        const planned = operation.op !== "work.task.dispatch" || !!task?.plan;
        const reason = [`${operation.op}: ${subject}`,
          ...(helper && operation.op === "work.task.dispatch" && task ? [msg("work.helper_review", frozen.args.operation.op === "work.task.dispatch" ? frozen.args.operation.args.to ?? "—" : "—",
            task.timeout_minutes ?? 120, task.gpus ? task.gpus.join(", ") || "∅" : msg("work.helper_gpu_default"))] : []),
          ...(offline.length ? [msg(planned ? "target.offline_planned" : "target.offline", offline.join(", "))] : []),
          ...(advisory.length ? [msg("target.advisory", advisory.join(", "))] : []),
        ].join("\n").slice(0, 2000);
        const proposal = this.store.createProposal(frozen, reason, identity.actor.id);
        this.assistantWork.proposed(proposal.id, route);
        for (const previous of this.store.proposals("pending", identity.actor.id)) {
          if (previous.id === proposal.id || previous.operation.op !== "work.command") continue;
          const old = previous.operation.args.operation;
          if (old.op !== operation.op) continue;
          const sameSubject = old.op === "work.plan_template.save" && operation.op === "work.plan_template.save"
            ? old.args.template === operation.args.template && (old.args.template !== undefined || old.args.name === operation.args.name)
            : "task" in old.args && "task" in operation.args && old.args.task === operation.args.task;
          if (sameSubject) this.store.withdrawProposal(previous.id, identity, proposal.id);
        }
        this.store.db.query("INSERT INTO work_proposal_requests(actor,request,operation,proposal,target_source) VALUES (?,?,?,?,?)").run(identity.actor.id, request.request_id, JSON.stringify(operation), proposal.id, source ?? null);
        if (helper) this.store.db.query("INSERT INTO work_helper_proposals(proposal,root,parent_job,task) VALUES(?,?,?,?)")
          .run(proposal.id, helper.origin.root, helper.origin.parent_job, helper.origin.task);
        this.store.audit(identity, operation.op, decision.result, proposal.id, "pending_approval");
        return WorkCommandResult.parse({ kind: "proposal", proposal: proposal.id });
      }
      const helperTakeover = operation.op === "work.task.finish" && operation.args.outcome === "done"
        && this.helperCompletion(identity, operation.args.task) === "takeover";
      const permissionJob = operation.op === "work.task.grant" ? this.work.task(operation.args.task).turn.job : undefined;
      const continuation = identity.actor.role === "human" && (operation.op === "work.task.dispatch" ||
        operation.op === "work.task.grant" || operation.op === "work.task.checkpoint")
        ? this.assistantWork.follow(this.work.task(operation.args.task).turn.job, identity.actor.id) : undefined;
      const value = this.assistantWork.dispatch(route ?? continuation, () =>
        this.work.command(request, identity.actor.id, undefined, { role: identity.actor.role, job: identity.job, helperLimits: helper?.limits }));
      if (operation.op === "work.task.finish" && operation.args.outcome === "done" && identity.actor.role === "agent" && identity.job) {
        if (helperTakeover) this.work.command({ request_id: `helper-takeover-${identity.job}-${operation.args.task}`,
          operation: { op: "work.task.comment", args: { task: operation.args.task, body: msg("work.helper_taken_over", identity.job) } },
        }, this.store.workActor().id, undefined, { role: "agent" });
        this.store.db.query("INSERT INTO work_helper_review_receipts(actor,request,job) VALUES(?,?,?)")
          .run(identity.actor.id, request.request_id, identity.job);
      }
      if (operation.op === "work.task.create") this.rememberChild(identity, value);
      if (helper) this.recordHelper(helper.origin, value, helper.grant);
      if (operation.op === "work.project.update" || operation.op === "work.project.delete" || operation.op === "work.task.finish"
        || operation.op === "work.task.delete" || operation.op === "work.task.update") this.reconcileHelpers();
      this.store.audit(direct ? { ...identity, label: "assistant-work:" + authorizedOwner } : identity, operation.op === "work.task.grant" ? JSON.stringify({ ...operation, job: permissionJob }) : operation.op, "allow", undefined, "applied");
      return value;
    })();
  }
  async approvalTopics(operation: WorkCommandProposal, author: Identity, proposal: string, approvedBy: string) {
    const op = operation.args.operation;
    if (op.op !== "work.task.dispatch") return;
    const route = this.assistantWork.approved(proposal, op.args.task, approvedBy);
    return this.topics.prepare(op, author, route, true);
  }

  /** Only the human proposal-decision route calls this, within the proposal-decision transaction. */
  approved(operation: WorkCommandProposal, author: Identity, proposal: string, approvedBy: string, checkTopics?: TopicGuard): WorkCommandResult {
    verifyTopics(operation.args.operation, checkTopics);
    const saved = this.store.db.query<{ target_source: string | null }, [string, string, string]>(
      "SELECT target_source FROM work_proposal_requests WHERE actor=? AND request=? AND proposal=?"
    ).get(author.actor.id, operation.args.request_id, proposal);
    const targetSource = DispatchTargetSource.nullish().parse(saved?.target_source) ?? undefined;
    const origin = this.store.db.query<{ root: string; parent_job: string; task: string }, [string]>(
      "SELECT root,parent_job,task FROM work_helper_proposals WHERE proposal=?").get(proposal);
    if (origin && !this.activeRoot(origin.parent_job, origin.root)) throw new HubError("CONFLICT", { key: "work.helper_expired", args: [] });
    const op = operation.args.operation;
    const route = op.op === "work.task.dispatch" ? this.assistantWork.approved(proposal, op.args.task, approvedBy) : undefined;
    const value = this.assistantWork.dispatch(route, () =>
      this.work.command(operation.args, author.actor.id, { by: approvedBy, proposal, targetSource }, { role: author.actor.role }));
    if (origin) this.recordHelper(origin, value);
    this.store.audit(author, JSON.stringify({ ...operation, approved_by: approvedBy }), "allow", proposal, "applied");
    return value;
  }
}
