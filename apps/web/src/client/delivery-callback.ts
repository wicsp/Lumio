export const deliveryStatePattern = /^[A-Za-z0-9_-]{43}$/;
const projectPattern = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
const codePattern = /^[A-Za-z0-9_-]{1,256}$/;

export function deliveryCallback(url: URL, pending: string | null) {
  if (url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length > 1) return;
  const state = url.searchParams.get("state") ?? "";
  if (!deliveryStatePattern.test(state)) return;
  const [expected, project] = pending?.split("/") ?? [];
  if (expected !== state || !project || (project !== "settings" && !projectPattern.test(project))) return;
  const code = url.searchParams.get("code") ?? "";
  return { project, command: !url.searchParams.has("error") && codePattern.test(code) ? { action: "finish", code, state } as const : undefined };
}
