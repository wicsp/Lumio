/**
 * 一键委派（ADR 0044，E1-4）：下一次委派给谁由 Hub 推导（next_target），
 * 不带 to 提交即按同一规则派出；换人就是显式 to，之后这个任务一直沿用。
 */
import type { WorkCommandRequest, WorkTask } from "@lumio/schema";
import { ApiClientError } from "@lumio/api-client";
import { errorText, type Client } from "./api.ts";
import { clear, h, icon, openMenu, toast } from "./dom.ts";
import type { Navigate } from "./navigation.ts";
import { engineTargets, newRequestId } from "./commands.ts";
import { t } from "./i18n.ts";
import { turnGroup } from "./turn.ts";

type NextTarget = NonNullable<WorkTask["next_target"]>;

/** 列表里能一键委派的条目：轮到你、普通待办、未阻塞、Hub 推导出了目标。 */
export function quickDelegateTarget(task: WorkTask): NextTarget | undefined {
  if (turnGroup(task) !== "todo" || task.turn.reason !== "todo") return undefined;
  return task.next_target;
}

/** 不带 to：交给 next_target；带 to：人手动换人（计划步骤固定时不能换）。 */
export function quickDispatchCommand(task: Pick<WorkTask, "id" | "revision">, to?: string, requestId = newRequestId()): WorkCommandRequest {
  return { request_id: requestId, operation: { op: "work.task.dispatch", args: { task: task.id, ...(to ? { to } : {}), expected_revision: task.revision } } };
}

/** 目标来源的简短说明，用在按钮提示与任务详情。 */
export function targetSourceLabel(source: NextTarget["source"] | "explicit"): string {
  return { plan: t("plan step"), last_round: t("last round"), project: t("project default"), explicit: t("chosen by you") }[source];
}

export function nextTargetText(next: NextTarget): string {
  return t("{0} ({1})", next.target, targetSourceLabel(next.source));
}

export function dispatchToast(target: string, viewRun?: () => void): void {
  toast(t("Dispatched to {0}", target), "ok", viewRun ? { label: t("View run"), run: viewRun } : undefined, { singleLine: true });
}

export interface QuickDelegateUpdates {
  dispatched(target: string): void;
  refresh(changed: boolean): void | Promise<unknown>;
  settled(): void;
}

/** A confirmed dispatch can be projected from its receipt until the task read catches up. */
export class ConfirmedDispatches {
  private entries = new Map<string, { revision: number; target: string }>();

  add(task: WorkTask, target: string): void {
    this.entries.set(task.id, { revision: task.revision, target });
  }

  target(task: WorkTask): string | undefined {
    const entry = this.entries.get(task.id);
    return entry && task.revision <= entry.revision && task.outcome === "open" && task.turn.reason !== "working" ? entry.target : undefined;
  }

  reconcile(tasks: readonly WorkTask[]): void {
    const stale = new Set(tasks.filter(task => this.target(task)).map(task => task.id));
    for (const id of this.entries.keys()) if (!stale.has(id)) this.entries.delete(id);
  }
}

function unconfirmed(cause: unknown): boolean {
  return !(cause instanceof ApiClientError) || cause.code === "INTERNAL" && (cause.status === undefined || cause.status >= 500 || cause.status < 300);
}

/** 一键委派（ADR 0044）：按 Hub 推导的目标派出；小箭头换人，之后这个任务一直交给新的 agent。 */
export function quickDelegateActions(client: Client, task: WorkTask, navigate: Navigate,
  updates: QuickDelegateUpdates): { controls: HTMLElement; error: HTMLElement } | undefined {
  const next = quickDelegateTarget(task);
  if (!next) return undefined;
  const label = t("Delegate to {0}", next.target);
  const go = h("button", { type: "button", class: "btn btn-small quick-delegate", "data-pad-action": "delegate", title: t("Delegate to {0}", nextTargetText(next)), "aria-label": label },
    icon("play"), h("span", { class: "quick-delegate-label" }, t("Delegate")));
  const pick = h("button", { type: "button", class: "btn btn-small quick-delegate-pick", title: next.source === "plan" ? t("Set by the plan step") : t("Delegate to someone else"),
    "aria-label": t("Delegate to someone else"), disabled: next.source === "plan" }, icon("down"));
  const status = h("span", { class: "quick-delegate-status", role: "status" });
  const error = h("span", { class: "quick-delegate-error", role: "alert" });
  const group = h("span", { class: "quick-delegate-group" }, go, pick, status);
  let requestId = newRequestId(), previous: string | undefined, uncertain = false;
  const send = async (to?: string) => {
    if (go.disabled || !group.isConnected || group.closest("[hidden]")) return;
    if (uncertain) to = previous || undefined;
    if (previous !== undefined && previous !== (to ?? "")) requestId = newRequestId();
    previous = to ?? "";
    const focused = document.activeElement === go || document.activeElement === pick;
    if (focused) { group.tabIndex = -1; group.focus({ preventScroll: true }); }
    go.disabled = pick.disabled = true;
    group.classList.add("is-busy");
    group.setAttribute("aria-busy", "true");
    go.setAttribute("aria-label", t("Delegating…"));
    clear(go, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", { class: "quick-delegate-label" }, t("Delegating…")));
    status.textContent = t("Delegating…");
    error.textContent = "";

    let accepted = false;
    let target: string | undefined;
    try {
      const result = await client.workCommand(quickDispatchCommand(task, to, requestId));
      uncertain = false;
      if (result.kind === "job") {
        accepted = true;
        target = result.target ?? to ?? next.target;
        dispatchToast(target, () => navigate("execution", result.job.spec.id, "from-dispatch-toast"));
      } else if (result.kind === "proposal") {
        accepted = true;
        status.textContent = t("Waiting for your approval");
        go.setAttribute("aria-label", t("Waiting for your approval"));
        clear(go, icon("clock"), h("span", { class: "quick-delegate-label" }, t("Waiting for your approval")));
        toast(t("Waiting for your approval"));
      } else throw new Error(t("Unable to confirm delegation. Checking the task…"));
    } catch (cause) {
      uncertain = unconfirmed(cause);
      if (uncertain) {
        status.textContent = t("Unable to confirm delegation. Checking the task…");
        error.textContent = status.textContent;
        await updates.refresh(true);
        error.textContent = t("Delegation is unconfirmed. You can retry the same request.");
      } else error.textContent = errorText(cause);
    } finally {
      group.classList.remove("is-busy");
      group.removeAttribute("aria-busy");
      if (!accepted) {
        status.textContent = "";
        go.disabled = false;
        pick.disabled = uncertain || next.source === "plan";
        go.setAttribute("aria-label", label);
        clear(go, icon("play"), h("span", { class: "quick-delegate-label" }, t("Delegate")));
        if (document.activeElement === group) go.focus({ preventScroll: true });
      }
    }
    if (target) updates.dispatched(target);
    if (!uncertain) void updates.refresh(accepted);
    updates.settled();
  };
  go.addEventListener("click", () => void send());
  pick.addEventListener("click", async () => {
    try {
      const targets = engineTargets(await client.runtimes());
      if (!pick.isConnected || pick.disabled || pick.closest("[hidden]")) return;
      openMenu(pick, targets.map(x => ({ value: x.target, label: x.label, selected: x.target === next.target, icon: icon("bot") })), value => void send(value));
    } catch (cause) { toast(errorText(cause), "error"); }
  });
  return { controls: group, error };
}
