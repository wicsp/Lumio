import type { PersonalProposal } from "@lumio/schema";
import { useEffect, useState } from "react";
import { errorText, type HubExtras } from "../api.ts";
import { t } from "../i18n.ts";
import { personalDateTime, personalSchedule } from "../personal-format.ts";
import { useResource } from "./resources.ts";

type Pending = { proposal: PersonalProposal; currentTitle?: string };

// Keep owner-only data out of the shared work snapshot, discussion and desk references.
export async function pendingPersonal(hub: Pick<HubExtras, "personalView">): Promise<Pending[]> {
  const view = await hub.personalView?.();
  if (!view) return [];
  return view.proposals.filter(p => p.status === "pending").map(proposal => {
    const op = proposal.operation.args.operation;
    const currentTitle = op.op === "personal.event.update"
      ? view.events.find(e => e.id === op.args.event)?.title ?? op.args.event
      : op.op === "personal.todo.update"
        ? view.todos.find(todo => todo.id === op.args.todo)?.title ?? op.args.todo
        : undefined;
    return { proposal, currentTitle };
  });
}

export function usePersonalApprovals(hub: HubExtras, revision: number, open: boolean, refreshReceipts: () => void) {
  const [counter, reload] = useState(0);
  const [saving, setSaving] = useState<string>();
  const [message, setMessage] = useState("");
  const resource = useResource(hub.personalView && revision > 0 ? "pd:personal" : undefined,
    `${revision}:${counter}`, () => pendingPersonal(hub));
  const pending = resource.data ?? [];
  const refresh = () => reload(v => v + 1);

  useEffect(() => {
    if (open) {
      setMessage("");
      reload(v => v + 1);
    }
  }, [open]);

  async function decide(id: string, decision: "approve" | "reject") {
    if (saving || !hub.personalDecide || !pending.some(p => p.proposal.id === id)) return;
    setSaving(id);
    setMessage("");
    try {
      const updated = await hub.personalDecide({ proposal: id, decision });
      // Invalidate any pre-decision poll before refreshing both views.
      resource.replace(pending.filter(p => p.proposal.id !== updated.id));
      setMessage(updated.status === "rejected" ? t("Rejected") :
        updated.result?.status === "pending_sync" ? t("Waiting for calendar sync") : t("Approved"));
    } catch (cause) {
      setMessage(errorText(cause));
    } finally {
      setSaving(undefined);
      refreshReceipts();
      refresh();
    }
  }

  return { pending, saving, message, decide, refresh, loading: resource.loading,
    error: resource.error, disabled: !hub.personalDecide || !!saving || !!resource.error };
}

export type PersonalApprovals = ReturnType<typeof usePersonalApprovals>;

export function PersonalApproval({ item, approvals }: { item: Pending; approvals: PersonalApprovals }) {
  const { proposal, currentTitle } = item;
  const operation = proposal.operation.args.operation;
  const args = operation.args;
  const kind = operation.op.startsWith("personal.event.") ? t("Calendar event") :
    operation.op.startsWith("personal.todo.") ? t("Personal to-do") : t("Journal entry");
  const title = "title" in args ? args.title : "content" in args ? args.content : undefined;
  const when = "schedule" in args && args.schedule ? personalSchedule(args.schedule) :
    "due" in args ? args.due ? `${t("Due")} ${personalDateTime(args.due)}` : t("Clear due date") :
    "occurred" in args ? personalDateTime(args.occurred) : "";

  return (
    <article className="space-y-2 py-3 text-sm [overflow-wrap:anywhere]" aria-busy={approvals.saving === proposal.id}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-[var(--pd-crimson)]">{t("Pending approval")}</span>
        <span className="text-[var(--pd-ink-2)]">{currentTitle ? t("Edit") : t("New")} · {kind}</span>
      </div>
      <strong className="block font-semibold">{currentTitle}{currentTitle && title && " → "}{title}</strong>
      {when && <div className="text-[var(--pd-ink-2)]">{when}</div>}
      <details className="text-[var(--pd-ink-2)]">
        <summary className="cursor-pointer">{t("Details")}</summary>
        <pre className="mt-2 whitespace-pre-wrap pd-mono text-xs">{JSON.stringify(operation, null, 2)}</pre>
      </details>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="pd-btn pd-btn-primary pd-btn-sm" disabled={approvals.disabled}
          onClick={() => void approvals.decide(proposal.id, "approve")}>{t("Approve")}</button>
        <button type="button" className="pd-btn pd-btn-danger pd-btn-sm" disabled={approvals.disabled}
          onClick={() => void approvals.decide(proposal.id, "reject")}>{t("Reject")}</button>
      </div>
    </article>
  );
}
