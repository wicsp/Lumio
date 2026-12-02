import { useEffect, useState } from "react";
import type { ExecutionRoutine, Job, StoredArtifact } from "@lumio/schema";
import { artifactPresentation } from "../artifact-row.ts";
import { engineTargets, formatTime, routineCreateCommand, routineStatusCommand, routineUpdateCommand, verifyArtifact, type RoutineDraft } from "../commands.ts";
import { bytes, jobTitle } from "../format.ts";
import { t } from "../i18n.ts";
import { JOB_LABELS } from "../labels.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { JobLive } from "./job-live.tsx";
import { Button, Empty, Field, Group, Icon, Markdown, Page, Read, RouteLink, useAction } from "./ui.tsx";

const RUNS = ["execution", "tasks", "attention", "jobAttention", "notices"] as const;
const LIVE = new Set(["queued", "assigned", "running", "waiting_for_human"]);

export function Execution() {
  const { route, session, revision, active, navigate } = useWorkspace();
  const { client } = session;
  const job = route.id?.startsWith("job_") ? route.id : undefined;
  const routine = route.id?.startsWith("rtn_") ? route.id : undefined;
  const mode = routine || route.id === "new-routine" || route.id === "routines" ? "routines" : route.id === "devices" ? "devices" : "runs";
  const jobs = useResource(mode === "runs" && !job ? "jobs" : undefined, revision, () => client.jobs(), active);
  const routines = useResource(mode === "routines" && !routine ? "routines" : undefined, revision, () => client.executionRoutines(), active);
  const selected = useResource(routine, revision, () => client.executionRoutine(routine!), active);
  const devices = useResource(mode === "devices" ? "devices" : undefined, revision, () => client.runtimes(), active);

  return <Page title={t("Execution")} actions={<>
    <div className="rx-segmented" role="group" aria-label={t("Execution")}>
      <Button aria-pressed={mode === "runs"} onClick={() => navigate("execution")}>{t("Runs")}</Button>
      <Button aria-pressed={mode === "routines"} onClick={() => navigate("execution", "routines")}>{t("Routines")}</Button>
      <Button aria-pressed={mode === "devices"} onClick={() => navigate("execution", "devices")}>{t("Devices")}</Button>
    </div>
  </>}>
    {job ? <Run key={job} id={job} />
      : routine ? <Read resource={selected}>{value => <Routine key={value.id} value={value} saved={selected.replace} />}</Read>
      : route.id === "new-routine" ? <Routine key="new" />
      : mode === "routines" ? <Group title={t("Routines")} icon="calendar" actions={<Button primary onClick={() => navigate("execution", "new-routine")}><Icon name="plus" />{t("New routine")}</Button>}>
        <Read resource={routines}>{items => items.length ? items.map(item =>
          <RouteLink key={item.routine.id} section="execution" id={item.routine.id} navigate={navigate} icon="calendar" secondary={item.routine.status}>{item.routine.title}</RouteLink>)
          : <Empty>{t("No routines")}</Empty>}</Read>
      </Group> : mode === "devices" ? <Group title={t("Devices")} icon="device"><Read resource={devices}>{items => items.length ? items.map(item =>
        <div key={item.actor} className="rx-entry">
          <strong>{item.registration.name}</strong><p>{t(item.online ? "Online" : "Offline")}</p>
          <ul>{item.registration.engines.map(engine => <li key={engine.name}>{engine.name} · {engine.version}</li>)}</ul>
        </div>) : <Empty>{t("No runtimes.")}</Empty>}</Read></Group>
      : <Group title={t("Runs")} icon="execution" tone="green"><Read resource={jobs}>{items => items.length ? items.map(item =>
        <RouteLink key={item.spec.id} section="execution" id={item.spec.id} navigate={navigate} icon="execution"
          secondary={formatTime(item.spec.created)} badge={JOB_LABELS[item.status]}>{jobTitle(item)}</RouteLink>)
        : <Empty>{t("No runs yet.")}</Empty>}</Read></Group>}
  </Page>;
}

function Run({ id }: { id: string }) {
  const { session, revision, active, navigate, refresh, snapshot, readNotices } = useWorkspace();
  const { client } = session;
  const [tick, setTick] = useState(0);
  const [includePrivate, setIncludePrivate] = useState(false);
  const resource = useResource(id, revision + tick, () => client.job(id), active);
  const files = useResource(JSON.stringify([id, includePrivate]), revision + tick, () => client.jobArtifacts(id, { includePrivate }), active);
  const action = useAction();
  const running = resource.data ? LIVE.has(resource.data.status) : false;
  const unread = snapshot?.notices.status === "fulfilled" ? snapshot.notices.value.filter(item => item.subject?.id === id).map(item => item.id) : [];
  useEffect(() => { if (active && unread.length) void readNotices(unread).catch(() => {}); }, [active, unread.join(), readNotices]);
  useEffect(() => {
    if (!active || !running) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 3000);
    return () => window.clearInterval(timer);
  }, [active, running]);

  function cancel(job: Job) {
    if (!window.confirm(t("Cancel run") + "\n" + jobTitle(job))) return;
    void action.run(() => client.cancelJob(job.spec.id), updated => { resource.replace(updated); refresh(RUNS); });
  }

  return <Read resource={resource}>{job => <div className="rx-stack">
    <Group title={jobTitle(job)} actions={<Button onClick={() => navigate("execution")}>{t("Back")}</Button>}>
      <div className="rx-entry">
        <strong>{JOB_LABELS[job.status]}</strong><p className="rx-note">{formatTime(job.spec.created)}</p>
        {job.spec.source?.task && <RouteLink section="work" id={job.spec.source.task} navigate={navigate}>{t("Task")}</RouteLink>}
        {job.result?.question && <Markdown text={job.result.question} />}
        {job.result?.report && <Markdown text={job.result.report} openNote={ref => navigate("knowledge", ref)} />}
        {job.result?.error && <p className="rx-error">{job.result.error}</p>}
        {LIVE.has(job.status) && <Button disabled={action.busy} onClick={() => cancel(job)}>{t("Cancel run")}</Button>}
        {action.alert}
      </div>
    </Group>
    <JobLive job={id} revision={revision + tick} />
    <Group title={t("Files")} actions={<label className="rx-check">
      <input type="checkbox" checked={includePrivate} onChange={event => setIncludePrivate(event.target.checked)} />{t("Include private")}
    </label>}>
      <Read resource={files}>{items => items.length ? items.map(file => <Artifact key={file.id + includePrivate} file={file} includePrivate={includePrivate} />)
        : <Empty>{t("No files yet.")}</Empty>}</Read>
    </Group>
  </div>}</Read>;
}

function Artifact({ file, includePrivate }: { file: StoredArtifact; includePrivate: boolean }) {
  const { session } = useWorkspace();
  const action = useAction();
  const [invalid, setInvalid] = useState(false);
  const { label, filename } = artifactPresentation(file);
  function download() {
    setInvalid(false);
    void action.run(async () => {
      const response = await session.client.artifactContent(file.id, { includePrivate });
      const buffer = await response.arrayBuffer();
      if (!await verifyArtifact(buffer, file)) { setInvalid(true); return; }
      if (session.signal.aborted) return;
      const link = document.createElement("a");
      const url = URL.createObjectURL(new Blob([buffer], { type: file.media_type }));
      link.href = url; link.download = filename; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  return <div className="rx-entry">
    <strong>{label}</strong><p className="rx-note">{bytes(file.size)}</p>
    <Button disabled={file.status !== "ready" || action.busy} onClick={download}>{t("Download")}</Button>
    {invalid && <p role="alert" className="rx-error">{t("File verification failed; not saved")}</p>}
    {action.alert}
  </div>;
}

function Routine({ value, saved }: { value?: ExecutionRoutine; saved?(value: ExecutionRoutine): void }) {
  const { session, revision, active, navigate, refresh } = useWorkspace();
  const [draft, setDraft] = useState<Partial<RoutineDraft>>({});
  const action = useAction();
  const devices = useResource("targets", revision, () => session.client.runtimes(), active);
  useDirty("execution:routine", !!Object.keys(draft).length || action.busy);

  const form = routineForm(value, draft);
  function change<K extends keyof RoutineDraft>(key: K, field: RoutineDraft[K]) { setDraft(current => ({ ...current, [key]: field })); }

  return <Group title={value?.title ?? t("New routine")}>
    <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      void action.run(async () => {
        const request = value ? routineUpdateCommand(value, form) : routineCreateCommand(form);
        return request && await session.client.executionCommand(request);
      }, updated => {
        if (!updated) return;
        setDraft({}); saved?.(updated); refresh(RUNS);
        if (!value) navigate("execution", updated.id);
      });
    }}>
      <Field label={t("Title")}><input value={form.title} required onChange={event => change("title", event.target.value)} /></Field>
      <Field label={t("Schedule")}><input value={form.schedule} required onChange={event => change("schedule", event.target.value)} /></Field>
      <Field label={t("Time zone")}><input value={form.timezone} required onChange={event => change("timezone", event.target.value)} /></Field>
      <Field label={t("Prompt")}><textarea rows={6} value={form.description} onChange={event => change("description", event.target.value)} /></Field>
      <Field label={t("Execution target")}><select value={form.assignee} required onChange={event => change("assignee", event.target.value)}>
        <option value="">{t("Select a target")}</option>
        {engineTargets(devices.data ?? []).map(item => <option value={item.target} key={item.target}>{item.label}</option>)}
      </select></Field>
      <div className="rx-actions">
        <Button primary disabled={action.busy} type="submit">{t("Save")}</Button>
        {value && <Button disabled={action.busy || !!Object.keys(draft).length} onClick={() => void action.run(() =>
          session.client.executionCommand(routineStatusCommand(value, value.status === "active" ? "paused" : "active")), updated => {
            saved?.(updated); refresh(RUNS);
          })}>{t(value.status === "active" ? "Pause" : "Resume")}</Button>}
      </div>
      {action.alert}
    </form>
  </Group>;
}

function routineForm(value: ExecutionRoutine | undefined, changes: Partial<RoutineDraft>): RoutineDraft {
  return {
    title: value?.title ?? "", description: value?.description ?? "", schedule: value?.schedule ?? "0 9 * * 1-5",
    timezone: value?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, assignee: value?.assignee ?? "",
    context: value?.context ?? "none", workdir: value?.workdir ?? "", timeout_minutes: value?.timeout_minutes?.toString() ?? "",
    ...changes,
  };
}
