import { useEffect, useState } from "react";
import type { AgentConcurrencyUpdate, CaptureProxySettings, ClientInvite, GitHubAccountView, ImageHostingSettings, InstanceGitHubView, WorkProject } from "@lumio/schema";
import { newRequestId, workPatchCommand } from "../commands.ts";
import { lang, t } from "../i18n.ts";
import { IPHONE_SHORTCUTS, isIOSDevice, pairingUrl, phoneHubDefault, shortcutInstallUrl, unreachableFromPhone } from "../iphone-setup.ts";
import { githubAccountPending } from "../github-settings.ts";
import { instancePendingKey } from "../instance-github.ts";
import { jobInteractionStatus } from "../job-interaction-settings.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Field, Group, Read, RouteLink, useAction } from "./ui.tsx";

export function ExecutionSettings() {
  const { session, revision, active, navigate } = useWorkspace();
  const concurrency = useResource("concurrency", revision, () => session.client.agentConcurrency(), active);
  const projects = useResource("projects", revision, () => session.client.workProjects(), active);
  const capabilities = useResource("capabilities", revision, () => Promise.all([
    session.client.runtimes(), session.client.jobActivityCapabilities(),
  ]), active);
  return <div className="rx-stack">
    <Group title={t("Agent concurrency defaults")}>
      <Read resource={concurrency}>{rows => rows.map(row => <AgentLimit key={JSON.stringify(row.target)} row={row} saved={concurrency.replace} />)}</Read>
    </Group>
    <Group title={t("Project concurrency")}>
      <Read resource={projects}>{rows => rows.map(project => <ProjectLimit key={project.id} project={project}
        saved={changed => projects.replace(rows.map(item => item.id === changed.id ? changed : item))} />)}</Read>
    </Group>
    <Group title={t("Task execution")}>
      <Read resource={capabilities}>{([runtimes, reported]) => runtimes.flatMap(runtime => runtime.registration.engines.map(engine => {
        const device = reported.find(item => item.runtime === runtime.actor);
        const capability = device?.engines.find(item => item.engine === engine.name && item.version === engine.version);
        return <div key={runtime.actor + engine.name} className="rx-entry">
          <strong>{engine.name} @ {runtime.registration.name}</strong>
          <p>{t(jobInteractionStatus(runtime.online && (device?.online ?? true), capability, device?.codex_connections?.length))}</p>
        </div>;
      }))}</Read>
      <RouteLink section="execution" id="devices" navigate={navigate}>{t("Devices")}</RouteLink>
    </Group>
  </div>;
}

type Concurrency = Awaited<ReturnType<ReturnType<typeof useWorkspace>["session"]["client"]["agentConcurrency"]>>;
function AgentLimit({ row, saved }: { row: Concurrency[number]; saved(value: Concurrency): void }) {
  const { session } = useWorkspace();
  const action = useAction();
  const [limit, setLimit] = useState<string>();
  const [group, setGroup] = useState<string>();
  useDirty("concurrency:" + JSON.stringify(row.target), action.busy || limit !== undefined || group !== undefined);
  return <form className="rx-entry rx-form" onSubmit={event => {
    event.preventDefault();
    const input: AgentConcurrencyUpdate = { target: row.target, group: (group ?? row.group)?.trim() || null,
      max_concurrent: limit === undefined ? row.uses_default ? null : row.max_concurrent : limit ? Number(limit) : null };
    void action.run(() => session.client.setAgentConcurrency(input), result => { saved(result); setGroup(undefined); setLimit(undefined); });
  }}>
    <strong>{row.name}</strong>
    <div className="rx-fields">
      <Field label={t("Concurrency limit")}><input type="number" min={1} value={limit ?? (row.uses_default ? "" : row.max_concurrent)} placeholder={String(row.max_concurrent)}
        onChange={event => setLimit(event.target.value)} /></Field>
      <Field label={t("Quota group")}><input value={group ?? row.group ?? ""} onChange={event => setGroup(event.target.value)} /></Field>
    </div>
    <Button type="submit" disabled={action.busy || limit === undefined && group === undefined}>{t("Save")}</Button>
    {action.alert}
  </form>;
}

function ProjectLimit({ project, saved }: { project: WorkProject; saved(value: WorkProject): void }) {
  const { session } = useWorkspace();
  const action = useAction();
  const [value, setValue] = useState<string>();
  const [seen, setSeen] = useState(project);
  useDirty("project-limit:" + project.id, value !== undefined || action.busy);
  return <form className="rx-entry rx-actions" onSubmit={event => {
    event.preventDefault();
    if (value === undefined) return;
    const request = workPatchCommand(seen, { max_concurrent: value ? Number(value) : null });
    if (!request) { setValue(undefined); return; }
    void action.run(() => session.client.workCommand(request), result => {
      if (result.kind === "project") saved(result.project);
      setValue(undefined);
    });
  }}>
    <Field label={project.title}><input type="number" min={1} value={value ?? project.max_concurrent ?? ""}
      onChange={event => { if (value === undefined) setSeen(project); setValue(event.target.value); }} /></Field>
    <Button type="submit" disabled={action.busy || value === undefined}>{t("Save")}</Button>
    {action.alert}
  </form>;
}

export function GitHub() {
  const { session, active, revision, navigate } = useWorkspace();
  const account = useResource("github", revision, () => session.client.githubAccount(), active);
  const app = useResource("github-app", revision, () => session.client.instanceGitHub("settings"), active);
  const action = useAction();
  useEffect(() => {
    function update() { void session.client.githubAccount().then(account.replace, () => {}); }
    window.addEventListener("lumio-github-updated", update);
    return () => window.removeEventListener("lumio-github-updated", update);
  }, [session, account.replace]);
  function connect() {
    void action.run(() => session.client.githubAccount({ action: "connect" }), value => {
      account.replace(value);
      if (value.authorize_url) {
        const state = new URL(value.authorize_url).searchParams.get("state");
        if (!state) return;
        sessionStorage.setItem(githubAccountPending, state + "/settings");
        location.assign(value.authorize_url);
      }
    });
  }
  function disconnect(fingerprint: NonNullable<GitHubAccountView["fingerprint"]>) {
    if (window.confirm(t("Disconnect GitHub?"))) void action.run(() => session.client.githubAccount({ action: "disconnect", fingerprint }), account.replace);
  }
  return <div className="rx-stack">
    <Group title="GitHub">
      <Read resource={account}>{value => <div className="rx-entry">
        <p>{value.login ?? t(value.status)}</p>
        <div className="rx-actions">
          {value.status === "connected" && value.fingerprint && <Button disabled={action.busy} onClick={() => disconnect(value.fingerprint!)}>{t("Disconnect")}</Button>}
          {["disconnected", "reconnect", "connected"].includes(value.status) && <Button disabled={action.busy} onClick={connect}>{t("Connect GitHub")}</Button>}
          {value.install_url && <a href={value.install_url} rel="noreferrer">{t("Install GitHub App")}</a>}
        </div>
        {value.projects.map(item => <RouteLink key={item.id} section="work" id={item.id} navigate={navigate}>{item.title}</RouteLink>)}
      </div>}</Read>
      {action.alert}
    </Group>
    <Read resource={app}>{value => <GitHubApp value={value} saved={app.replace} />}</Read>
  </div>;
}

function GitHubApp({ value, saved }: { value: InstanceGitHubView; saved(value: InstanceGitHubView): void }) {
  const { session } = useWorkspace();
  const [owner, setOwner] = useState("");
  const [organization, setOrganization] = useState(false);
  const action = useAction();
  useDirty("github:app", !!owner || action.busy);
  return <Group title={t("GitHub App")}>
    <p className="rx-note">{t(value.status)}</p>
    {value.authorize_url && <a href={value.authorize_url} rel="noreferrer">{t("Continue on GitHub")}</a>}
    {value.status === "unconfigured" && <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      void action.run(() => session.client.instanceGitHub("settings", { action: "register", owner, organization }), result => {
        saved(result); setOwner("");
        const state = result.registration_state ?? (result.authorize_url && new URL(result.authorize_url).searchParams.get("state"));
        if (state) {
          sessionStorage.setItem(instancePendingKey, state + "/settings");
          location.assign(result.authorize_url ?? "/github-app/register?state=" + encodeURIComponent(state));
        }
      });
    }}>
      <Field label={t("GitHub owner")}><input required value={owner} onChange={event => setOwner(event.target.value)} /></Field>
      <label className="rx-check"><input type="checkbox" checked={organization} onChange={event => setOrganization(event.target.checked)} />{t("Organization")}</label>
      <Button type="submit" disabled={action.busy || !owner.trim()}>{t("Register GitHub App")}</Button>
    </form>}
    {["exchange-failed", "verify-failed", "save-pending"].includes(value.status) &&
      <Button disabled={action.busy} onClick={() => void action.run(() => session.client.instanceGitHub("settings", { action: "retry" }), saved)}>{t("Retry")}</Button>}
    {action.alert}
  </Group>;
}

export function CaptureSettings() {
  const { session, revision, active } = useWorkspace();
  const proxy = useResource("capture-proxy", revision, () => session.client.captureProxySettings(), active);
  const [invite, setInvite] = useState<{ kind: string; value: ClientInvite }>();
  const [address, setAddress] = useState("");
  const action = useAction();
  const phone = isIOSDevice(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);
  const choices = [["browser", "Browser extension"], ["desktop", "Lumio Capture for Mac"], ["iphone", "iPhone"]] as const;
  return <div className="rx-stack">
    <Group title={t("Devices")}>
      {choices.map(([kind, label]) => <details key={kind} className="rx-entry"><summary>{t(label)}</summary>
        {kind === "iphone" && <div className="rx-actions">{IPHONE_SHORTCUTS.map(item =>
          <a key={item.name} href={shortcutInstallUrl(item.name)} rel="noreferrer">{item.name}</a>)}</div>}
        <Button disabled={action.busy} onClick={() => void action.run(() => session.client.clientInvite(kind + "@" + new Date().toISOString().slice(0, 10)), value => {
          setInvite({ kind, value }); setAddress(phoneHubDefault(value.hub_url, location.origin));
        })}>{t(kind === "iphone" ? "Create pairing link" : "Create pairing code")}</Button>
        {invite?.kind === kind && <div className="rx-form" role="status">
          {kind === "iphone" ? <>
            <Field label={t("Hub address the iPhone can reach")}><input type="url" value={address} onChange={event => setAddress(event.target.value)} /></Field>
            {!unreachableFromPhone(address) && <a href={pairingUrl(address, invite.value.code, lang())}>
              {t(phone ? "Pair this iPhone" : "Pair an iPhone")}</a>}
          </> : <><p>{invite.value.hub_url}</p><output>{invite.value.code}</output></>}
          <small>{t("Expires")} · {invite.value.expires}</small>
        </div>}
      </details>)}
      {action.alert}
    </Group>
    <Read resource={proxy}>{value => <ProxySettings value={value} saved={proxy.replace} />}</Read>
  </div>;
}

function ProxySettings({ value, saved }: { value: CaptureProxySettings; saved(value: CaptureProxySettings): void }) {
  const { session } = useWorkspace();
  const action = useAction();
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState(value.mode);
  useDirty("capture:proxy", dirty || action.busy);
  return <Group title={t("Capture proxy")}>
    <form className="rx-form" onChange={() => setDirty(true)} onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const url = String(fields.get("url") ?? "").trim();
      const bypass = String(fields.get("bypass") ?? "").trim();
      const expected_revision = value.revision;
      void action.run(() => session.client.saveCaptureProxySettings(mode === "environment" ? { expected_revision, mode }
        : { expected_revision, mode, proxy_url: url || undefined, no_proxy: bypass }), updated => {
        setDirty(false); saved(updated);
      });
    }}>
      <Field label={t("Mode")}><select value={mode} onChange={event => setMode(event.target.value === "custom" ? "custom" : "environment")}>
        <option value="environment">{t("Follow the Hub environment")}</option><option value="custom">{t("Use a custom proxy")}</option>
      </select></Field>
      {mode === "custom" && <>
        <Field label={t("Proxy URL")}><input name="url" type="password" autoComplete="off" placeholder={value.mode === "custom" ? value.proxy_origin : undefined} /></Field>
        <Field label="NO_PROXY"><input name="bypass" defaultValue={value.mode === "custom" ? value.no_proxy : ""} /></Field>
      </>}
      <Button type="submit" disabled={!dirty || action.busy}>{t("Save")}</Button>
      {action.alert}
    </form>
  </Group>;
}

export function HostingSettings() {
  const { session, active, revision } = useWorkspace();
  const hosting = useResource("image-hosting", revision, () => session.client.imageHostingSettings(), active);
  return <Read resource={hosting}>{value => <Hosting key={value.revision} value={value} saved={hosting.replace} />}</Read>;
}

function Hosting({ value, saved }: { value: ImageHostingSettings; saved(value: ImageHostingSettings): void }) {
  const { session } = useWorkspace();
  const action = useAction();
  const [origins, setOrigins] = useState(value.preview_origins.join("\n"));
  useDirty("images:origins", origins !== value.preview_origins.join("\n") || action.busy);
  return <Group title={t("Image hosting")}>
    <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      void action.run(() => session.client.saveImageHosting({ expected_revision: value.revision,
        preview_origins: origins.split("\n").map(origin => origin.trim()).filter(Boolean), destination: value.destination }), saved);
    }}>
      <Field label={t("Preview origins")}><textarea value={origins} onChange={event => setOrigins(event.target.value)} rows={3} /></Field>
      {value.destination && <p className="rx-note">{value.destination.label} · {value.destination.kind}</p>}
      <Button type="submit" disabled={action.busy || origins === value.preview_origins.join("\n")}>{t("Save")}</Button>
      {action.alert}
    </form>
  </Group>;
}
