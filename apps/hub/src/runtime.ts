import { deviceFiles } from "./device-files.ts";
import { DEVICE_CONTENT_FEATURE, DEVICE_FILES_FEATURE, HUB_GIT_DELIVERY_FEATURE, MANAGED_GIT_FEATURE, PROJECT_DELIVERY_SETUP_FEATURE, PROJECT_OPERATIONS_FEATURE } from "@lumio/schema";
import { AGENT_ADMISSION_FEATURE, JOB_ACCOUNT_FEATURE, JOB_ACTIVITY_FEATURE, PROJECT_WORKTREE_FEATURE, RUNTIME_CONCURRENCY_FEATURE, JobResult, RuntimeAck, RuntimeHeartbeat, RuntimeInfo, RuntimeRegistration, RuntimeSync, type Job } from "@lumio/schema";
import { Jobs, type RoutineHooks } from "./jobs.ts";
import type { authorize } from "./authorize.ts";
import { HubError } from "./errors.ts";
import type { HubStore, Identity } from "./store.ts";

export async function handleRuntime(request: Request, operation: "runtime.register" | "runtime.sync" | "runtime.ack" | "runtime.results" | "runtimes",
  identity: Identity, store: HubStore, decide: typeof authorize, now: Date, routines?: RoutineHooks,
  onResult?: (job: Job) => void): Promise<Response> {
  const decision = decide(identity.actor, { operation });
  let execution = "applied";
  try {
    if (decision.result !== "allow") throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] }, {
      reason: decision.result === "deny" ? decision.reason : "Approval required",
    });
    const features = request.headers.get("X-Lumio-Features")?.split(",").map(value => value.trim()) ?? [];
    if (operation === "runtimes") return Response.json(RuntimeInfo.array().parse(store.runtimes(now)));
    let body: unknown;
    try { body = await request.json(); } catch { throw new HubError("INVALID", { key: "runtime.request_body_must_be_json", args: [] }); }
    if (operation === "runtime.register") {
      const registration = RuntimeRegistration.safeParse(body);
      if (!registration.success) throw new HubError("INVALID", { key: "runtime.invalid_runtime_registration", args: [] });
      const supported = features.filter(feature => feature === DEVICE_CONTENT_FEATURE || feature === DEVICE_FILES_FEATURE || feature === JOB_ACTIVITY_FEATURE || feature === JOB_ACCOUNT_FEATURE || feature === PROJECT_DELIVERY_SETUP_FEATURE || feature === HUB_GIT_DELIVERY_FEATURE);
      const extensions = (["reading", "reading_split", "reading_codex", "reading_api", PROJECT_WORKTREE_FEATURE, RUNTIME_CONCURRENCY_FEATURE, AGENT_ADMISSION_FEATURE, MANAGED_GIT_FEATURE,
        PROJECT_DELIVERY_SETUP_FEATURE, HUB_GIT_DELIVERY_FEATURE] as const).filter(feature => features.includes(feature));
      const declared = [...new Set([...(registration.data.features ?? []), ...extensions])];
      const info = store.registerRuntime(identity.actor.id, {
        ...registration.data, ...(declared.length ? { features: declared } : {}),
      }, now);
      store.jobActivity.forget(identity.actor.id);
      return Response.json(info, supported.length ? { headers: { "X-Lumio-Features": supported.join(", ") } } : undefined);
    }
    const jobs = new Jobs(store, routines);
    if (operation === "runtime.ack") {
      const ack = RuntimeAck.safeParse(body);
      if (!ack.success) throw new HubError("INVALID", { key: "runtime.invalid_job_acknowledgement", args: [] });
      jobs.ack(identity.actor.id, ack.data.accepted, now);
      return Response.json(ack.data);
    }
    if (operation === "runtime.results") {
      const result = JobResult.safeParse(body);
      if (!result.success) throw new HubError("INVALID", { key: "runtime.invalid_job_result", args: [] });
      const requested = result.data.permission;
      if (requested && (result.data.status !== "waiting_for_human" || requested.access === "read" || requested.git === false
        || !(requested.git || requested.access || requested.secrets?.length))) {
        throw new HubError("INVALID", { key: "runtime.invalid_job_result", args: [] });
      }
      store.db.transaction(() => {
        const spec = store.executionStore.get(result.data.job)?.spec;
        if (spec?.run.kind === "project-operation" && spec.run.registration.hub_delivery &&
            spec.run.registration.kind === "publish" && result.data.status === "done") {
          const saved = store.db.query<{ result: string | null }, [string]>("SELECT result FROM hub_git_deliveries WHERE job=?").get(spec.id);
          if (!saved?.result || saved.result !== JSON.stringify(result.data.project_operation))
            throw new HubError("CONFLICT", { key: "project-operation.changed", args: [] });
        }
        // An owner cancellation aborts the model call immediately. The HTTP failure
        // can reach the Runtime before its next heartbeat carries the cancellation.
        const cancelled = spec?.run.kind === "reading" && store.executionStore.cancelRequested(spec.id)
          && result.data.status !== "unknown";
        // If the acknowledgement was lost, the verified report is the durable receipt.
        // jobs.result still enforces the original Runtime, assignment and lease.
        const recovered = spec?.run.kind === "reading" && result.data.status === "unknown"
          && !store.executionStore.cancelRequested(spec.id) && store.readingDelivered?.(spec.id);
        jobs.result(identity.actor.id, recovered ? {
          job: result.data.job, lease: result.data.lease, started: result.data.started,
          finished: result.data.finished, status: "done",
        } : cancelled ? {
          job: result.data.job, lease: result.data.lease, started: result.data.started,
          finished: result.data.finished, status: "cancelled",
        } : result.data);
        store.jobActivity.seal(result.data.job);
        store.agentConcurrency.finish(result.data.job);
        if (onResult) onResult(jobs.get(result.data.job));
      })();
      return Response.json(result.data);
    }
    if (!RuntimeHeartbeat.safeParse(body).success) throw new HubError("INVALID", { key: "runtime.invalid_runtime_heartbeat", args: [] });
    return store.db.transaction(() => {
      const heartbeat = RuntimeHeartbeat.parse(body), runtime = store.runtimes(now).find(value => value.actor === identity.actor.id);
      if (runtime) store.runtimeUpdates.report(runtime, heartbeat.update);
      const managedRoutines = runtime?.registration.features?.includes(AGENT_ADMISSION_FEATURE) === true && features.includes(AGENT_ADMISSION_FEATURE);
      store.reconcileHelpers?.(identity.actor.id);
      const sync = jobs.sync(identity.actor.id, heartbeat, now, {
        eligible: job => (job.spec.run.kind !== "reading" || features.includes("reading") && !!runtime?.registration.features?.includes("reading")
          && (!job.spec.run.step || features.includes("reading_split") && store.readingReady?.(job) === true))
          && (!store.requiresHelperAccess?.(job.spec.id) || features.includes("job-access") && !store.executionStore.cancelRequested(job.spec.id))
          && (!job.spec.worktree || runtime?.registration.features?.includes(PROJECT_WORKTREE_FEATURE) === true && features.includes(PROJECT_WORKTREE_FEATURE))
          && (job.spec.run.kind !== "project-operation" || features.includes(PROJECT_OPERATIONS_FEATURE)
            && (!job.spec.run.registration.hub_delivery || runtime?.registration.features?.includes(HUB_GIT_DELIVERY_FEATURE) === true && features.includes(HUB_GIT_DELIVERY_FEATURE))
            && (!job.spec.run.registration.github_app || runtime?.registration.features?.includes(PROJECT_DELIVERY_SETUP_FEATURE) === true
              && features.includes(PROJECT_DELIVERY_SETUP_FEATURE)))
          && (!job.spec.worktree?.managed_git && !(job.spec.run.kind === "project-operation" && job.spec.run.registration.kind === "publish")
            || runtime?.registration.features?.includes(MANAGED_GIT_FEATURE) === true && features.includes(MANAGED_GIT_FEATURE))
          && (features.includes(JOB_ACCOUNT_FEATURE) || !store.jobActivity.account(job.spec.id)),
        project: store.projectForJob,
        limit: store.projectConcurrency,
        quota: job => store.agentConcurrency.admit(job),
        managedRoutines,
      });
      if (!managedRoutines) sync.routines = [];
      if (!features.includes(AGENT_ADMISSION_FEATURE) && runtime?.registration.features?.includes(RUNTIME_CONCURRENCY_FEATURE)
        && features.includes(RUNTIME_CONCURRENCY_FEATURE)) sync.max_concurrent = null;
      if (runtime) {
        const update = store.runtimeUpdates.directive(runtime);
        if (update) sync.update = update;
      }
      if (features.includes(JOB_ACCOUNT_FEATURE)) {
        const accounts = sync.jobs.flatMap(spec => {
          const binding = store.jobActivity.account(spec.id);
          return binding ? [binding] : [];
        });
        if (accounts.length) sync.accounts = accounts;
      } else {
        sync.jobs = sync.jobs.filter(spec => !store.jobActivity.account(spec.id));
      }
      if (features.includes("job-access")) {
        sync.access = sync.jobs.flatMap(spec => { const access = store.issueJobAccess(spec, now); return access ? [access] : []; });
      }
      if (runtime && features.includes(DEVICE_FILES_FEATURE) && heartbeat.files) {
        const query = deviceFiles(store).sync(identity.actor.id,heartbeat.files,features.includes(DEVICE_CONTENT_FEATURE));
        if(query) sync.file_query=query;
      }
      return Response.json(RuntimeSync.parse(sync));
    })();
  } catch (cause) {
    execution = cause instanceof HubError ? cause.code : "INTERNAL";
    throw cause;
  } finally {
    // 心跳每隔几秒一次，查询列表也很频繁：成功放行的不记审计（与 P1-2"查询放行不必记"一致），
    // 否则审计表会被心跳淹没。拒绝、失败与登记照常记录。
    const routine = operation !== "runtime.register" && decision.result === "allow" && execution === "applied";
    if (!routine) store.audit(identity, operation, decision.result, undefined, execution);
  }
}
