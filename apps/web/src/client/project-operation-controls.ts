import type { ProjectOperationPolicy, Proposal, WorkProject } from "@lumio/schema";
import { errorText, type Client } from "./api.ts";
import { clear, failure, field, h, openDialog, select, toast } from "./dom.ts";
import { t } from "./i18n.ts";
import { proposalProject } from "./proposal-context.ts";
import { permissionFact } from "./round-permissions.ts";
import type { ProposalContext } from "./proposal-card.ts";

type Deployment = Proposal & { operation: Extract<Proposal["operation"], { op: "project.deploy" }> };
export const isProjectDeployment = (proposal: Proposal): proposal is Deployment => proposal.operation.op === "project.deploy";

export async function editProjectOperations(client: Client, project: WorkProject) {
  const { policy, runtimes } = await client.projectOperationSettings(project.id);
  const entries = runtimes.flatMap(runtime => runtime.entries.map(entry => ({ ...entry, runtime: runtime.runtime,
    label: `${runtime.name} · ${entry.entry}`, available: runtime.online && entry.ready })));
  const repositories = [...new Set(entries.map(entry => entry.repository).concat(policy?.repository ?? []))];
  const repo = select("repository", [["", t("Choose a registered repository")], ...repositories.map(value => [value, value] as [string, string])],
    policy?.repository ?? (repositories.includes(project.repo ?? "") ? project.repo : undefined));
  const commit = h("input", { type: "checkbox" });
  const check = select("check", []);
  const deployments = h("div", { class: "field" });
  const alert = h("div", { role: "alert" });
  const save = h("button", { type: "button", class: "btn btn-primary" }, t("Save"));
  const body = h("div", { class: "props" }, field(t("Repository"), repo), h("label", { class: "check-field" }, commit, t("Allow commits to task branches")),
    field(t("Independent check"), check), deployments, alert);
  const dialog = openDialog(t("Project operations"), body, [save]);
  const key = (entry: { runtime: string; entry: string; entry_version: string }) => `${entry.runtime}/${entry.entry}/${entry.entry_version}`;
  let selectedDeploy: Array<{ box: HTMLInputElement; entry: NonNullable<ProjectOperationPolicy["deploy"]>[number] }> = [];
  const refresh = () => {
    const matching = entries.filter(entry => entry.repository === repo.value);
    const original = policy?.repository === repo.value ? policy : undefined;
    commit.disabled = !matching.some(entry => entry.kind === "commit" && entry.available);
    commit.checked = !!original?.allow_task_commit;
    const existingCheck = original?.check ? key(original.check) : "";
    const availableChecks = matching.filter(entry => entry.kind === "check" && entry.available);
    clear(check, h("option", { value: "" }, t("None")), ...availableChecks.map(entry => h("option", { value: key(entry) }, entry.label)),
      ...(existingCheck && !availableChecks.some(value => key(value) === existingCheck) ? [
        h("option", { value: existingCheck }, t("Previously registered check")),
      ] : []));
    check.value = existingCheck;
    selectedDeploy = matching.flatMap(entry => entry.kind === "deploy" && entry.target ? [{
      entry: { runtime: entry.runtime, entry: entry.entry, entry_version: entry.entry_version, target: entry.target },
      box: h("input", { type: "checkbox", disabled: !entry.available && !original?.deploy.some(value => key(value) === key(entry)), checked: !!original?.deploy.some(value => key(value) === key(entry)) }),
    }] : []);
    for (const entry of original?.deploy ?? []) {
      if (!selectedDeploy.some(value => key(value.entry) === key(entry))) selectedDeploy.push({ entry, box: h("input", { type: "checkbox", checked: true }) });
    }
    clear(deployments, h("span", {}, t("Deployment targets")),
      ...(selectedDeploy.length ? selectedDeploy.map(({ box, entry }) => h("label", { class: "check-field" }, box,
        `${entry.target} · ${matching.find(value => key(value) === key(entry))?.label ?? entry.entry}`)) : [h("p", { class: "muted" }, t("No trusted deployment executor is registered here."))]));
    save.disabled = !repo.value;
  };
  repo.addEventListener("change", refresh);
  refresh();
  save.addEventListener("click", () => void (async () => {
    save.disabled = true;
    clear(alert);
    try {
      const target = entries.find(entry => key(entry) === check.value) ?? (policy?.repository === repo.value && policy.check && key(policy.check) === check.value ? policy.check : undefined);
      await client.updateProjectOperationSettings(project.id, { expected_revision: policy?.revision ?? 0, policy: {
        repository: repo.value, allow_task_commit: commit.checked,
        ...(target ? { check: { runtime: target.runtime, entry: target.entry, entry_version: target.entry_version } } : {}),
        deploy: selectedDeploy.filter(({ box }) => box.checked).map(({ entry }) => entry),
      } });
      dialog.close();
      toast(t("Project settings saved"));
    } catch (cause) { clear(alert, failure(errorText(cause))); save.disabled = false; }
  })());
}

export function projectDeploymentCard(proposal: Deployment, ctx: ProposalContext): HTMLElement {
  const { args } = proposal.operation;
  const approve = h("button", { type: "button", class: "btn btn-primary", disabled: true, "data-pad-action": "primary", "data-pad-hold": true },
    t("Approve deployment to {0}", args.target));
  const reject = h("button", { type: "button", class: "btn", "data-pad-action": "reject" }, t("Reject"));
  const status = h("p", { role: "status" }, t("Loading…"));
  const error = h("div", { role: "alert" });
  const load = () => {
    void ctx.client.projectDeployment(proposal.id).then(({ ready, receipt }) => {
      approve.disabled = !ready;
      status.textContent = receipt.status === "succeeded" && receipt.result.kind === "deploy"
        ? t("Verified running version {0}", receipt.result.running_version)
        : receipt.status === "waiting_approval" ? (ready ? t("Executor ready") : t("Executor unavailable or request changed"))
        : t(deploymentStatus[receipt.status]);
    }, () => { status.textContent = t("Deployment status unavailable"); });
  };
  load();
  const decide = async (yes: boolean) => {
    approve.disabled = reject.disabled = true;
    clear(error);
    try {
      await (yes ? ctx.client.acceptProposal(proposal.id) : ctx.client.rejectProposal(proposal.id));
      ctx.changed();
    } catch (cause) { clear(error, failure(errorText(cause))); reject.disabled = false; load(); }
  };
  approve.addEventListener("click", () => void decide(true));
  reject.addEventListener("click", () => void decide(false));
  const checkStatus = { not_run: "Check not run", running: "Check running", passed: "Check passed", failed: "Check failed" } as const;
  return h("article", { class: "attn attn-ochre", "data-pad-row": proposal.id },
    h("button", { type: "button", class: "attn-title", onclick: () => ctx.navigate("work", args.context.task) }, t("Deploy to {0}", args.target)),
    h("dl", { class: "permission-facts" },
      h("div", {}, h("dt", {}, t("Project")), h("dd", {}, proposalProject(ctx.client, args.context.project))),
      permissionFact(t("Repository"), args.context.repository), permissionFact(t("Main commit"), args.commit),
      permissionFact(t("Deployment target"), args.target), permissionFact(t("Independent check"), t(checkStatus[args.check]))),
    h("details", {}, h("summary", {}, t("Trusted entry")), h("dl", { class: "permission-facts" },
      permissionFact(t("Runtime identity"), args.executor), permissionFact(t("Trusted entry"), args.entry), permissionFact(t("Entry version"), args.entry_version))),
    status, error,
    proposal.status === "pending" ? h("div", { class: "attn-actions" }, approve, reject) : null);
}

const deploymentStatus = {
  waiting_approval: "Waiting for your approval", queued: "Deployment queued", running: "Deployment running",
  succeeded: "Deployed", failed: "Deployment failed", denied: "Rejected", unknown: "Deployment result needs verification",
} as const;
