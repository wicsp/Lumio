/**
 * 删除与撤销（ADR 0038）。删除即移入回收站：确认框写清后果，成功后给出带「撤销」的提示。
 * 只有人能删除；Hub 对 agent 直接拒绝，这里不做额外判断。
 */
import { ApiClientError } from "@lumio/api-client";
import type { TrashItem, WorkProject, WorkTask } from "@lumio/schema";
import { errorText, isConflict, type Client } from "./api.ts";
import { newRequestId } from "./commands.ts";
import { clear, h, icon, openConfirmation, toast } from "./dom.ts";
import { t } from "./i18n.ts";
import { knowledgeReferences, referenceConsequence } from "./resources.ts";

/** Keep the delete button outside the row's open control, including for keyboard activation. */
export function deletableRow(row: HTMLElement, name: string, run: () => void): HTMLElement {
  return h("div", { class: "delete-row" }, row,
    h("button", { type: "button", class: "icon-btn row-delete", title: t("Delete"), "aria-label": t("Delete {0}", name), onclick: run }, icon("trash")));
}

interface DeleteTarget {
  /** The object's title, shown in bold. */
  name: string;
  /** Extra consequences shown above the standard retention line. */
  consequences?: string[];
  run(requestId: string): Promise<TrashItem>;
}

export interface DeleteOptions extends DeleteTarget {
  /** Dialog title, e.g. "Delete this task?" */
  title: string;
  /** Load a changed target so the user can confirm the updated consequences. */
  refresh?(): Promise<DeleteTarget>;
  /** Called after the object is in the trash (close the detail, refresh lists…). */
  deleted(item: TrashItem): void;
  /** Called after Undo restored it. */
  restored?(item: TrashItem): void;
}

export function confirmDelete(client: Client, options: DeleteOptions): void {
  let target: DeleteTarget = options;
  // Reuse the request ID when retrying an unchanged command after an unclear failure.
  let requestId = newRequestId("delete");
  const body = h("div", { class: "form-stack delete-confirm" });
  const render = () => clear(body,
    h("p", { class: "delete-name" }, target.name),
    ...(target.consequences ?? []).map(text => h("p", { class: "delete-consequence" }, icon("alert"), h("span", {}, text))),
    h("p", { class: "muted" }, t("It stays in Recently deleted for 30 days, where you can restore it or delete it permanently.")));
  render();
  openConfirmation({
    title: options.title, confirm: t("Delete"), danger: true, icon: icon("trash"), body,
    run: async () => {
      try { return await target.run(requestId); }
      catch (cause) {
        if (!options.refresh || !isConflict(cause)) throw cause;
        target = await options.refresh();
        requestId = newRequestId("delete");
        render();
        throw new ApiClientError({ code: "CONFLICT", message: t("This item changed. Review the updated details and confirm again.") }, 409);
      }
    },
    completed: item => {
      options.deleted(item);
      toast(t("Moved to Recently deleted"), "ok", { label: t("Undo"), run: () => void restoreItem(client, item, options.restored) });
    },
  });
}

export async function prepareWorkDelete(client: Client, item: WorkTask | WorkProject): Promise<Omit<DeleteOptions, "deleted" | "restored">> {
  const isTask = item.type === "task";
  const refresh = async (): Promise<DeleteTarget> => {
    const [record, references, tasks] = await Promise.all([
      isTask ? client.workTask(item.id).then(detail => detail.task) : client.workProject(item.id),
      isTask ? knowledgeReferences(client, item.id) : undefined,
      isTask ? undefined : client.workTasks({ project: item.id }).catch(() => undefined),
    ]);
    const consequences = record.type === "task" ? referenceConsequence(references)
      : [tasks === undefined ? t("Tasks in this project will be kept and moved to No project.")
        : tasks.length ? t("Its {0} tasks will be kept and moved to No project. Restoring the project puts them back.", tasks.length) : t("This project has no tasks.")];
    if (record.type === "task" && record.turn.reason === "working") {
      consequences.unshift(t("{0} is working on this task. That round will be stopped first; its run record is kept.", record.turn.holder));
    }
    return {
      name: record.title,
      consequences,
      run: async requestId => {
        const result = await client.workCommand(record.type === "task"
          ? { request_id: requestId, operation: { op: "work.task.delete", args: { task: record.id, expected_revision: record.revision } } }
          : { request_id: requestId, operation: { op: "work.project.delete", args: { project: record.id, expected_revision: record.revision } } });
        if (result.kind !== "trashed") throw new Error("unexpected result");
        return result.item;
      },
    };
  };
  return { ...await refresh(), title: t(isTask ? "Delete this task?" : "Delete this project?"), refresh };
}

export async function restoreItem(client: Client, item: TrashItem, restored?: (item: TrashItem) => void, quiet = false): Promise<boolean> {
  try {
    const result = await client.restoreTrash(item.id, { request_id: newRequestId("restore") });
    if (result.renamed && result.path) toast(t("Restored as {0}", result.path));
    else if (!quiet) toast(t("Restored"));
    restored?.(item);
    return true;
  } catch (cause) {
    toast(t("Couldn't restore: {0}", errorText(cause)), "error");
    return false;
  }
}
