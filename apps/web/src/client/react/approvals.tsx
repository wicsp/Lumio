import { useState } from "react";
import type { Proposal, ProposalStatus } from "@lumio/schema";
import { formatTime } from "../commands.ts";
import { t } from "../i18n.ts";
import { JOB_LABELS } from "../labels.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, Page, Read, RouteLink, useAction } from "./ui.tsx";

const STATUS = ["pending", "accepted", "rejected", "withdrawn"] as const;

function title(proposal: Proposal) {
  if (proposal.operation.op === "exec.privileged") return t("Run a command as administrator");
  if (proposal.operation.op === "project.deploy") return t("Deploy project");
  return t(proposal.operation.args.operation.op === "work.task.dispatch" ? "Delegate" : "Handoff plan");
}

export function Approvals() {
  const { route, revision, active, session, navigate } = useWorkspace();
  const [status, setStatus] = useState<ProposalStatus>("pending");
  const resource = useResource(status, revision, () => session.client.proposals(status), active);
  return <Page title={t("Approvals")}>
    <Field label={t("Status")}><select value={status} onChange={event => {
      setStatus(event.target.value as ProposalStatus); if (route.id) navigate("approvals");
    }}>{STATUS.map(value => <option key={value} value={value}>{t(value[0]!.toUpperCase() + value.slice(1))}</option>)}</select></Field>
    <Read resource={resource}>{items => {
      const selected = items.find(item => item.id === route.id);
      if (selected) return <Review key={selected.id} proposal={selected} replace={proposal => {
        resource.replace(items.flatMap(item => item.id !== proposal.id ? [item] : proposal.status === status ? [proposal] : []));
      }} />;
      return <Group title={t("Approvals")} icon="approvals" tone="warm" count={items.length}>
        {items.map(item => <RouteLink key={item.id} section="approvals" id={item.id} navigate={navigate} icon="approvals" secondary={item.reason}>{title(item)}</RouteLink>)}
        {!items.length && <Empty>{t(status === "pending" ? "No pending requests." : "Nothing here.")}</Empty>}
      </Group>;
    }}</Read>
  </Page>;
}

function Review({ proposal, replace }: { proposal: Proposal; replace(proposal: Proposal): void }) {
  const { active, session, revision, navigate, refresh } = useWorkspace();
  const { client } = session;
  const command = proposal.operation.op === "exec.privileged" ? proposal.operation.args : undefined;
  const job = useResource(command?.job, revision, () => client.job(command!.job), active);
  const runtime = useResource(command?.runtime, revision, () => client.runtimes(), active);
  const deploy = useResource(proposal.operation.op === "project.deploy" ? proposal.id : undefined, revision, () => client.projectDeployment(proposal.id), active);
  const summary = useResource(command ? proposal.id : undefined, revision, () => client.approvalSummary(proposal.id), active);
  const action = useAction();
  const summarize = useAction();
  const [uncertain, setUncertain] = useState(false);
  const canAccept = command ? !job.error && job.data?.spec.runtime === command.runtime && ["queued", "assigned", "running"].includes(job.data.status)
    : proposal.operation.op === "project.deploy" ? Boolean(deploy.data && !deploy.error) : true;
  useDirty("approval:write", action.busy);

  function decide(accept: boolean) {
    if (uncertain || accept && !canAccept) return;
    if (!window.confirm(t(accept ? "Accept and allow" : "Reject") + "\n" + title(proposal))) return;
    void action.run(async () => {
      try { return await (accept ? client.acceptProposal(proposal.id) : client.rejectProposal(proposal.id)); }
      catch (cause) { setUncertain(true); throw cause; }
    }, result => {
      replace(result);
      refresh(["proposals", "tasks", "attention", "execution", "jobAttention", "notices"]);
      navigate("approvals");
    });
  }

  return <Group title={title(proposal)} actions={<Button onClick={() => navigate("approvals")}>{t("Back")}</Button>}>
    <div className="rx-entry">
      <p>{proposal.reason}</p>
      <dl className="rx-meta">
        <dt>{t("Requested by")}</dt><dd>{proposal.author}</dd>
        <dt>{t("Requested")}</dt><dd>{formatTime(proposal.created)}</dd>
        <dt>{t("Status")}</dt><dd>{proposal.status}</dd>
        {command && <>
          <dt>{t("Runtime identity")}</dt><dd>{runtime.data?.find(value => value.actor === command.runtime)?.registration.name ?? command.runtime}</dd>
          <dt>{t("Run")}</dt><dd><RouteLink section="execution" id={command.job} navigate={navigate}>{command.job}</RouteLink></dd>
          {job.data && job.data.spec.runtime === command.runtime && <>
            <dt>{t("Run status")}</dt><dd>{JOB_LABELS[job.data.status]}</dd>
            <dt>{t("Working directory")}</dt><dd>{job.data.spec.workdir ?? "—"}</dd>
          </>}
        </>}
      </dl>
      {command ? <>
        <h3>{t("Command")}</h3>
        <pre>{command.argv.map(value => JSON.stringify(value)).join(" ")}</pre>
        {proposal.status === "pending" && !canAccept && <p className="rx-note" role="status">{t(job.loading ? "Checking the run…" : "The run could not be verified.")}</p>}
        <details><summary>{t("AI summary")}</summary>
          {summary.data?.status === "ready" && <div className="rx-entry">
            <strong>{summary.data.summary.intent}</strong><p>{summary.data.summary.reason}</p>
            <p>{summary.data.summary.targets.join(", ")}</p>
          </div>}
          {summary.data && ["empty", "failed", "ready"].includes(summary.data.status) && <Button disabled={summarize.busy} onClick={() =>
            void summarize.run(() => client.generateApprovalSummary(proposal.id, { refresh: true }), summary.replace)}>{t("Generate summary")}</Button>}
          {summarize.alert}
        </details>
      </> : <>
        <pre>{JSON.stringify(proposal.operation.args, null, 2)}</pre>
        {proposal.operation.op === "project.deploy" && <Read resource={deploy}>{value => <pre>{JSON.stringify(value, null, 2)}</pre>}</Read>}
      </>}
      {proposal.status === "pending" && <div className="rx-actions">
        <Button data-pad-hold="true" disabled={action.busy || uncertain || !canAccept} onClick={() => decide(true)}>{t("Accept and allow")}</Button>
        <Button disabled={action.busy || uncertain} onClick={() => decide(false)}>{t("Reject")}</Button>
        {uncertain && <Button onClick={() => { refresh(["proposals"]); navigate("approvals"); }}>{t("Refresh")}</Button>}
      </div>}
      {action.alert}
    </div>
  </Group>;
}
