import { useRef, useState } from "react";
import type { JobAction, JobHumanRequest, JobLiveView } from "@lumio/schema";
import { formatTime, newRequestId } from "../commands.ts";
import { t } from "../i18n.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, Read, useAction } from "./ui.tsx";

export function JobLive({ job, revision }: { job: string; revision: number }) {
  const { session, active } = useWorkspace();
  const read = useResource(job, revision, () => session.client.jobLive(job), active);
  return <Group title={t("Run activity")}>
    <Read resource={read}>{value => <div className="rx-entry">
      <dl className="rx-meta">
        <dt>{t("Last activity")}</dt><dd>{formatTime(value.last_activity ?? undefined)}</dd>
        <dt>{t("Last heartbeat")}</dt><dd>{formatTime(value.last_heartbeat ?? undefined)}</dd>
      </dl>
      {value.connected === false && <Empty>{t("Disconnected")}</Empty>}
      {value.stop_requested && <Empty>{t("Stop requested")}</Empty>}
      {value.recent.length > 0 && <ol>{value.recent.map(({ sequence, event }) => <li key={sequence}>
        {"tool" in event ? event.tool.label : t(event.type)} · {formatTime(event.at)}
      </li>)}</ol>}
      {value.pending && <LiveRequest key={value.pending.id} job={job} request={value.pending} allow={value.connected !== false} />}
      {value.target && !value.pending && value.capability?.steer && <Steer key={value.target.turn} job={job} target={value.target} />}
      {!!value.receipts.length && <ul>{value.receipts.map(receipt => <li key={receipt.request_id}>{t(receipt.state)}</li>)}</ul>}
    </div>}</Read>
  </Group>;
}

function LiveRequest({ job, request, allow }: { job: string; request: JobHumanRequest; allow: boolean }) {
  const { session, refresh } = useWorkspace();
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [sent, setSent] = useState(false);
  const action = useAction();
  const id = useRef<{ command: string; id: string } | undefined>(undefined);
  useDirty("job:" + job, action.busy || Object.values(answers).some(value => value.length > 0));
  const expired = new Date(request.expires).getTime() <= Date.now();
  const disabled = expired || !allow || sent || action.busy;

  function submit(payload: Omit<Extract<JobAction, { action: "answer" }>, "target" | "request_id"> | { action: "approve" | "deny"; prompt_id: string }) {
    if (disabled) return;
    const command = JSON.stringify(payload);
    if (id.current?.command !== command) id.current = { command, id: newRequestId("job") };
    const request_id = id.current.id;
    const input: JobAction = { ...payload, target: request.target, request_id };
    void action.run(() => session.client.jobAction(job, input), () => {
      setSent(true); setAnswers({}); refresh(["execution", "jobAttention"]);
    });
  }
  return request.kind === "approval" ? <div className="rx-form">
    <strong>{t("Waiting for your approval")}</strong>
    <pre>{request.preview}</pre>
    {request.reason && <p>{request.reason}</p>}
    <p className="rx-note">{request.tool} · {request.sandbox} · {formatTime(request.expires)}</p>
    <div className="rx-actions">
      <Button data-pad-hold="true" disabled={disabled || !request.can_approve} onClick={() => {
        if (window.confirm(t("Accept and allow") + "\n" + request.preview)) submit({ action: "approve", prompt_id: request.id });
      }}>{t("Accept and allow")}</Button>
      <Button disabled={disabled} onClick={() => submit({ action: "deny", prompt_id: request.id })}>{t("Reject")}</Button>
    </div>
    {action.alert}
  </div> : <form className="rx-form" onSubmit={event => {
    event.preventDefault();
    if (request.questions.some(question => !answers[question.id]?.length)) return;
    submit({ action: "answer", prompt_id: request.id,
      answers: request.questions.map(question => ({ question: question.id, values: answers[question.id]! })) });
  }}>
    {request.questions.map(question => <div key={question.id}>
      {!question.options.length ? <Field label={question.text}><input disabled={disabled} required maxLength={2000} value={answers[question.id]?.[0] ?? ""}
        onChange={event => setAnswers(previous => ({ ...previous, [question.id]: [event.target.value] }))} /></Field>
        : <fieldset><legend>{question.text}</legend>
          {question.options.map(option => <label className="rx-check" key={option}>
            <input disabled={disabled} type={question.multiple ? "checkbox" : "radio"} name={question.id}
              checked={answers[question.id]?.includes(option) ?? false}
              onChange={event => {
                const selected = event.target.checked;
                setAnswers(previous => ({ ...previous, [question.id]: question.multiple
                  ? selected ? [...previous[question.id] ?? [], option] : (previous[question.id] ?? []).filter(value => value !== option)
                  : [option] }));
              }} />{option}
          </label>)}
        </fieldset>}
    </div>)}
    <Button primary type="submit" disabled={disabled}>{t("Send")}</Button>
    {action.alert}
  </form>;
}

function Steer({ job, target }: { job: string; target: NonNullable<JobLiveView["target"]> }) {
  const { session, refresh } = useWorkspace();
  const [text, setText] = useState("");
  const action = useAction();
  useDirty("job:steer:" + job, !!text.trim() || action.busy);
  return <form className="rx-form" onSubmit={event => {
    event.preventDefault();
    if (!text.trim()) return;
    void action.run(() => session.client.jobAction(job, { request_id: newRequestId("job"), target, action: "steer", text: text.trim() }),
      () => { setText(""); refresh(["execution"]); });
  }}>
    <Field label={t("Send instructions")}><textarea rows={2} value={text} maxLength={4000}
      onChange={event => setText(event.target.value)} /></Field>
    <Button type="submit" disabled={!text.trim() || action.busy}>{t("Send")}</Button>
    {action.alert}
  </form>;
}
