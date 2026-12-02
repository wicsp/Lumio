import { useState } from "react";
import type { AgentConcurrencyUpdate, ClientInvite, WorkProject } from "@lumio/schema";
import { workPatchCommand } from "../commands.ts";
import { lang, t } from "../i18n.ts";
import { IPHONE_SHORTCUTS, isIOSDevice, pairingUrl, phoneHubDefault, shortcutInstallUrl, unreachableFromPhone } from "../iphone-setup.ts";
import { jobInteractionStatus } from "../job-interaction-settings.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { CaptureProxy, InboxCardSettings } from "./shared-settings.tsx";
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

export function CaptureSettings() {
  const { session } = useWorkspace();
  const [invite, setInvite] = useState<{ kind: string; value: ClientInvite }>();
  const [address, setAddress] = useState("");
  const action = useAction();
  const phone = isIOSDevice(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);
  const choices = [["browser", "Browser extension"], ["desktop", "Lumio Capture for Mac"], ["iphone", "iPhone"]] as const;
  return <div className="rx-stack">
    <InboxCardSettings />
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
    <CaptureProxy />
  </div>;
}
