import { useState } from "react";
import type { ProjectDeliverySetupView, WorkProject } from "@lumio/schema";
import { engineTargets, workPatchCommand } from "../commands.ts";
import { t } from "../i18n.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Field, Group, Read, RouteLink, useAction } from "./ui.tsx";

export function ProjectControls({ record, saved }: { record: WorkProject; saved(record: WorkProject): void }) {
  const { session, active, revision, navigate, refresh } = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const account = useResource(expanded ? "repo-choice" : undefined, revision, () => session.client.githubAccount(), active);
  const delivery = useResource(expanded ? record.id : undefined, revision, () => session.client.projectDeliverySetup(record.id), active);
  const targets = useResource(expanded ? "targets" : undefined, revision, () => session.client.runtimes(), active);
  const templates = useResource(expanded ? "templates" : undefined, revision, () => session.client.workPlanTemplates(), active);
  const [path, setPath] = useState<string>();
  const [base, setBase] = useState<string>();
  const action = useAction();
  const [repo, setRepo] = useState("");
  useDirty(record.id + ":project", !!repo || path !== undefined || base !== undefined || action.busy);

  function patch(fields: Record<string, unknown>) {
    const request = workPatchCommand(record, fields);
    if (!request) return;
    void action.run(() => session.client.workCommand(request), result => {
      if (result.kind === "project") saved(result.project);
      setPath(undefined); setBase(undefined);
      refresh(["tasks"]);
    });
  }
  function repository(id: number | null) {
    void action.run(() => session.client.selectGitHubRepository(record.id, { repository_id: id, expected_revision: record.revision }), value => {
      if (value.kind === "project") saved(value.project);
      setRepo(""); refresh(["tasks"]);
    });
  }

  return <Group title={t("Project settings")} actions={<Button aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
    {t(expanded ? "Close" : "Open")}
  </Button>}>
    {expanded && <div className="rx-stack">
      <form className="rx-form" onSubmit={event => {
        event.preventDefault();
        patch({ ...(path !== undefined && { workdir: path.trim() || null }), ...(base !== undefined && { worktree_base: base.trim() || null }) });
      }}>
        <Field label={t("Default working directory")}><input value={path ?? record.workdir ?? ""} onChange={event => setPath(event.target.value)} /></Field>
        <Field label={t("Worktree base")}><input value={base ?? record.worktree_base ?? ""} onChange={event => setBase(event.target.value)} /></Field>
        <Button type="submit" disabled={action.busy || path === undefined && base === undefined}>{t("Save")}</Button>
      </form>
      <label className="rx-check"><input type="checkbox" checked={record.auto_worktree ?? false} disabled={action.busy} onChange={event =>
        patch({ auto_worktree: event.target.checked })} />{t("Automatic worktrees")}</label>
      <Field label={t("Default agent")}><select value={record.default_target ?? ""} disabled={action.busy}
        onChange={event => patch({ default_target: event.target.value || null })}>
        <option value="">{t("None")}</option>{engineTargets(targets.data ?? []).map(item => <option key={item.target} value={item.target}>{item.label}</option>)}
        {record.default_target && !engineTargets(targets.data ?? []).some(item => item.target === record.default_target) && <option value={record.default_target}>{record.default_target}</option>}
      </select></Field>
      <Field label={t("Default plan")}><select value={record.default_plan ?? ""} disabled={action.busy} onChange={event => patch({ default_plan: event.target.value || null })}>
        <option value="">{t("None")}</option>{templates.data?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>
      <Read resource={account}>{value => <Group title={t("Remote repository")}>
        {record.repo && <p>{record.repo}</p>}
        {value.repositories.length > 0 && <div className="rx-actions">
          <Field label={t("Repository")}><select value={repo} onChange={event => setRepo(event.target.value)}>
            <option value="">{t("Select a repository")}</option>
            {value.repositories.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></Field>
          <Button disabled={!repo || action.busy} onClick={() => repository(Number(repo))}>{t("Save")}</Button>
        </div>}
        {record.repo && <Button disabled={action.busy} onClick={() => {
          if (window.confirm(t("Unlink repository") + "\n" + record.repo)) repository(null);
        }}>{t("Unlink repository")}</Button>}
        <RouteLink section="settings" id="github" navigate={navigate}>{t("GitHub settings")}</RouteLink>
      </Group>}</Read>
      <Read resource={delivery}>{value => <Delivery project={record.id} value={value} saved={delivery.replace} />}</Read>
      {action.alert}
    </div>}
  </Group>;
}

function Delivery({ project, value, saved }: { project: string; value: ProjectDeliverySetupView; saved(value: ProjectDeliverySetupView): void }) {
  const { session, refresh } = useWorkspace();
  const [device, setDevice] = useState("");
  const [merge, setMerge] = useState(false);
  const action = useAction();
  return <Group title={t("Managed delivery")}>
    <p className="rx-note">{t(value.state)}</p>
    {value.install_url && <a href={value.install_url} rel="noreferrer">{t("Install GitHub App")}</a>}
    {value.device_install_url && <a href={value.device_install_url} rel="noreferrer">{t("Install on this device")}</a>}
    {!!value.devices.length && <div className="rx-actions">
      <Field label={t("Execution device")}><select value={device} onChange={event => setDevice(event.target.value)}>
        <option value="">{t("Select")}</option>{value.devices.map(item => <option key={item.id} value={item.id} disabled={!item.online}>{item.name}</option>)}
      </select></Field>
      <Button disabled={!device || action.busy} onClick={() => void action.run(() =>
        session.client.projectDeliverySetupCommand(project, { action: "prepare", device }), saved)}>{t("Check device")}</Button>
    </div>}
    {!!value.checks.length && <ul>{value.checks.map(item => <li key={item.role}>{t(item.role)} · {t(item.result)}</li>)}</ul>}
    {value.state === "ready" && <div className="rx-actions">
      <label className="rx-check"><input type="checkbox" checked={merge} onChange={event => setMerge(event.target.checked)} />{t("Automatically merge")}</label>
      <Button disabled={action.busy} onClick={() => {
        if (window.confirm(t("Enable managed delivery?"))) void action.run(() =>
          session.client.projectDeliverySetupCommand(project, { action: "enable", auto_merge: merge }), result => { saved(result); refresh(["tasks"]); });
      }}>{t("Enable")}</Button>
    </div>}
    {value.state === "enabled" && <Button disabled={action.busy} onClick={() => {
      if (window.confirm(t("Disconnect managed delivery?"))) void action.run(() =>
        session.client.projectDeliverySetupCommand(project, { action: "disconnect" }), saved);
    }}>{t("Disconnect")}</Button>}
    {action.alert}
  </Group>;
}
