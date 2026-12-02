import { ProjectHelperPolicy, type WorkProject } from "@lumio/schema";
import { errorText, type Client } from "./api.ts";
import { workPatchCommand } from "./commands.ts";
import { field, h, openDialog } from "./dom.ts";
import { t } from "./i18n.ts";

/** The submitted revision is the one the owner saw when opening the form. */
export async function editProjectHelpers(client: Client, project: WorkProject, saved: (project: WorkProject) => void) {
  const runtimes = await client.runtimes();
  const current = project.helpers;
  const choices = runtimes.flatMap(runtime => runtime.registration.engines.map(engine => {
    const entry = { runtime: runtime.actor, target: engine.name + "@" + runtime.registration.name };
    const checkbox = h("input", { type: "checkbox" });
    checkbox.checked = current?.targets.some(item => item.runtime === entry.runtime && item.target === entry.target) ?? false;
    return { entry, checkbox };
  }));
  const numeric = (value: number, min: number, max: number) => h("input", { type: "number", required: true, min, max, value: String(value) });
  const count = numeric(current?.max_jobs ?? 3, 1, 100);
  const minutes = numeric(current?.max_minutes ?? 30, 1, 10080);
  const gpuMinutes = numeric(current?.max_gpu_minutes ?? 0, 0, 161280);
  const devices = h("input", { type: "text", placeholder: "0, 1", value: current?.gpu_ids.join(", ") ?? "" });
  const error = h("p", { role: "alert", class: "error", hidden: true });
  const form = h("form", { class: "form-stack project-helpers" },
    h("div", { class: "field" }, h("span", { class: "field-label" }, t("Default working directory")),
      project.workdir ? h("code", {}, project.workdir) : h("span", {}, t("Device default (~)"))),
    h("fieldset", {}, h("legend", {}, t("Allowed helpers")), ...choices.map(({ entry, checkbox }) => h("label", { class: "helper-choice" }, checkbox, entry.target))),
    field(t("Rounds per root task"), count), field(t("Minutes per root task"), minutes),
    field(t("Allowed GPU indices"), devices), field(t("GPU minutes per root task"), gpuMinutes), error);
  let busy = false;
  const save = h("button", { class: "btn btn-primary", type: "button", onclick: () => form.requestSubmit() }, t("Save"));
  const disable = h("button", { class: "btn btn-quiet", type: "button", onclick: () => void submit(null) }, t("Require individual approval"));
  const dialog = openDialog(t("Helper permissions"), form, current ? [disable, save] : [save]);
  function show(message: string) { error.textContent = message; error.hidden = false; }
  async function submit(policy: ProjectHelperPolicy | null) {
    if (busy) return;
    busy = save.disabled = disable.disabled = true;
    try {
      const request = workPatchCommand(project, { helpers: policy });
      if (request) {
        const value = await client.workCommand(request);
        if (value.kind !== "project") throw new Error(t("Could not save"));
        saved(value.project);
      }
      dialog.close();
    } catch (cause) { show(errorText(cause)); }
    finally { busy = save.disabled = disable.disabled = false; }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (project.auto_worktree && !project.workdir) { show(t("Set the repository directory for automatic Git worktrees.")); return; }
    const indices = devices.value.trim() ? devices.value.split(",").map(value => /^\d+$/.test(value.trim()) ? Number(value) : NaN) : [];
    const policy = ProjectHelperPolicy.safeParse({ targets: choices.filter(item => item.checkbox.checked).map(item => item.entry),
      max_jobs: count.valueAsNumber, max_minutes: minutes.valueAsNumber, gpu_ids: indices, max_gpu_minutes: gpuMinutes.valueAsNumber });
    if (!policy.success) { show(t("Select a helper and enter valid limits and unique GPU indices.")); return; }
    void submit(policy.data);
  });
  return dialog;
}
