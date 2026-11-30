import { createHash, randomBytes } from "node:crypto";
import { PROJECT_DELIVERY_SETUP_FEATURE, ProjectDeliveryDeviceProbe, ProjectDeliveryDeviceReport, ProjectDeliverySetupCommand,
  ProjectDeliverySetupView, type ProjectOperationRegistration, type RuntimeInfo } from "@lumio/schema";
import type { WorkService } from "@lumio/work";
import { githubProjectRepo, setupError, type GitHubProjectApp, type GitHubProjectBinding } from "./github-project-app.ts";
import type { ProjectOperations } from "./project-operations.ts";
import type { HubStore, Identity } from "./store.ts";
import { HubError } from "./errors.ts";

const roles = ["commit", "publish", "check"] as const;
type Role = typeof roles[number];
type Runner = { runtime: string; registration: ProjectOperationRegistration };
type CredentialTarget = ReturnType<ProjectOperations["githubScope"]>;
type Probe = { id: string; role: Role; runtime: string; result: ProjectDeliveryDeviceReport["result"] | "pending" };
type Connection = { project: string; owner: string; binding: string; device: string | null; setup: string | null; enabled: number };
type Setup = { expires: number; revision: number; workdir: string; repository: string; commit: Runner; publish: Runner; check: Runner; probes: Probe[] };
type OAuth = { project: string; owner: string; label: string; verifier: string; repo: string; expires: number };
const nonce = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const denied = () => new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });

export class ProjectDeliverySetup {
  constructor(private readonly store: HubStore, private readonly work: WorkService, private readonly operations: ProjectOperations,
    private readonly app: () => GitHubProjectApp | undefined, private readonly installer?: string) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS project_delivery_oauth(id TEXT PRIMARY KEY, payload TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS project_delivery_setup(
        project TEXT PRIMARY KEY, owner TEXT NOT NULL, binding TEXT NOT NULL, device TEXT, setup TEXT, enabled INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  private row(project: string) {
    return this.store.db.query<Connection, [string]>("SELECT * FROM project_delivery_setup WHERE project=?").get(project);
  }

  private owned(project: string, identity: Identity) {
    if (identity.actor.role !== "human") throw denied();
    const row = this.row(project);
    if (row && row.owner !== identity.actor.id) throw denied();
    return row;
  }

  private devices(now: Date) {
    return this.store.runtimes(now).filter(runtime => runtime.registration.features?.includes(PROJECT_DELIVERY_SETUP_FEATURE));
  }

  view(project: string, identity: Identity, now: Date) {
    const row = this.owned(project, identity);
    const value = this.work.project(project);
    const repo = githubProjectRepo(value.repo);
    const setup = row?.setup ? JSON.parse(row.setup) as Setup : undefined;
    const app = this.app();
    const available = !!app && !!repo;
    const binding = row ? JSON.parse(row.binding) as GitHubProjectBinding : undefined;
    const connected = !!binding && binding.repo.toLowerCase() === repo?.toLowerCase();
    const checks = setup?.probes.map(({ role, result }) => ({ role, result })) ?? [];
    const enabled = connected && row?.enabled && setup && this.policyMatches(project, setup, identity, now);
    const state = !connected || !row?.device ? "idle" : enabled ? "enabled" : !setup ? "install-required"
      : setup.expires <= now.valueOf() || checks.some(check => check.result !== "pending" && check.result !== "ready") ? "failed"
      : checks.every(check => check.result === "ready") ? "ready" : "probing";
    const defaultDevice = value.default_target?.split("@")[1];
    const devices = this.devices(now).filter(runtime => runtime.registration.engines.some(engine => engine.name === "codex" && engine.sandbox === "os"))
      .map(runtime => ({ id: runtime.actor, name: runtime.registration.name, online: runtime.online }));
    return ProjectDeliverySetupView.parse({
      github: available ? connected ? "connected" : "disconnected" : "unavailable",
      repository: connected ? "https://github.com/" + binding.repo : repo ? "https://github.com/" + repo : undefined,
      install_url: available ? app?.installationUrl : undefined,
      device_install_url: this.installer,
      device: row?.device ?? devices.find(device => device.name === defaultDevice)?.id, devices, state, checks,
    });
  }

  async command(project: string, raw: unknown, identity: Identity, now: Date) {
    const row = this.owned(project, identity);
    const current = this.work.project(project);
    const parsed = ProjectDeliverySetupCommand.safeParse(raw);
    if (!parsed.success) throw new HubError("INVALID", { key: "project-operation.invalid", args: [] });
    const command = parsed.data, repo = githubProjectRepo(current.repo);
    const app = this.app();
    if (command.action === "disconnect") {
      this.store.db.transaction(() => {
        this.store.db.query("DELETE FROM project_delivery_setup WHERE project=?").run(project);
        this.store.db.query("DELETE FROM project_delivery_oauth WHERE json_extract(payload,'$.project')=?").run(project);
        this.audit(identity, project, "disconnect");
      }).immediate();
      return this.view(project, identity, now);
    }
    if (!app || !repo) throw setupError("unavailable");
    if (command.action === "connect") {
      const state = nonce(), verifier = nonce(), expires = now.valueOf() + 10 * 60_000;
      this.store.db.transaction(() => {
        this.store.db.query("DELETE FROM project_delivery_oauth WHERE expires<=? OR (json_extract(payload,'$.project')=? AND json_extract(payload,'$.owner')=?)")
          .run(now.valueOf(), project, identity.actor.id);
        this.store.db.query("INSERT INTO project_delivery_oauth VALUES(?, ?, ?)").run(digest(state),
          JSON.stringify({ project, owner: identity.actor.id, label: identity.label, verifier, repo, expires } satisfies OAuth), expires);
      }).immediate();
      return ProjectDeliverySetupView.parse({ ...this.view(project, identity, now), authorize_url: app.authorizationUrl(state, digest(verifier)) });
    }
    if (command.action === "finish") {
      const id = digest(command.state);
      const pending = this.store.db.transaction(() => {
        const stored = this.store.db.query<{ payload: string }, [string]>("SELECT payload FROM project_delivery_oauth WHERE id=?").get(id);
        const pending = stored && JSON.parse(stored.payload) as OAuth;
        if (!pending || pending.project !== project || pending.owner !== identity.actor.id || pending.label !== identity.label
          || pending.expires <= now.valueOf() || pending.repo !== repo) throw setupError("changed");
        // Consume before the external exchange so a redirect cannot be replayed.
        const consumed = { ...pending, verifier: "" };
        if (!this.store.db.query("UPDATE project_delivery_oauth SET payload=? WHERE id=? AND payload=?")
          .run(JSON.stringify(consumed), id, stored!.payload).changes || !pending.verifier) throw setupError("changed");
        return pending;
      }).immediate();
      const binding = await app.connect(repo, command.code, pending.verifier, now);
      this.store.db.transaction(() => {
        const latest = this.owned(project, identity);
        if (githubProjectRepo(this.work.project(project).repo) !== repo || binding.repo.toLowerCase() !== repo.toLowerCase()
          || !this.store.db.query("DELETE FROM project_delivery_oauth WHERE id=?").run(id).changes) throw setupError("changed");
        const same = latest && JSON.stringify(binding) === latest.binding;
        this.store.db.query("INSERT INTO project_delivery_setup VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET binding=excluded.binding, device=excluded.device, setup=excluded.setup, enabled=excluded.enabled")
          .run(project, identity.actor.id, JSON.stringify(binding), same ? latest.device : null, same ? latest.setup : null, same ? latest.enabled : 0);
        this.audit(identity, project, "connect");
      }).immediate();
      return this.view(project, identity, now);
    }
    if (!row || !(JSON.parse(row.binding) as GitHubProjectBinding).repo
      || (JSON.parse(row.binding) as GitHubProjectBinding).repo.toLowerCase() !== repo.toLowerCase()) throw setupError("changed");
    if (command.action === "prepare") {
      if (row.enabled && row.setup && this.policyMatches(project, JSON.parse(row.setup) as Setup, identity, now)) throw setupError("changed");
      this.prepare(row, current, command.device, identity, now);
    } else {
      this.checkReadiness(row, current, now);
      await app.credential(JSON.parse(row.binding) as GitHubProjectBinding, "read", now);
      const latest = this.owned(project, identity);
      const updated = this.work.project(project);
      if (!latest || latest.binding !== row.binding || latest.setup !== row.setup || latest.enabled !== row.enabled
        || githubProjectRepo(updated.repo) !== repo) throw setupError("changed");
      this.enable(latest, updated, command.auto_merge, command.merge_stage, identity, now);
    }
    return this.view(project, identity, now);
  }

  private select(runtime: RuntimeInfo, kind: Role, binding: GitHubProjectBinding, repository?: string): Runner | undefined {
    if (!runtime.online) return;
    const found = runtime.registration.project_operations?.find(entry => entry.kind === kind && entry.ready
      && (!repository || repository === entry.repository) && githubProjectRepo(entry.repository)?.toLowerCase() === binding.repo.toLowerCase()
      && (kind === "commit" || entry.github_app) && (kind !== "publish" || entry.main === binding.main));
    if (found) return { runtime: runtime.actor, registration: found };
  }

  private prepare(row: Connection, project: ReturnType<WorkService["project"]>, device: string, identity: Identity, now: Date) {
    const runtimes = this.devices(now);
    const dev = runtimes.find(runtime => runtime.actor === device && runtime.online
      && runtime.registration.engines.some(engine => engine.name === "codex" && engine.sandbox === "os"));
    if (!dev || !project.workdir || !project.auto_worktree) throw setupError("device");
    const binding = JSON.parse(row.binding) as GitHubProjectBinding;
    const commit = this.select(dev, "commit", binding);
    const repository = commit?.registration.repository;
    const dedicated = (kind: "publish" | "check") => {
      const name = dev.registration.name + "-" + (kind === "publish" ? "delivery" : "check");
      const available = runtimes.filter(runtime => runtime.registration.name === name && !runtime.registration.engines.length)
        .flatMap(runtime => this.select(runtime, kind, binding, repository) ?? []);
      return available.length === 1 ? available[0] : undefined;
    };
    const publish = dedicated("publish"), check = dedicated("check");
    let setup: Setup | undefined;
    if (repository && commit && publish && check && publish.runtime !== check.runtime) {
      const entries = { commit, publish, check };
      const revision = this.operations.settings(project.id, identity, now).policy?.revision ?? 0;
      setup = { ...entries, repository, workdir: project.workdir, revision, expires: now.valueOf() + 10 * 60_000,
        probes: roles.map(role => ({ id: nonce(), role, runtime: entries[role].runtime, result: "pending" })) };
    }
    this.store.db.query("UPDATE project_delivery_setup SET device=?,setup=?,enabled=0 WHERE project=? AND owner=?")
      .run(device, setup ? JSON.stringify(setup) : null, project.id, identity.actor.id);
    this.audit(identity, project.id, "prepare");
  }

  poll(identity: Identity, now: Date) {
    if (identity.actor.role !== "runtime") throw denied();
    const rows = this.store.db.query<Connection, []>("SELECT * FROM project_delivery_setup WHERE setup IS NOT NULL AND enabled=0").all();
    return rows.flatMap(row => {
      const setup = JSON.parse(row.setup!) as Setup;
      if (setup.expires <= now.valueOf()) return [];
      return setup.probes.filter(probe => probe.runtime === identity.actor.id && probe.result === "pending").map(({ id, role }) => {
        const registration = setup[role].registration;
        return ProjectDeliveryDeviceProbe.parse({ id, role, repository: setup.repository, entry: registration.entry,
          entry_version: registration.entry_version, ...(role === "commit" ? { workdir: setup.workdir } : {}) });
      });
    }).slice(0, 16);
  }

  report(raw: unknown, identity: Identity, now: Date) {
    if (identity.actor.role !== "runtime") throw denied();
    const reported = ProjectDeliveryDeviceReport.safeParse(raw);
    if (!reported.success) throw setupError("device");
    return this.store.db.transaction(() => {
      const rows = this.store.db.query<Connection, []>("SELECT * FROM project_delivery_setup WHERE setup IS NOT NULL AND enabled=0").all();
      for (const row of rows) {
        const setup = JSON.parse(row.setup!) as Setup;
        const probe = setup.probes.find(probe => probe.id === reported.data.id && probe.runtime === identity.actor.id);
        if (!probe || setup.expires <= now.valueOf()) continue;
        if (probe.result !== "pending" && probe.result !== reported.data.result) throw setupError("changed");
        probe.result = reported.data.result;
        this.store.db.query("UPDATE project_delivery_setup SET setup=? WHERE project=?").run(JSON.stringify(setup), row.project);
        return { accepted: true };
      }
      throw setupError("changed");
    }).immediate();
  }

  private policyMatches(project: string, setup: Setup, identity: Identity, now: Date) {
    const policy = this.operations.settings(project, identity, now).policy;
    return policy?.repository === setup.repository && policy.allow_task_commit && roles.filter(role => role !== "commit").every(role => {
      const runner = role === "publish" ? policy.delivery : policy.check;
      const chosen = setup[role];
      return runner?.runtime === chosen.runtime && runner.entry === chosen.registration.entry && runner.entry_version === chosen.registration.entry_version;
    });
  }

  private checkReadiness(row: Connection, project: ReturnType<WorkService["project"]>, now: Date) {
    const setup = row.setup ? JSON.parse(row.setup) as Setup : undefined;
    if (!setup || setup.expires <= now.valueOf() || setup.probes.some(probe => probe.result !== "ready")
      || !project.auto_worktree || project.workdir !== setup.workdir) throw setupError("device");
    return setup;
  }

  private enable(row: Connection, project: ReturnType<WorkService["project"]>, merge: boolean, stage: string | undefined, identity: Identity, now: Date) {
    const setup = this.checkReadiness(row, project, now);
    this.store.db.transaction(() => {
      const old = this.operations.settings(project.id, identity, now).policy;
      if ((old?.revision ?? 0) !== setup.revision) throw setupError("changed");
      const runtimes = this.devices(now);
      for (const role of roles) {
        const { runtime, registration } = setup[role];
        const live = runtimes.some(entry => entry.actor === runtime && entry.online
          && entry.registration.project_operations?.some(value => JSON.stringify(value) === JSON.stringify(registration)));
        if (!live) throw setupError("device");
      }
      const { runtime, registration } = setup.publish;
      const check = setup.check.registration;
      this.operations.savePolicy(project.id, { expected_revision: setup.revision, policy: {
        repository: setup.repository, allow_task_commit: true,
        delivery: { runtime, entry: registration.entry, entry_version: registration.entry_version, main: registration.main, auto_merge: merge,
          ...(merge && stage ? { merge_stage: stage } : {}) },
        check: { runtime: setup.check.runtime, entry: check.entry, entry_version: check.entry_version },
        deploy: old?.repository === setup.repository ? old.deploy : [],
      } }, identity, now);
      this.store.db.query("UPDATE project_delivery_setup SET enabled=1 WHERE project=?").run(project.id);
      this.audit(identity, project.id, "enable");
    }).immediate();
  }

  private audit(identity: Identity, project: string, action: string) {
    this.store.audit(identity, JSON.stringify({ operation: "delivery-setup." + action, project }), "allow", undefined, "applied");
  }

  private connected(target: CredentialTarget) {
    const { project, repository, scope, runtime, registration } = target;
    const row = this.row(project);
    if (!this.app() || !row?.enabled || !row.setup || githubProjectRepo(repository)?.toLowerCase() !== (JSON.parse(row.binding) as GitHubProjectBinding).repo.toLowerCase()
      || githubProjectRepo(this.work.project(project).repo)?.toLowerCase() !== githubProjectRepo(repository)?.toLowerCase()) throw setupError("changed");
    const runner = (JSON.parse(row.setup) as Setup)[scope === "write" ? "publish" : "check"];
    if (runner.runtime !== runtime || JSON.stringify(runner.registration) !== JSON.stringify(registration)) throw denied();
    return row;
  }

  requireConnection(target: CredentialTarget) { this.connected(target); }

  async mint(target: CredentialTarget, now: Date) {
    const row = this.connected(target);
    const app = this.app();
    if (!app) throw setupError("changed");
    const token = await app.credential(JSON.parse(row.binding) as GitHubProjectBinding, target.scope, now);
    const latest = this.connected(target);
    if (latest.binding !== row.binding || latest.setup !== row.setup) throw setupError("changed");
    return token;
  }
}
