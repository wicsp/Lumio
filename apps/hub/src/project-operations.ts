import { PROJECT_OPERATIONS_FEATURE, ProjectDeploymentView, ProjectOperationSettings, ProjectOperationPolicy, ProjectOperationPolicyUpdate, ProjectOperationReceipt,
  ProjectOperationRequest, ProjectOperationRun, ProjectOperationStart, type Job, type ProjectOperationRegistration,
  type Proposal } from "@lumio/schema";
import type { WorkService } from "@lumio/work";
import { HubError } from "./errors.ts";
import type { HubStore, Identity } from "./store.ts";
import { Jobs } from "./jobs.ts";

interface RecordRow {
  actor: string;
  request: string;
  run: string;
  submitted: string;
  job: string | null;
  proposal: string | null;
  started: string | null;
}
const invalid = () => new HubError("INVALID", { key: "project-operation.invalid", args: [] });
const denied = () => new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
const unavailable = () => new HubError("CONFLICT", { key: "project-operation.unavailable", args: [] });
const changed = () => new HubError("CONFLICT", { key: "project-operation.changed", args: [] });
const terminal = new Set(["done", "failed", "cancelled", "unknown", "waiting_for_human"]);

export class ProjectOperations {
  private readonly jobs: Jobs;
  constructor(private readonly store: HubStore, private readonly work: WorkService) {
    this.jobs = new Jobs(store);
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS project_operation_policies(project TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_operation_requests(
        actor TEXT NOT NULL, request TEXT NOT NULL, run TEXT NOT NULL, submitted TEXT NOT NULL,
        job TEXT UNIQUE, proposal TEXT UNIQUE, started TEXT, PRIMARY KEY(actor, request)
      );
    `);
  }

  private policy(project: string) {
    const row = this.store.db.query<{ payload: string }, [string]>(
      "SELECT payload FROM project_operation_policies WHERE project=?").get(project);
    return row ? ProjectOperationPolicy.parse(JSON.parse(row.payload)) : null;
  }

  settings(project: string, identity: Identity, now: Date) {
    if (identity.actor.role !== "human") throw denied();
    this.work.project(project);
    const runtimes = this.store.runtimes(now).flatMap(runtime => {
      const entries = runtime.registration.project_operations;
      return entries?.length ? [{ runtime: runtime.actor, name: runtime.registration.name, online: runtime.online, entries }] : [];
    });
    return ProjectOperationSettings.parse({ policy: this.policy(project), runtimes });
  }

  savePolicy(project: string, raw: unknown, identity: Identity, now: Date) {
    if (identity.actor.role !== "human") throw denied();
    const parsed = ProjectOperationPolicyUpdate.safeParse(raw);
    if (!parsed.success) throw invalid();
    return this.store.db.transaction(() => {
      this.work.project(project);
      const previous = this.policy(project);
      if ((previous?.revision ?? 0) !== parsed.data.expected_revision) throw changed();
      const policy = ProjectOperationPolicy.parse({ ...parsed.data.policy, revision: parsed.data.expected_revision + 1 });
      const prior = previous?.repository === policy.repository ? previous : null;
      if (policy.check && JSON.stringify(policy.check) !== JSON.stringify(prior?.check)) {
        this.entry(policy.check.runtime, "check", policy.repository, now, policy.check);
      }
      for (const target of policy.deploy) {
        if (!prior?.deploy.some(value => JSON.stringify(value) === JSON.stringify(target))) {
          this.entry(target.runtime, "deploy", policy.repository, now, target);
        }
      }
      this.store.db.query("INSERT INTO project_operation_policies VALUES(?, ?) ON CONFLICT(project) DO UPDATE SET payload=excluded.payload")
        .run(project, JSON.stringify(policy));
      this.store.audit(identity, JSON.stringify({ operation: "project-operation.policy", project, revision: policy.revision }), "allow", undefined, "applied");
      return this.settings(project, identity, now);
    }).immediate();
  }

  private entry(runtimeId: string, kind: ProjectOperationRegistration["kind"], repository: string, now: Date,
    wanted?: { entry: string; entry_version: string; target?: string }): ProjectOperationRegistration {
    const runtime = this.store.runtimes(now).find(value => value.actor === runtimeId);
    const entry = runtime?.registration.project_operations?.find(value => value.kind === kind && value.repository === repository
      && (!wanted || value.entry === wanted.entry && value.entry_version === wanted.entry_version && value.target === wanted.target));
    if (!runtime?.online || !runtime.registration.features?.includes(PROJECT_OPERATIONS_FEATURE) || !entry?.ready) throw unavailable();
    return entry;
  }

  private row(actor: string, id: string): RecordRow | null {
    return this.store.db.query<RecordRow, [string, string]>(
      "SELECT * FROM project_operation_requests WHERE actor=? AND request=?").get(actor, id);
  }

  private queued(run: ProjectOperationRun, executor: string, now: Date) {
    return this.jobs.create({ runtime: executor, run, workdir: "~", timeout_seconds: run.request.operation.kind === "commit" ? 60 : 1800 }, now).spec.id;
  }

  private frozen(row: RecordRow) { return ProjectOperationRun.parse(JSON.parse(row.run)); }

  private receipt(row: RecordRow): ProjectOperationReceipt {
    const base = { request_id: row.request, at: row.submitted };
    const job = row.job ? this.store.executionStore.get(row.job) : undefined;
    if (job?.result?.status === "done" && job.result.project_operation) {
      return ProjectOperationReceipt.parse({ ...base, status: "succeeded", at: job.result.finished, result: job.result.project_operation });
    }
    if (job && terminal.has(job.status)) {
      const status = job.status === "unknown" || job.status === "done" ? "unknown" : "failed";
      return ProjectOperationReceipt.parse({ ...base, status, at: job.result?.finished ?? base.at, reason: status === "unknown" ? "execution-unconfirmed" : "operation-failed" });
    }
    if (job) return ProjectOperationReceipt.parse({ ...base, status: row.started ? "running" : "queued" });
    const proposal = row.proposal && this.store.proposal(row.proposal);
    if (proposal && proposal.status === "pending") return ProjectOperationReceipt.parse({ ...base, status: "waiting_approval", proposal: proposal.id });
    return ProjectOperationReceipt.parse({ ...base, status: "denied", reason: "approval-not-granted" });
  }

  private source(identity: Identity): { job: Job; task: ReturnType<WorkService["task"]>; project: string } {
    if (identity.actor.role !== "agent" || !identity.job) throw denied();
    const job = this.store.executionStore.get(identity.job);
    const taskId = job?.spec.source?.task;
    if (!job || !taskId || job.spec.run.kind !== "agent" || !job.spec.worktree
      || !this.jobs.live(job.spec.runtime, job.spec.id)) throw denied();
    const task = this.work.task(taskId);
    const project = task.project;
    const ownsRound = task.turn.job === job.spec.id || task.turn.parallel?.some(value => value.job === job.spec.id);
    if (!project || task.outcome !== "open" || !ownsRound || job.spec.worktree.task !== task.id || job.spec.worktree.project !== project) throw denied();
    return { job, task, project };
  }

  request(raw: unknown, identity: Identity, now: Date): ProjectOperationReceipt {
    const parsed = ProjectOperationRequest.safeParse(raw);
    if (!parsed.success) throw invalid();
    const request = parsed.data;
    return this.store.db.transaction(() => {
      const source = this.source(identity);
      const previous = this.row(identity.actor.id, request.request_id);
      if (previous) {
        const run = this.frozen(previous);
        if (run.context.job !== source.job.spec.id || JSON.stringify(run.request) !== JSON.stringify(request)) throw changed();
        return this.receipt(previous);
      }
      const policy = this.policy(source.project);
      if (!policy) throw unavailable();
      const { operation } = request;
      let executor = source.job.spec.runtime;
      let preferred: { entry: string; entry_version: string; target?: string } | undefined;
      if (operation.kind === "commit") {
        const run = source.job.spec.run;
        if (!policy.allow_task_commit || run.kind !== "agent" || run.engine !== "codex"
          || run.permissions?.access === "read" || run.permissions?.access === "full" || run.permissions?.git) throw denied();
      } else {
        const selected = operation.kind === "check" ? policy.check : policy.deploy.find(value => value.target === operation.target);
        if (!selected) throw unavailable();
        executor = selected.runtime;
        preferred = selected;
      }
      const registration = this.entry(executor, operation.kind, policy.repository, now, preferred);
      const branch = `lumio/${source.task.id}`;
      const run = ProjectOperationRun.parse({ kind: "project-operation", request, branch, registration, context: {
        project: source.project, task: source.task.id, job: source.job.spec.id, requester: identity.actor.id, runtime: source.job.spec.runtime,
        round: source.job.spec.source!.round, stage: source.task.turn.stage, repository: policy.repository, policy_revision: policy.revision,
      } });
      let job: string | null = null, proposal: string | null = null;
      if (operation.kind === "deploy") {
        proposal = this.store.createProposal({ op: "project.deploy", args: {
          request_id: request.request_id, context: run.context, commit: operation.commit, target: operation.target,
          executor, entry: registration.entry, entry_version: registration.entry_version,
          check: this.checkStatus(source.project, operation.commit),
        } }, "Project deployment", identity.actor.id).id;
      } else job = this.queued(run, executor, now);
      const row = { actor: identity.actor.id, request: request.request_id, run: JSON.stringify(run), submitted: now.toISOString(), job, proposal, started: null };
      this.store.db.query("INSERT INTO project_operation_requests VALUES(?, ?, ?, ?, ?, ?, NULL)")
        .run(row.actor, row.request, row.run, row.submitted, row.job, row.proposal);
      this.store.audit(identity, JSON.stringify({ operation: "project-operation.request", executor, context: run.context,
        kind: operation.kind, commit: operation.kind === "commit" ? operation.expected_head : operation.commit,
        entry: registration.entry, entry_version: registration.entry_version, target: registration.target }),
        proposal ? "needs_approval" : "allow", proposal ?? undefined, proposal ? "pending_approval" : "queued");
      return this.receipt(row);
    }).immediate();
  }

  read(id: string, identity: Identity) {
    if (identity.actor.role !== "agent" || !identity.job) throw denied();
    const row = this.row(identity.actor.id, id);
    if (!row || this.frozen(row).context.job !== identity.job) throw new HubError("NOT_FOUND", { key: "project-operation.unavailable", args: [] });
    return this.receipt(row);
  }

  deployment(proposalId: string, identity: Identity, now: Date) {
    if (identity.actor.role !== "human") throw denied();
    const proposal = this.store.proposal(proposalId);
    const row = this.store.db.query<RecordRow, [string]>("SELECT * FROM project_operation_requests WHERE proposal=?").get(proposalId);
    if (!row || proposal?.operation.op !== "project.deploy") throw new HubError("NOT_FOUND", { key: "project-operation.unavailable", args: [] });
    let ready = false;
    if (proposal.status === "pending") {
      const { args } = proposal.operation;
      const target = this.policy(args.context.project)?.deploy.find(value => value.target === args.target);
      try {
        const policy = this.policy(args.context.project);
        const task = this.work.task(args.context.task);
        ready = !!target && policy?.revision === args.context.policy_revision && task.outcome === "open"
          && task.project === args.context.project && !!this.entry(args.executor, "deploy", args.context.repository, now, target);
      } catch { /* The current policy or runtime no longer permits the proposed deploy. */ }
    }
    return ProjectDeploymentView.parse({ receipt: this.receipt(row), ready });
  }

  private checkStatus(project: string, commit: string) {
    const rows = this.store.db.query<RecordRow, [string, string]>(
      "SELECT * FROM project_operation_requests WHERE json_extract(run,'$.context.project')=? AND json_extract(run,'$.request.operation.kind')='check' AND json_extract(run,'$.request.operation.commit')=? ORDER BY submitted DESC LIMIT 1"
    ).all(project, commit);
    const latest = rows[0] ? this.receipt(rows[0]) : undefined;
    if (!latest) return "not_run" as const;
    if (latest.status === "succeeded" && latest.result.kind === "check") return latest.result.outcome;
    return latest.status === "queued" || latest.status === "running" ? "running" as const : "failed" as const;
  }

  approve(proposal: Proposal, identity: Identity, now: Date) {
    if (identity.actor.role !== "human" || proposal.operation.op !== "project.deploy") throw denied();
    const args = proposal.operation.args;
    const row = this.row(proposal.author, args.request_id);
    if (!row || row.proposal !== proposal.id || row.job) throw changed();
    const run = this.frozen(row);
    const project = this.work.task(run.context.task);
    const policy = this.policy(run.context.project);
    const target = policy?.deploy.find(value => value.target === args.target);
    if (project.outcome !== "open" || project.project !== run.context.project || policy?.revision !== run.context.policy_revision
      || !target || target.runtime !== args.executor || target.entry !== args.entry || target.entry_version !== args.entry_version) throw changed();
    this.entry(args.executor, "deploy", run.context.repository, now, target);
    const job = this.queued({ ...run, approval: proposal.id }, args.executor, now);
    this.store.db.query("UPDATE project_operation_requests SET job=? WHERE proposal=?").run(job, proposal.id);
    this.store.audit(identity, JSON.stringify({ operation: "project-operation.approve", job, target, context: run.context }), "allow", proposal.id, "queued");
  }

  start(raw: unknown, identity: Identity, now: Date) {
    if (identity.actor.role !== "runtime") throw denied();
    const parsed = ProjectOperationStart.safeParse(raw);
    if (!parsed.success) throw invalid();
    return this.store.db.transaction(() => {
      const { job: id, lease } = parsed.data;
      const job = this.store.executionStore.get(id);
      const run = job?.spec.run;
      if (run?.kind !== "project-operation" || job!.spec.lease !== lease || !this.jobs.live(identity.actor.id, id)) throw denied();
      const row = this.row(run.context.requester, run.request.request_id);
      const task = this.work.task(run.context.task);
      const policy = this.policy(run.context.project);
      if (!row || row.job !== id || task.outcome !== "open" || task.project !== run.context.project
        || policy?.revision !== run.context.policy_revision) throw changed();
      this.entry(identity.actor.id, run.request.operation.kind, run.context.repository, now, run.registration);
      if (run.request.operation.kind === "deploy") {
        if (!run.approval || this.store.proposal(run.approval)?.status !== "accepted") throw denied();
        const others = this.store.db.query<RecordRow, [string, string, string]>(`SELECT * FROM project_operation_requests
          WHERE job<>? AND started IS NOT NULL AND json_extract(run,'$.request.operation.kind')='deploy'
          AND json_extract(run,'$.context.repository')=? AND json_extract(run,'$.request.operation.target')=?`)
          .all(id, run.context.repository, run.request.operation.target);
        if (others.some(value => ["running", "unknown"].includes(this.receipt(value).status))) throw unavailable();
      } else if (run.request.operation.kind === "commit" && !this.jobs.live(run.context.runtime, run.context.job)) throw denied();
      if (!row.started) {
        this.store.db.query("UPDATE project_operation_requests SET started=? WHERE job=?").run(now.toISOString(), id);
        this.store.audit(identity, JSON.stringify({ operation: "project-operation.start", job: id, context: run.context }), "allow", run.approval, "started");
      }
      return { ready: true };
    }).immediate();
  }
}
