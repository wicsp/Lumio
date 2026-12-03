import { useEffect, useRef, useState } from "react";
import type { Proposal, WorkAttention } from "@lumio/schema";
import { attentionCard } from "../attention-card.ts";
import { isProjectDeployment, projectDeploymentCard } from "../project-operation-controls.ts";
import { isWorkProposal, proposalCard } from "../proposal-card.ts";
import { t } from "../i18n.ts";
import { useWorkspace } from "./context.ts";
import { Icon, RouteLink } from "./ui.tsx";

export type TodayDecision = { type: "round"; item: WorkAttention } | { type: "proposal"; item: Proposal };

export function decisionKey(decision: TodayDecision): string {
  if (decision.type === "proposal") return decision.item.id;
  const { task, job, round, stage, kind, since } = decision.item;
  return JSON.stringify([task, job, round, stage, kind, since]);
}

// The two workbenches share the revision checks, draft handling and approval controls.
export function TodayDecisionCard({ decision, onDone, expanded }: {
  decision: TodayDecision; onDone(id: string): void; expanded: Set<string>;
}) {
  const { session, navigate, setDirty } = useWorkspace();
  const host = useRef<HTMLDivElement>(null);
  const mounted = useRef("");
  const latest = useRef(decision);
  latest.current = decision;
  const signature = JSON.stringify(decision);
  const id = decisionKey(decision);
  const done = useRef(onDone);
  done.current = onDone;
  const [completed, setCompleted] = useState(false);
  const privileged = decision.type === "proposal" && decision.item.operation.op === "exec.privileged";

  useEffect(() => {
    const root = host.current;
    if (!root || completed) return;
    const changed = () => { setCompleted(true); done.current(id); };
    let active = true;
    function apply() {
      if (!active || !root?.isConnected) return;
      const focused = document.activeElement;
      const editing = root.contains(focused) && focused?.matches("input, textarea, select, [contenteditable=true]");
      const draft = Array.from(root.querySelectorAll("textarea")).some(field => field.value.trim());
      const blocked = Boolean(root.querySelector(".is-busy, [data-menu-open], [aria-busy=true]"));
      setDirty("today:" + id, draft || blocked);
      if (mounted.current === signature || editing || draft || blocked) return;
      const current = latest.current;
      const context = { client: session.client, hub: session.hub, navigate, changed, expanded };
      if (current.type === "round") root.replaceChildren(attentionCard(current.item, context, "today"));
      else if (isWorkProposal(current.item)) root.replaceChildren(proposalCard(current.item, context));
      else if (isProjectDeployment(current.item)) root.replaceChildren(projectDeploymentCard(current.item, context));
      mounted.current = signature;
    }
    const afterEvent = () => queueMicrotask(apply);
    apply();
    const observer = new MutationObserver(afterEvent);
    observer.observe(root, { attributes: true, attributeFilter: ["class", "aria-busy", "data-menu-open"], subtree: true });
    for (const event of ["input", "focusout", "lumio-refresh-unblocked"]) root.addEventListener(event, afterEvent);
    return () => {
      active = false;
      observer.disconnect();
      for (const event of ["input", "focusout", "lumio-refresh-unblocked"]) root.removeEventListener(event, afterEvent);
      setDirty("today:" + id, false);
    };
  }, [session, navigate, setDirty, id, signature, expanded, completed]);

  if (privileged && decision.type === "proposal") return <RouteLink
    section="approvals" id={decision.item.id} navigate={navigate} icon="approvals" secondary={decision.item.reason}>
    {t("Run a command as administrator")}
  </RouteLink>;
  return <div className="rx-today-decision" ref={host} />;
}

export function ViewRun({ title, summary, kind, job }: { title: string; summary?: string; kind: string; job: string }) {
  const { navigate } = useWorkspace();
  return <article className="need need-ochre">
    <span className="need-icon"><Icon name="execution" /></span>
    <div className="need-main">
      <p className="need-kind">{kind}</p>
      <button className="need-title" type="button" onClick={() => navigate("execution", job)}>{title}</button>
      {summary && <p className="need-detail">{summary}</p>}
    </div>
    <button className="btn btn-small need-action" type="button" onClick={() => navigate("execution", job)}>{t("View run")}</button>
  </article>;
}
