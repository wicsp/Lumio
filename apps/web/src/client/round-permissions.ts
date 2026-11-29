import type { StagePermissions, WorkTask } from "@lumio/schema";
import { permissionItemLabel, permissionItems } from "./commands.ts";
import { h } from "./dom.ts";
import { t } from "./i18n.ts";

const accessRank = { read: 0, write: 1, full: 2 } as const;

export function roundPermissionBase(task: WorkTask, stageId = task.plan?.stage) {
  const stage = task.plan?.plan.stages.find(value => value.id === stageId);
  if (stage?.kind === "agent") return { permissions: stage, source: t("Plan step “{0}”", stage.id) };
  if (!task.plan && task.grants) return { permissions: task.grants, source: t("Task authorization") };
  return { permissions: {}, source: t("Default permissions") };
}

export function roundPermissionPreview(base: StagePermissions, previous: StagePermissions, requested: StagePermissions) {
  const baseline = base.access ?? "write";
  const change = requested.access ?? baseline;
  const access = accessRank[change] > accessRank[baseline] ? change : baseline;
  const next = {
    access, git: Boolean(base.git || requested.git),
    secrets: [...new Set([...(base.secrets ?? []), ...(requested.secrets ?? [])])],
  };
  const items = new Set(permissionItems(next));
  const expires = permissionItems(previous).filter(item => item === "full" || item === "write"
    ? accessRank[item] > accessRank[access] : !items.has(item));
  return { next, expires };
}

export function roundPermissionsText(permissions: StagePermissions, sandbox?: string): string {
  const access = permissions.access ?? "write";
  const accessLabel = sandbox === "none" && access !== "full" ? t("Runtime account access (no sandbox)")
    : access === "read" ? t("Read only") : permissionItemLabel(access);
  const git = access === "full" || sandbox === "none" ? undefined
    : permissions.git ? permissionItemLabel("git") : t("Git writes not granted");
  return [accessLabel, git, ...(permissions.secrets ?? []).map(name => permissionItemLabel(`secret:${name}`))]
    .filter(Boolean).join(t(" · "));
}

export function permissionFact(label: string, value: string): HTMLElement {
  return h("div", {}, h("dt", {}, label), h("dd", {}, value));
}
