import { uploadReading } from "./reading-upload.ts";
import { readingAPI } from "./reader.ts";
import { RuntimeProjectOperations } from "./project-operations.ts";
import { ConnectionAuth } from "./native/connection-auth.ts";
import {runNativeChannel} from "./native/channel.ts";
import { publishClaudeUsage } from "./claude-usage.ts";
import { withLanguage, text as msg } from "./messages.ts";
import { SudoGate } from "./sudo.ts";
import { privateFile } from "./service.ts";
import { join } from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { HUB_GIT_DELIVERY_FEATURE, AGENT_ADMISSION_FEATURE, JOB_ACCOUNT_FEATURE, JOB_ACTIVITY_FEATURE, MANAGED_GIT_FEATURE, PROJECT_DELIVERY_SETUP_FEATURE, PROJECT_OPERATIONS_FEATURE, ProjectDeliveryDeviceProbe, PROJECT_WORKTREE_FEATURE, RUNTIME_CONCURRENCY_FEATURE, RuntimeConcurrency, RuntimeAck, RuntimeRegistered, RuntimeRegistration, RuntimeSync } from "@lumio/schema";
import type { RuntimeConfig } from "./config.ts";
import { detectEngines } from "./engines.ts";
import { FileSource } from "./file-index.ts";
import { DEVICE_FILES_FEATURE } from "@lumio/schema";
import { Queue } from "./queue.ts";
import { RuntimeJobActivity } from "./job-activity.ts";
import { jobEngineCapabilities } from "./job-engine-config.ts";
import { Executor } from "./executor.ts";
import { RoutinePlans } from "./routines.ts";
import { RuntimeArchives } from "./archive.ts";
import { acquireStateLease } from "@lumio/storage";
import type { ArchiveDelivery } from "./archive.ts";
import { SelfUpdate } from "./self-update.ts";
import { detectInstall, helperCompatible, UpdateInstall, updatePlatform, UPDATE_EXIT_CODE } from "./update-install.ts";
import { version } from "./version.ts";

class Wake {
  private listeners = new Set<() => void>();
  private pending = false;
  notify() { if (!this.listeners.size) this.pending = true; for (const listener of this.listeners) listener(); }
  async wait(ms: number, signal: AbortSignal) {
    if (signal.aborted) return;
    if (this.pending) { this.pending = false; return; }
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.listeners.delete(done); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms);
      this.listeners.add(done); signal.addEventListener("abort", done, { once: true });
    });
  }
}
async function runRuntimeInstance(config: RuntimeConfig, options: {
  signal: AbortSignal;
  log?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** 例行任务用的时钟（测试注入）。 */
  now?: () => Date;
  archive?: ArchiveDelivery;
}): Promise<void> {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([options.signal, shutdown.signal]);
  const log = options.log ?? console.log;
  const fetcher = options.fetch ?? globalThis.fetch;
  const events = new Wake(), deliveries = new Wake(), archiveWake = new Wake();
  const wait = options.sleep ?? ((milliseconds, signal) => events.wait(milliseconds, signal));
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const platform = updatePlatform(), install = await detectInstall({ env: options.env });
  const helper = config.sudoCommand.length ? await helperCompatible(config.sudoCommand, version) : false;
  if (config.sudoCommand.length && !helper) { log("Privileged helper version mismatch; run sudo lumio runtime install-sudo-helper"); config = { ...config, sudoCommand: [] }; }
  const updater: SelfUpdate | undefined = platform ? new SelfUpdate({ ...config, platform, install, version, binary: process.execPath, fetch: fetcher,
    beforeSwitch: async target => {
      try {
        const latest = await post("/v1/runtime/sync", { ...queue.heartbeat(), update: updater!.heartbeat() }, RuntimeSync);
        return latest.update?.version === target && !latest.update.hold;
      } catch { return true; /* Verified staged updates can finish while Hub is temporarily unreachable. */ }
    },
    restart: () => { process.exitCode = UPDATE_EXIT_CODE; shutdown.abort(); } }) : undefined;
  await updater?.open();
  const env = options.env ?? process.env;
  const projectOperations = RuntimeProjectOperations.open(env.LUMIO_PROJECT_OPERATIONS_FILE, env, config.stateDir, send, fetcher);
  if (projectOperations?.dedicated) config = { ...config, allowedCommands: [], sudoCommand: [] };
  const apiReader = !projectOperations?.dedicated && readingAPI(env);
  const registration = RuntimeRegistration.parse({ ...config.registration, engines: projectOperations?.dedicated ? [] : await detectEngines(options.env),
    ...(apiReader ? {reading_api_fingerprint:apiReader.fingerprint} : {}),
    ...(platform ? { version, platform, install } : {}),
    features: ["stage_permissions", "hooks", "permission_request", ...(helper && !projectOperations?.dedicated ? ["privileged_helper" as const] : []),
      ...(platform ? ["self_update" as const] : [])] });
  const queue = new Queue(config.stateDir);
  const plans = new RoutinePlans(queue);
  const activity = new RuntimeJobActivity(queue, send);
  const activityWake = new Wake();
  const archives = options.archive ?? new RuntimeArchives(config, queue, fetcher, log);
  const now = options.now ?? (() => new Date());
  let actor: string | undefined;
  const sudo = new SudoGate(config, queue, () => actor, fetcher, signal, log);
  const accounts = !projectOperations?.dedicated && env.LUMIO_NATIVE_SESSIONS === "1" ? new ConnectionAuth(config.stateDir, { codex: env.LUMIO_NATIVE_CODEX }) : undefined;
  const executor = new Executor(queue, config, options.env ?? process.env, () => { events.notify(); deliveries.notify(); archiveWake.notify(); }, registration.engines, sudo, activity, accounts, projectOperations);
  let registered = false, disconnected = false, activityNegotiated = false, accountNegotiated = false, setupNegotiated = false;
  let reportingProbes: Promise<void> | undefined;
  let nextActivityRegistration = 0;
  let concurrency: { override: number | null; effective: number } | undefined;
  const concurrencyFile = join(config.stateDir, "job-concurrency.json");
  const savedConcurrency = RuntimeConcurrency.nullable().safeParse(
    await readFile(concurrencyFile, "utf8").then(value => JSON.parse(value)).catch(() => undefined));
  if (savedConcurrency.success) concurrency = { override: savedConcurrency.data, effective: executor.setConcurrency(savedConcurrency.data) };
  let managedAdmission = true;
  let fileChannel = false;
  const files = new FileSource(config.stateDir);
  const projectFeatures = () => (projectOperations?.dedicated ? "" : ", file-search-v1, file-content-v1, reading, reading_split"
    + (accounts && process.platform === "darwin" ? ", reading_codex" : "")
    + (apiReader ? ", reading_api" : "")) + `, ${AGENT_ADMISSION_FEATURE}, ${RUNTIME_CONCURRENCY_FEATURE}`
    + (projectOperations?.entries.length ? `, ${PROJECT_OPERATIONS_FEATURE}` : "")
    + (projectOperations && !projectOperations.dedicated ? `, ${HUB_GIT_DELIVERY_FEATURE}` : "")
    + (Bun.which("git", { PATH: env.PATH ?? "" }) ? `, ${PROJECT_WORKTREE_FEATURE}, ${MANAGED_GIT_FEATURE}, ${PROJECT_DELIVERY_SETUP_FEATURE}` : "");
  let backoff = Math.min(config.pollSeconds, 60);
  async function send(path: string, body: unknown) {
    return fetcher(`${config.url}${path}`, {
      method: "POST", headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json", ...(path === "/v1/runtime/sync" ? { "X-Lumio-Features": (accountNegotiated ? `job-access, ${JOB_ACCOUNT_FEATURE}` : "job-access") + projectFeatures() } : path === "/v1/runtime/register" ? { "X-Lumio-Features": (accounts ? `${JOB_ACTIVITY_FEATURE}, ${JOB_ACCOUNT_FEATURE}` : JOB_ACTIVITY_FEATURE) + projectFeatures() } : {}) },
      body: JSON.stringify(body), redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(path.endsWith("/hub-delivery") ? 210_000 : 10_000)]),
    });
  }
  async function post<T>(path: string, body: unknown, schema: { parse(value: unknown): T }): Promise<T> {
    const response = await send(path, body);
    if (!response.ok) throw new Error(msg("selftest.hub_request_failed"));
    return schema.parse(await response.json());
  }
  const retries = new Map<string, { at: number; delay: number }>();
  async function deliver() {
    const conflicts = new Set<string>();
    while (!signal.aborted) {
      await sudo.flush();
      let next = 60_000;
      for (const result of queue.outbox()) {
        if (signal.aborted) break;
        // Recovery results also wait for a successful ack before being delivered.
        if (conflicts.has(result.job) || !queue.jobs().find((j) => j.spec.id === result.job)?.acked) continue;
        const retry = retries.get(result.job);
        if (retry && retry.at > Date.now()) { next = Math.min(next, retry.at - Date.now()); continue; }
        try {
          const settled = await uploadReading(queue, result, send);
          const response = await send("/v1/runtime/results", settled);
          if (response.status === 200) { queue.delivered(result.job); retries.delete(result.job); }
          else if (response.status === 409) { conflicts.add(result.job); log(msg("runtime.job_result_conflict_409_retained_for_manual_handling", result.job)); }
          else throw new Error(msg("selftest.hub_request_failed"));
        } catch {
          if (signal.aborted) break;
          const delay = Math.min(retry ? retry.delay * 2 : config.pollSeconds, 60);
          retries.set(result.job, { delay, at: Date.now() + delay * 1000 }); next = Math.min(next, delay * 1000);
        }
      }
      await deliveries.wait(Math.max(1, next), signal);
    }
  }
  let delivering: Promise<void> | undefined;
  let archiving: Promise<void> | undefined;
  let publishing: Promise<void> | undefined;
  let deliveryFailure: unknown;
  let native:Promise<void>|undefined;
  let nativeBusy = () => false;
  let claudeUsage: Promise<void> | undefined;
  let nextClaudeUsage = 0;
  const claudeSentAt = new Map<string, string>();
  try {
    await sudo.start();
    await executor.recover();
    if (accounts) native = runNativeChannel(config, signal, env, { attach: busy => { nativeBusy = busy; }, switching: () => updater?.restarting ?? false }, accounts).catch(()=>{log(msg("native.channel_failed"));});
    delivering = deliver().catch((cause) => { deliveryFailure = cause; shutdown.abort(); });
    publishing = activity.run(signal, (ms, stopped) => activityWake.wait(ms, stopped)).catch(() => {});
    archiving = (async () => {
      while (!signal.aborted) {
        let next = Math.min(config.pollSeconds, 60) * 1000;
        try { next = await archives.flush(signal); }
        catch { if (!signal.aborted) log(msg("runtime.file_archiving_interrupted_original_logs_and_pending_records_retaine")); }
        await archiveWake.wait(Math.max(1, next), signal);
      }
    })();
    while (!signal.aborted) {
      let delay = config.pollSeconds;
      let justAcked = false;
      try {
        if (!registered) {
          updater?.resetNegotiation();
          const entries = projectOperations?.entries.map(entry => entry.public) ?? [];
          const announce = (values: typeof entries) => values.length
            ? { ...registration, project_operations: values, features: [...registration.features ?? [], PROJECT_OPERATIONS_FEATURE] }
            : registration;
          let response = await send("/v1/runtime/register", announce(entries));
          if (entries.some(entry => entry.hub_delivery) && response.status === 400) {
            await response.body?.cancel();
            response = await send("/v1/runtime/register", announce(entries.filter(entry => !entry.hub_delivery)));
          }
          if (entries.length && response.status === 400) {
            await response.body?.cancel();
            response = await send("/v1/runtime/register", registration);
          }
          if (!response.ok) throw new Error(msg("selftest.hub_request_failed"));
          const info = RuntimeRegistered.parse(await response.json());
          actor = info.actor;
          managedAdmission = info.registration.features?.includes(AGENT_ADMISSION_FEATURE) === true;
          if (managedAdmission) {
            concurrency = undefined;
            executor.useHubAdmission();
          } else if (!info.registration.features?.includes(RUNTIME_CONCURRENCY_FEATURE)) {
            concurrency = undefined;
            executor.setConcurrency(null);
          }
          await privateFile(join(config.stateDir, "registered.json"), JSON.stringify(info));
          activity.disable();
          const features = response.headers.get("X-Lumio-Features")?.split(",").map(value => value.trim()) ?? [];
          activityNegotiated = features.includes(JOB_ACTIVITY_FEATURE);
          fileChannel=features.includes(DEVICE_FILES_FEATURE);
          setupNegotiated = features.includes(PROJECT_DELIVERY_SETUP_FEATURE);
          accountNegotiated = activityNegotiated && !!accounts && features.includes(JOB_ACCOUNT_FEATURE);
          nextActivityRegistration = 0;
          registered = true;
          log(msg("runtime.runtime_registered"));
          if (disconnected) {
            // The Hub is reachable again. Wake acknowledged outbox entries just like
            // archives. A 409 stays in conflicts and must never be replayed.
            retries.clear();
            deliveries.notify();
            log(msg("runtime.hub_connection_restored"));
          }
          disconnected = false;
          archives.retryNow(); archiveWake.notify();
        } else {
          const report = updater?.heartbeat();
          const fileState = fileChannel ? await files.heartbeat() : undefined;
          const sync = await post("/v1/runtime/sync", { ...queue.heartbeat(), ...(fileState && {files:fileState}), ...(managedAdmission ? { routine_offers: plans.offers(now()) } : {}), ...(report ? { update: report } : {}), ...(concurrency ? { concurrency } : {}) }, RuntimeSync);
          if(fileChannel){
            await files.accepted(sync.file_query);
            if(sync.file_query) delay=0;
            else if(fileState?.inventory) delay=Math.min(1,delay);
          }
          if (!managedAdmission && sync.max_concurrent !== undefined) {
            if (concurrency?.override !== sync.max_concurrent) await privateFile(concurrencyFile, JSON.stringify(sync.max_concurrent));
            concurrency = { override: sync.max_concurrent, effective: executor.setConcurrency(sync.max_concurrent) };
          }
          await updater?.install.confirm(version);
          queue.receive(sync.jobs, sync.access, sync.accounts);
          if (managedAdmission) plans.observeDeliveries(sync.jobs);
          const accepted = queue.jobs().filter((j) => !j.acked).map((j) => j.spec.id);
          if (accepted.length) {
            await post("/v1/runtime/ack", RuntimeAck.parse({ accepted }), RuntimeAck);
            queue.ack(accepted); deliveries.notify(); events.notify(); justAcked = true;
          }
          executor.cancel(sync.cancel);
          if (actor) plans.replace(sync.routines, actor, now());
          await updater?.reconcile(sync.update, () => queue.heartbeat().running.length > 0 || nativeBusy());
          if (setupNegotiated && projectOperations && !reportingProbes) {
            reportingProbes = (async () => {
              const probes = await post("/v2/runtime/delivery-setup/probes", {}, ProjectDeliveryDeviceProbe.array());
              for (const probe of probes) {
                if (signal.aborted) break;
                const prior = probe.prepare ? JSON.stringify(projectOperations.entries.map(entry => entry.public)) : undefined;
                const result = projectOperations.probe(probe);
                if (prior !== undefined && prior !== JSON.stringify(projectOperations.entries.map(entry => entry.public))) {
                  registered = false;
                  break; // Re-register before reporting a ready probe. Hub will redeliver its pending request.
                }
                await send("/v2/runtime/delivery-setup/report", { id: probe.id, result });
              }
            })().catch(() => {}).finally(() => { reportingProbes = undefined; });
          }
        }
        backoff = Math.min(config.pollSeconds, 60);
        if (registered && activityNegotiated && !activity.supported() && Date.now() >= nextActivityRegistration) {
        nextActivityRegistration = Date.now() + 5000;
        await activity.register(await jobEngineCapabilities(registration.engines, env, accountNegotiated)).catch(() => {});
        activityWake.notify();
      }
      if (!projectOperations?.dedicated && !claudeUsage && Date.now() >= nextClaudeUsage) {
          nextClaudeUsage = Date.now() + 15_000;
          claudeUsage = publishClaudeUsage(config, fetcher, signal, claudeSentAt).catch(() => {}).finally(() => { claudeUsage = undefined; });
        }
      } catch {
        if (signal.aborted) break;
        if (!disconnected) log(msg("runtime.hub_disconnected_retrying"));
        disconnected = true; registered = false;
        delay = backoff; backoff = Math.min(backoff * 2, 60);
      }
      // 例行任务到点就生成 Job，不论 Hub 是否在线（ADR 0019 第 6 节）。
      if (!updater?.draining && !signal.aborted) {
        if (!managedAdmission && plans.fire(now()).length) deliveries.notify();
        if (!justAcked) executor.pump();
      }
      try { await wait(delay * 1000, signal); } catch (cause) { if (!signal.aborted) throw cause; }
    }
  } finally {
    shutdown.abort();
    await executor.shutdown();
    await sudo.close();
    await delivering;
    await archiving;
    await publishing;
    await native;
    await claudeUsage;
    await updater?.close();
    queue.close();
  }
  if (deliveryFailure) throw deliveryFailure;
}

export async function runRuntime(config: RuntimeConfig, options: Parameters<typeof runRuntimeInstance>[1]): Promise<void> {
  const lease = await acquireStateLease(config.stateDir);
  try {
    // The lease is the only initialization before recovery; a second daemon must not consume attempts or replace a live program.
    const update = new UpdateInstall(config.stateDir, process.execPath);
    if (await update.startup(version, async () => {
      try {
        const response = await (options.fetch ?? fetch)(`${config.url}/health`, { redirect: "error", signal: AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]) });
        await response.body?.cancel(); return response.ok;
      } catch { return false; }
    })) { process.exitCode = UPDATE_EXIT_CODE; return; }
    await withLanguage("en", () => runRuntimeInstance(config, options));
  } finally { lease.close(); }
}
