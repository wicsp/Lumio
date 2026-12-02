import { useState } from "react";
import { HandoffPlan, PlanHook, type PlanStage, type WorkTask } from "@lumio/schema";
import { engineTargets, newRequestId } from "../commands.ts";
import { t } from "../i18n.ts";
import { checkpointCommand } from "../plan.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, useAction } from "./ui.tsx";

type Target = ReturnType<typeof engineTargets>[number];

export function Plan({ task, saved }: { task: WorkTask; saved(task: WorkTask): void }) {
  const { session, refresh, active, revision } = useWorkspace();
  const targets = useResource("plan-targets", revision, () => session.client.runtimes(), active);
  const templates = useResource("templates", revision, () => session.client.workPlanTemplates(), active);
  const action = useAction();
  const [draft, setDraft] = useState<HandoffPlan>();
  const [base, setBase] = useState(task.revision);
  const [validation, setValidation] = useState("");
  const [comment, setComment] = useState("");
  const [returnTo, setReturnTo] = useState("");
  const plan = task.plan?.plan;
  const needsDecision = task.turn.holder === "human" && task.turn.reason === "review" && task.plan &&
    (task.plan.stage === "end" || plan?.stages.some(stage => stage.id === task.plan?.stage && stage.kind === "checkpoint"));
  useDirty(task.id + ":plan", !!draft || action.busy || !!comment.trim());

  function apply(next: HandoffPlan | null) {
    const parsed = next === null ? null : HandoffPlan.safeParse(next);
    if (parsed && !parsed.success) { setValidation(parsed.error.issues[0]?.message ?? t("Could not save")); return; }
    if (next?.stages.some(stage => stage.kind === "agent" && (stage.access === "full" || stage.hooks?.before || stage.hooks?.after)) &&
      !window.confirm(t("Confirm plan permissions and hooks?"))) return;
    setValidation("");
    const expected_revision = next === null ? task.revision : base;
    void action.run(() => session.client.workCommand({
      request_id: newRequestId("plan"), operation: { op: "work.task.plan.set", args: { task: task.id, expected_revision, plan: parsed?.data ?? null } },
    }), result => { if (result.kind === "task") saved(result.task); setDraft(undefined); refresh(["tasks", "attention", "proposals"]); });
  }

  function decide(actionName: "continue" | "send_back" | "finish" | "hold") {
    const stage = task.plan?.stage;
    if (!stage || !needsDecision || !window.confirm(t("Confirm") + "\n" + task.title)) return;
    void action.run(() => session.client.workCommand(checkpointCommand(task.id, stage, actionName, {
      backTo: returnTo || undefined, comment: comment.trim() || undefined,
    })), result => {
      if (result.kind === "task") saved(result.task);
      setComment(""); setReturnTo("");
      refresh(["tasks", "attention", "execution", "proposals", "jobAttention", "notices"]);
    });
  }

  function add(kind: PlanStage["kind"]) {
    if (!draft || draft.stages.length >= 20) return;
    let suffix = draft.stages.length + 1;
    while (draft.stages.some(stage => stage.id === "stage-" + suffix)) suffix++;
    const id = "stage-" + suffix;
    const next: PlanStage = kind === "agent" ? { kind, id, agent: engineTargets(targets.data ?? [])[0]?.target ?? "", instruction: "" }
      : { kind, id, prompt: "" };
    setDraft({ ...draft, stages: [...draft.stages, next] });
  }

  return <Group title={t("Handoff plan")} actions={!draft && task.outcome === "open" && <Button disabled={action.busy} onClick={() => {
    setBase(task.revision); setDraft(plan ?? { stages: [] });
  }}>{t(plan ? "Edit" : "Set plan")}</Button>}>
    {!plan && !draft && <Empty>{t("No plan")}</Empty>}
    {plan && !draft && <ol>{plan.stages.map(stage => <li key={stage.id}>
      <strong>{stage.id}</strong> · {stage.kind === "agent" ? stage.agent : stage.prompt}
      {task.plan?.done.includes(stage.id) && <small> · {t("Done")}</small>}
      {(task.plan?.stage === stage.id || task.plan?.active?.includes(stage.id)) && <small> · {t("Current")}</small>}
    </li>)}</ol>}
    {draft && <form className="rx-form" onSubmit={event => { event.preventDefault(); apply(draft); }}>
      <Field label={t("Use a template")}><select value="" onChange={event => {
        const picked = templates.data?.find(item => item.id === event.target.value);
        if (picked) setDraft(picked.plan);
      }}><option value="">{t("Select")}</option>{templates.data?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
      {draft.stages.map((stage, index) => <Stage key={index} stage={stage} targets={engineTargets(targets.data ?? [])}
        change={next => setDraft({ ...draft, stages: draft.stages.map((value, at) => at === index ? next : value) })}
        remove={() => setDraft({ ...draft, stages: draft.stages.filter((_, at) => at !== index) })} />)}
      <div className="rx-actions">
        <Button disabled={draft.stages.length >= 20} onClick={() => add("agent")}>{t("Add agent step")}</Button>
        <Button disabled={draft.stages.length >= 20} onClick={() => add("checkpoint")}>{t("Add checkpoint")}</Button>
      </div>
      <Field label={t("Maximum rounds")}><input type="number" min={1} max={30} value={draft.max_rounds ?? ""} onChange={event =>
        setDraft({ ...draft, max_rounds: event.target.value ? Number(event.target.value) : undefined })} /></Field>
      <label className="rx-check"><input type="checkbox" checked={draft.finish === "auto"} onChange={event =>
        setDraft({ ...draft, finish: event.target.checked ? "auto" : "review" })} />{t("Mark done when the plan finishes")}</label>
      <div className="rx-actions">
        <Button primary type="submit" data-pad-hold={draft.stages.some(stage => stage.kind === "agent" && (stage.access === "full" || stage.hooks?.before || stage.hooks?.after)) ? "true" : undefined} disabled={action.busy || !draft.stages.length}>{t("Save")}</Button>
        <Button disabled={action.busy} onClick={() => { setDraft(undefined); setValidation(""); }}>{t("Cancel")}</Button>
        {plan && <Button disabled={action.busy} onClick={() => { if (window.confirm(t("Remove plan?"))) apply(null); }}>{t("Remove plan")}</Button>}
      </div>
    </form>}
    {needsDecision && !draft && <div className="rx-form">
      <Field label={t("Discussion")}><textarea value={comment} onChange={event => setComment(event.target.value)} rows={3} /></Field>
      <Field label={t("Return to step")}><select value={returnTo} onChange={event => setReturnTo(event.target.value)}>
        <option value="">{t("Select")}</option>
        {plan?.stages.filter(stage => stage.kind === "agent").map(stage => <option key={stage.id} value={stage.id}>{stage.id}</option>)}
      </select></Field>
      <div className="rx-actions">
        {task.plan?.stage !== "end" && <Button disabled={action.busy} onClick={() => decide("continue")}>{t("Continue")}</Button>}
        <Button disabled={action.busy || !comment.trim() || !returnTo} onClick={() => decide("send_back")}>{t("Send back")}</Button>
        <Button disabled={action.busy} onClick={() => decide("finish")}>{t("Mark done")}</Button>
        <Button disabled={action.busy} onClick={() => decide("hold")}>{t("Put on hold")}</Button>
      </div>
    </div>}
    {validation && <p className="rx-error" role="alert">{validation}</p>}{action.alert}
  </Group>;
}

function Stage({ stage, targets, change, remove }: { stage: PlanStage; targets: Target[]; change(next: PlanStage): void; remove(): void }) {
  function hook(kind: "before" | "after", text: string) {
    if (stage.kind !== "agent") return;
    const argv = text.split("\n").map(value => value.trim()).filter(Boolean);
    const parsed = PlanHook.safeParse({ argv, timeout_minutes: stage.hooks?.[kind]?.timeout_minutes });
    change({ ...stage, hooks: { ...stage.hooks, [kind]: parsed.success ? parsed.data : undefined } });
  }
  return <fieldset className="rx-form">
    <legend>{t(stage.kind === "agent" ? "Agent step" : "Checkpoint")}</legend>
    <Field label={t("Step ID")}><input value={stage.id} required pattern="[a-z][a-z0-9-]{0,31}" onChange={event => change({ ...stage, id: event.target.value })} /></Field>
    {stage.kind === "checkpoint" ? <Field label={t("Prompt")}><textarea value={stage.prompt} required
      onChange={event => change({ ...stage, prompt: event.target.value })} /></Field> : <>
      <Field label={t("Execution target")}><select value={stage.agent} required onChange={event => change({ ...stage, agent: event.target.value })}>
        <option value="">{t("Select a target")}</option>
        {stage.agent && !targets.some(target => target.target === stage.agent) && <option value={stage.agent}>{stage.agent}</option>}
        {targets.map(target => <option key={target.target} value={target.target}>{target.label}</option>)}
      </select></Field>
      <Field label={t("Instructions")}><textarea value={stage.instruction} required onChange={event => change({ ...stage, instruction: event.target.value })} /></Field>
      <details><summary>{t("Permissions and hooks")}</summary><div className="rx-form">
        <Field label={t("Access")}><select value={stage.access ?? "write"} onChange={event => {
          const access = event.target.value;
          if (access === "read" || access === "write" || access === "full" && window.confirm(t("Grant full access?"))) change({ ...stage, access });
        }}><option value="read">{t("Read only")}</option><option value="write">{t("Write workspace")}</option><option value="full">{t("Full access")}</option></select></Field>
        <label className="rx-check"><input type="checkbox" checked={stage.git ?? false} onChange={event => change({ ...stage, git: event.target.checked })} />Git</label>
        <Field label={t("Secret names")}><input defaultValue={stage.secrets?.join(", ")} onBlur={event => change({ ...stage, secrets: event.target.value.split(",").map(v => v.trim()).filter(Boolean) })} /></Field>
        <Field label={t("Before hook")}><textarea defaultValue={stage.hooks?.before?.argv.join("\n")} onBlur={event => hook("before", event.target.value)} /></Field>
        <Field label={t("After hook")}><textarea defaultValue={stage.hooks?.after?.argv.join("\n")} onBlur={event => hook("after", event.target.value)} /></Field>
      </div></details>
    </>}
    <Field label={t("After steps")}><input defaultValue={stage.after?.join(", ")} onBlur={event => change({
      ...stage, after: event.target.value === "" ? undefined : event.target.value.split(",").map(value => value.trim()).filter(Boolean),
    })} /></Field>
    <Button onClick={remove}>{t("Remove")}</Button>
  </fieldset>;
}
