import { useEffect, useState } from "react";
import type { StagePermissions, WorkCommandRequest, WorkTask } from "@lumio/schema";
import { questionChoices } from "../answer-choices.ts";
import { grantCommand, itemsPermission, permissionItemLabel, permissionItems, type PermissionItem } from "../commands.ts";
import { t } from "../i18n.ts";
import { useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Field, Group, Markdown, Read, RouteLink } from "./ui.tsx";

export function ReviewRound({ task, job, text, setText, busy, submit }: {
  task: WorkTask; job: string; text: string; setText(value: string): void; busy: boolean; submit(request: WorkCommandRequest): void;
}) {
  const { session, revision, active, navigate } = useWorkspace();
  const record = useResource(job, revision, () => session.client.job(job), active);
  return <Group title={t("Needs you")}>
    <Read resource={record}>{value => <div className="rx-entry">
      {value.result?.question && <Markdown text={value.result.question} />}
      {value.result?.report && <Markdown text={value.result.report} openNote={reference => navigate("knowledge", reference)} />}
      {value.result?.error && <p className="rx-error">{value.result.error}</p>}
      {value.result?.question && <AnswerChoices question={value.result.question} text={text} change={setText} />}
      {value.result?.permission && <Grant key={job} permissions={value.result.permission} task={task} busy={busy} submit={submit} />}
      <RouteLink section="execution" id={job} navigate={navigate}>{t("View run")}</RouteLink>
    </div>}</Read>
  </Group>;
}

export function AnswerChoices({ question, text, change }: { question: string; text: string; change(value: string): void }) {
  const options = questionChoices(question);
  if (!options.length) return null;
  const first = text.split("\n", 1)[0]!;
  return <div className="rx-actions" role="group" aria-label={t("Answer options")}>{options.map(({ label, description }) =>
    <Button key={label} title={description} aria-pressed={first === label} onClick={() => {
      const remainder = options.some(option => option.label === first) ? text.slice(first.length + 1) : text;
      change(remainder.trim() ? label + "\n" + remainder : label);
    }}>{label}</Button>)}</div>;
}

function Grant({ permissions, task, submit, busy }: { permissions: StagePermissions; task: WorkTask; submit(request: WorkCommandRequest): void; busy: boolean }) {
  const [selected, setSelected] = useState<PermissionItem[]>([]);
  const [scope, setScope] = useState<"next_round" | "task">("next_round");
  const options = permissionItems(permissions);
  useEffect(() => { setSelected([]); }, [JSON.stringify(permissions)]);
  return <form className="rx-form" onSubmit={event => {
    event.preventDefault();
    if (!selected.length || busy) return;
    const request = itemsPermission(selected);
    if (request.access === "full" && !window.confirm(t("Grant full access?"))) return;
    submit(grantCommand(task, request, scope));
  }}>
    <h3>{t("Requested permissions")}</h3>
    {options.map((item, index) => <label key={permissionItemLabel(item)} className="rx-check">
      <input type="checkbox" checked={selected.some(value => permissionItemLabel(value) === permissionItemLabel(item))} onChange={event => {
        const checked = event.target.checked;
        setSelected(current => checked ? [...current, options[index]!] : current.filter(active => permissionItemLabel(active) !== permissionItemLabel(item)));
      }} />{permissionItemLabel(item)}
    </label>)}
    <Field label={t("Scope")}><select value={scope} onChange={event => setScope(event.target.value === "task" ? "task" : "next_round")}>
      <option value="next_round">{t("Next round only")}</option><option value="task">{t("This task")}</option>
    </select></Field>
    <Button type="submit" data-pad-hold={selected.some(item => itemsPermission([item]).access === "full") ? "true" : undefined} disabled={!selected.length || busy}>{t("Accept and allow")}</Button>
  </form>;
}
