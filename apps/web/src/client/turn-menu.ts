import type { WorkTask } from "@lumio/schema";
import { errorText, isConflict, type Client } from "./api.ts";
import { confirmDialog, icon, openMenu, promptDialog, toast } from "./dom.ts";
import { t } from "./i18n.ts";
import { TURN_ACTION_DONE, TURN_ACTION_ICONS, TURN_ACTION_LABELS, turnActionCommand, turnActions, type TurnAction } from "./turn.ts";

/** Today and Work use the same revision-aware task decisions and confirmations. */
export function taskTurnMenu(client: Client, task: WorkTask, anchor: HTMLElement, changed: (task?: WorkTask) => void | Promise<void>,
  failed: () => void, extra: { label: string; run(): void }[] = []): void {
  if (anchor.hasAttribute("aria-busy")) return;
  const choices = turnActions(task).map(action => ({
    value: action, label: TURN_ACTION_LABELS[action], icon: icon(TURN_ACTION_ICONS[action]),
  }));
  openMenu(anchor, [...choices, ...extra.map(({ label }, index) => ({ value: String(index), label }))], async value => {
    const actionIndex = Number(value);
    if (Number.isInteger(actionIndex)) { extra[actionIndex]?.run(); return; }
    const action = value as TurnAction;
    let note: string | undefined;
    if (action === "external") {
      note = await promptDialog({ title: t("What are you waiting for?"), placeholder: t("e.g. a reply from someone, a delivery…"), confirm: t("Continue") });
      if (!note) return;
    }
    if (task.turn.reason === "working" && action !== "external" && !(await confirmDialog({
      title: t("Stop the running round?"), message: t("An agent is still working on this task. Stop its round and continue?"), confirm: t("Continue"), danger: true,
    }))) return;
    anchor.setAttribute("aria-busy", "true");
    anchor.classList.add("is-busy");
    try {
      const result = await client.workCommand(turnActionCommand(task, action, note));
      toast(TURN_ACTION_DONE[action]);
      anchor.classList.remove("is-busy");
      await changed(result.kind === "task" ? result.task : undefined);
    } catch (cause) {
      toast(isConflict(cause) ? t("The task changed elsewhere; the list was refreshed") : errorText(cause), "error");
      failed();
    } finally {
      anchor.classList.remove("is-busy");
      anchor.removeAttribute("aria-busy");
      anchor.dispatchEvent(new Event("lumio-refresh-unblocked", { bubbles: true }));
    }
  });
}
