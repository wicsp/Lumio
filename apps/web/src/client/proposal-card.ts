/**
 * agent 的委派、交接计划与计划模板提议（ADR 0031 第 2 节、0032、0049）：一张卡片说清楚「谁想让谁做什么」，一键批准或拒绝。
 * 计划与模板完整列出每一步的权限与钩子命令（ADR 0049：含钩子或 full 权限的计划必须完整展示后由人批准）。
 * 批准后 Hub 以提议作者的身份、按提议时看到的任务版本执行；任务在这之后被改过时，Hub 拒绝执行并说明。
 */
import type { Proposal, WorkCommandProposal } from "@lumio/schema";
import { errorText, isConflict, type Client } from "./api.ts";
import { formatTime } from "./commands.ts";
import { append, clear, failure, h, icon } from "./dom.ts";
import { ago } from "./format.ts";
import { t } from "./i18n.ts";
import { hookText, permissionSummary, planRows } from "./plan.ts";
import type { Navigate } from "./navigation.ts";
import { actorLabel, proposalActor, proposalProject, proposalTime, unknownObject } from "./proposal-context.ts";

export type WorkProposal = Proposal & { operation: WorkCommandProposal };
export const isWorkProposal = (proposal: Proposal): proposal is WorkProposal => proposal.operation.op === "work.command";

type DispatchArgs = Extract<WorkCommandProposal["args"]["operation"], { op: "work.task.dispatch" }>["args"];

export function pendingDispatchArgs(proposal: Proposal): DispatchArgs | undefined {
  if (proposal.status !== "pending" || !isWorkProposal(proposal)) return undefined;
  const op = proposal.operation.args.operation;
  return op.op === "work.task.dispatch" ? op.args : undefined;
}

export function dispatchSummary(proposal: Proposal, args: DispatchArgs, client: Client, openTask?: () => void): HTMLElement {
  const proposer = h("dd", { title: proposal.author }, unknownObject(proposal.author));
  const title = h("dd", { title: args.task }, unknownObject(args.task));
  const description = h("dd", { class: "dispatch-description" }, t("Loading…"));
  const project = h("dd", {}, "—");
  void proposalActor(client, proposal.author).then(actor => { if (actor) proposer.textContent = actorLabel(actor); });
  void client.workTask(args.task).then(({ task }) => {
    clear(title, openTask
      ? h("button", { type: "button", class: "dispatch-task-link", "data-pad-action": "detail", onclick: openTask }, task.title)
      : h("strong", {}, task.title));
    description.textContent = task.description.trim() || t("No description.");
    if (openTask) clear(project, task.project ? proposalProject(client, task.project) : t("No project"));
  }, () => { description.textContent = t("Task description unavailable."); });
  // Hub freezes the destination in the proposal. The task's current next_target may differ.
  return h("dl", { class: "dispatch-summary" },
    h("dt", {}, t("Proposed by")), proposer,
    h("dt", {}, t("Task title")), title,
    h("dt", {}, t("Task description")), description,
    h("dt", {}, t("Assigned to")), h("dd", {}, h("span", { class: "mono" }, args.to ?? t("Target not recorded"))),
    openTask ? h("dt", {}, t("Project")) : null, openTask ? project : null);
}

/** 一句话标题（审批列表、今日卡片）。 */
export function proposalTitle(proposal: WorkProposal, author: string, task: string): string {
  const op = proposal.operation.args.operation;
  if (op.op === "work.plan_template.save") return op.args.template ? t("{0} proposes updating the plan template “{1}”", author, op.args.name) : t("{0} proposes saving a plan template “{1}”", author, op.args.name);
  if (op.op === "work.task.dispatch") return op.args.to ? t("{0} wants to delegate “{1}” to {2}", author, task, op.args.to) : t("{0} wants to delegate “{1}”", author, task);
  return op.args.plan ? t("{0} proposes a handoff plan for “{1}”", author, task) : t("{0} proposes removing the plan from “{1}”", author, task);
}

/** 提议的具体内容：委派附带的评论，或计划的每一步。 */
export function proposalBody(proposal: WorkProposal): HTMLElement | null {
  const op = proposal.operation.args.operation;
  if (op.op === "work.task.dispatch") return op.args.comment ? h("p", { class: "attn-summary" }, op.args.comment) : null;
  if (!op.args.plan) return null;
  const plan = op.args.plan, rows = planRows(plan.stages), parallel = new Set((rows ?? []).filter(row => row.length > 1).flat());
  const risky = plan.stages.some(stage => stage.kind === "agent" && (stage.access === "full" || stage.hooks || stage.secrets?.length));
  return h("div", { class: "proposal-plan-wrap" },
    h("ol", { class: "proposal-plan" }, ...plan.stages.map(stage => h("li", {},
      icon(stage.kind === "agent" ? "bot" : "flag"),
      h("span", {}, stage.kind === "agent" ? t("{0}: {1}", stage.agent, stage.instruction.split("\n")[0]!.slice(0, 120)) : t("Checkpoint: {0}", stage.prompt),
        parallel.has(stage.id) ? h("span", { class: "muted" }, t(" · in parallel")) : null,
        !rows && stage.after ? h("span", { class: "muted" }, t(" · after {0}", stage.after.join(", ") || t("nothing"))) : null,
        stage.kind === "agent" && stage.back_to ? h("span", { class: "muted" }, t(" · may send back to {0}", stage.back_to)) : null,
        stage.kind === "agent" ? h("span", { class: `proposal-perm${stage.access === "full" ? " is-risky" : ""}` }, permissionSummary(stage)) : null,
        ...(stage.kind === "agent" && stage.hooks ? [
          stage.hooks.before ? h("code", { class: "proposal-hook" }, t("before: {0}", hookText(stage.hooks.before))) : null,
          stage.hooks.after ? h("code", { class: "proposal-hook" }, t("after: {0}", hookText(stage.hooks.after))) : null] : []))))),
    plan.finish === "auto" ? h("p", { class: "muted" }, t("When the plan ends, the task is marked done automatically.")) : null,
    risky ? h("p", { class: "proposal-warn" }, icon("alert"), t("This plan runs commands or grants extra access. Check every step before approving.")) : null);
}

/** Permission-bearing plan proposals require a deliberate gamepad hold. */
export function riskyProposal(proposal: WorkProposal): boolean {
  const op = proposal.operation.args.operation;
  if (op.op === "work.task.dispatch" || !op.args.plan) return false;
  return op.args.plan.stages.some(stage => stage.kind === "agent"
    && (stage.access === "full" || !!stage.hooks));
}

export interface ProposalContext { client: Client; navigate: Navigate; changed(updated?: Proposal): void }

/** 今日与审批页共用的卡片。 */
export function proposalCard(proposal: WorkProposal, ctx: ProposalContext, layout?: "approvals"): HTMLElement {
  const op = proposal.operation.args.operation;
  const args = op.args;
  // 计划模板提议没有任务（ADR 0049 第 6 节）：标题不是跳转按钮。
  const task = "task" in args ? args.task : undefined;
  const dispatch = layout === "approvals" && op.op === "work.task.dispatch" ? op.args : undefined;
  const advisory = dispatch ? proposal.reason.split("\n").slice(1).join("\n") : "";
  let heading: HTMLElement;
  let project: HTMLElement | undefined;
  if (dispatch) {
    heading = dispatchSummary(proposal, dispatch, ctx.client, () => ctx.navigate("work", dispatch.task));
  } else {
    const openTask = task ? () => ctx.navigate("work", task) : undefined;
    const taskButton = (text: string) =>
      h("button", { type: "button", class: "attn-title", title: task, "data-pad-action": "detail", onclick: openTask }, text);
    heading = layout === "approvals"
      ? h("div", { title: proposal.author }, h("p", { class: "attn-title", title: task }, proposal.reason))
      : task ? taskButton(proposal.reason) : h("p", { class: "attn-title" }, proposal.reason);
    if (task && layout === "approvals") project = h("span", {}, "—");
    const projectValue = project;
    const detail = task ? ctx.client.workTask(task).catch(() => undefined) : Promise.resolve(undefined);
    void detail.then(result => {
      if (result && projectValue) clear(projectValue, result.task.project ? proposalProject(ctx.client, result.task.project) : t("No project"));
    });
    void Promise.all([proposalActor(ctx.client, proposal.author), detail]).then(([actor, result]) => {
      const author = actor ? actorLabel(actor) : layout === "approvals" ? unknownObject(proposal.author) : t("An agent");
      const taskTitle = result?.task.title ?? (task && layout === "approvals" ? unknownObject(task) : proposal.reason);
      const text = proposalTitle(proposal, author, taskTitle);
      if (layout === "approvals") {
        clear(heading, result ? taskButton(text) : h("p", { class: "attn-title", title: task }, text));
      } else heading.textContent = text;
    });
  }
  const card = h("article", { tabindex: "0", "data-pad-row": proposal.id, title: layout === "approvals" ? proposal.id : undefined, class: `attn ${proposal.status === "pending" ? "attn-ochre" : "attn-done-state"}` });
  const error = h("div", { role: "alert" });
  const approve = h("button", { type: "button", class: "btn btn-primary btn-small", "data-pad-action": "primary", "data-pad-hold": riskyProposal(proposal) }, icon("check"), t("Approve"));
  const reject = h("button", { type: "button", class: "btn btn-small", "data-pad-action": "reject" }, icon("close"), t("Reject"));
  let busy = false;
  const decide = async (yes: boolean) => {
    if (busy) return;
    busy = true; approve.disabled = reject.disabled = true; clear(error);
    card.classList.add("is-busy");
    const submit = yes ? approve : reject;
    clear(submit, h("span", { class: "spinner", "aria-hidden": "true" }), t("Submitting…"));
    try {
      const updated = await (yes ? ctx.client.acceptProposal(proposal.id) : ctx.client.rejectProposal(proposal.id));
      clear(card, h("p", { class: "attn-done" }, icon("check"), yes ? (task ? t("Approved. Lumio is carrying it out.") : t("Approved. The template is saved.")) : t("Rejected.")));
      card.classList.add("is-done");
      card.classList.remove("is-busy");
      ctx.changed(updated);
    } catch (cause) {
      clear(error, failure(isConflict(cause) ? t("The task changed after this was proposed, so it can't be applied. Reject it and ask again if needed.") : errorText(cause)));
      busy = false; approve.disabled = reject.disabled = false;
      clear(submit, icon(yes ? "check" : "close"), t(yes ? "Approve" : "Reject"));
      card.classList.remove("is-busy");
    }
  };
  approve.addEventListener("click", () => void decide(true));
  reject.addEventListener("click", () => void decide(false));
  append(card,
    h("header", { class: "attn-head" },
      h("span", { class: "attn-icon" }, icon("approvals")),
      h("div", { class: "attn-heading" },
        dispatch ? null : h("p", { class: "attn-kind" }, proposal.status === "pending" ? t("Waiting for your approval") : proposal.status === "accepted" ? t("Approved") : proposal.status === "rejected" ? t("Rejected") : t("Withdrawn")),
        heading,
        project && h("p", { class: "attn-meta" }, t("Project"), " · ", project),
        layout === "approvals"
          ? proposalTime(proposal.created, "attn-meta")
          : h("p", { class: "attn-meta", title: formatTime(proposal.created) }, ago(proposal.created)),
        layout === "approvals" && proposal.decided ? h("p", { class: "attn-meta" }, t("Decided"), " · ", proposalTime(proposal.decided)) : null)),
    advisory ? h("p", { class: "dispatch-advisory" }, advisory) : null,
    proposalBody(proposal),
    proposal.status === "pending" ? h("div", { class: "attn-actions" }, approve, reject)
      : h("p", { class: "muted" }, proposal.status === "accepted" ? t("Approved") : proposal.status === "rejected" ? t("Rejected")
        : proposal.superseded_by ? t("Withdrawn: replaced by a newer proposal from the same agent.") : t("Withdrawn by the agent.")),
    error);
  return card;
}
