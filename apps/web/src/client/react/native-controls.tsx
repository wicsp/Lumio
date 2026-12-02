import { useEffect, useState } from "react";
import type { NativeAction, NativeApproval } from "@lumio/schema";
import { formatTime } from "../commands.ts";
import { t } from "../i18n.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Field, Group, Read, useAction } from "./ui.tsx";

export function NativeControls({ id }: { id: string }) {
  const { session, revision, active } = useWorkspace();
  const [tick, setTick] = useState(0);
  const status = useResource(id, revision + tick, () => session.client.nativeSession(id), active);
  const action = useAction();

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 2500);
    return () => window.clearInterval(timer);
  }, [active, id]);

  function act(input: NativeAction) {
    void action.run(() => session.client.nativeAction(id, input), status.replace);
  }

  return <Group title={t("Native session")}>
    <Read resource={status}>{value => <div className="rx-entry">
      <p>{t(value.view.state)}{value.view.version && " · " + value.view.version}</p>
      {value.view.error && <p className="rx-error">{value.view.error}</p>}
      {value.view.login_url && <a href={value.view.login_url} rel="noopener noreferrer" target="_blank">{t("Open official sign-in")}</a>}
      {value.view.login_code && <p><code>{value.view.login_code}</code></p>}
      <div className="rx-actions">
        {value.view.state === "login_required" && <Button disabled={action.busy} onClick={() => act({ action: "login" })}>{t("Sign in")}</Button>}
        {["offline", "recovering", "failed", "unknown"].includes(value.view.state) &&
          <Button disabled={action.busy} onClick={() => act({ action: "resume" })}>{t("Resume")}</Button>}
        {["running", "awaiting_approval"].includes(value.view.state) && <Button disabled={action.busy} onClick={() => {
          if (window.confirm(t("Stop"))) act({ action: "interrupt", confirmed: true });
        }}>{t("Stop")}</Button>}
        {value.view.state === "ready" && <Button disabled={action.busy} onClick={() => act({ action: "compact" })}>{t("Compact conversation")}</Button>}
      </div>
      {value.view.approval && <NativeDecision key={value.view.approval.id} request={value.view.approval} act={act} busy={action.busy} />}
    </div>}</Read>
    {action.alert}
  </Group>;
}

function NativeDecision({ request, act, busy }: { request: NativeApproval; act(input: NativeAction): void; busy: boolean }) {
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const allowed = Date.parse(request.expires) > Date.now();
  useDirty("native:" + request.id, busy || Object.values(answers).some(value => value.some(Boolean)));
  function decide(accept: boolean) {
    if (busy || !allowed || !window.confirm(t(accept ? "Accept and allow" : "Reject") + "\n" + request.description)) return;
    act({ action: "approval", approval: request.id, instance: request.instance, accept,
      ...(accept && request.questions?.length ? { answers } : {}) });
  }
  return <section className="rx-entry rx-form">
    <h3>{t("Waiting for your approval")}</h3>
    <pre>{request.description}</pre>
    <p className="rx-note">{t("Expires at {0}", formatTime(request.expires))}</p>
    {request.questions?.map(question => <Field key={question.id} label={question.question}>
      {question.options?.length ? <select value={answers[question.id]?.[0] ?? ""} onChange={event =>
        setAnswers(current => ({ ...current, [question.id]: [event.target.value] }))}>
        <option value="">{t("Select")}</option>{question.options.map(option => <option value={option.label} key={option.label}>{option.label}</option>)}
      </select> : <input value={answers[question.id]?.[0] ?? ""} onChange={event => setAnswers(current => ({ ...current, [question.id]: [event.target.value] }))} />}
    </Field>)}
    <div className="rx-actions">
      <Button data-pad-hold="true" disabled={!allowed || busy || !!request.questions?.some(question => !answers[question.id]?.[0]?.trim())}
        onClick={() => decide(true)}>{t("Accept and allow")}</Button>
      <Button disabled={!allowed || busy} onClick={() => decide(false)}>{t("Reject")}</Button>
    </div>
  </section>;
}
