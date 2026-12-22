import { errorMessage, text as msg } from "./messages.ts";
import { language } from "@lumio/platform";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ApiClientError, createClient } from "@lumio/api-client";
import { HandoffPlan, WorkCommandRequest, idOf, type WorkCommandResult, type WorkTask, type WorkTaskDetail } from "@lumio/schema";
import { hubCredentials } from "./config.ts";

import { COMMANDS, WORK_OPTIONS as options } from "./command-definitions.ts";

const usage = () => msg("work.usage_lumio_task_new_list_show_update_edit_status_assign_comment_con");

function workClient() {
  const fetchWithAdvisories = Object.assign(async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    const targets = response.headers.get("X-Lumio-Advisory-Targets");
    if (response.ok && targets) console.error(msg("targets.advisory", targets));
    return response;
  }, { preconnect: fetch.preconnect });
  return createClient({ ...hubCredentials(), language: language(), fetch: fetchWithAdvisories,
    onOfflineTargets: targets => console.error(msg("targets.offline", targets.join(", "))) });
}

export async function runWork(kind: "task" | "project", args: string[], log: (line: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options });
  const [verb, reference, ...rest] = positionals;
  const path = [kind, verb, ...(verb === "plan" ? [reference] : [])].join(" ");
  const command = COMMANDS.find(c => c.path === path || c.aliases?.includes(path));
  const action = command?.path.split(" ")[1] ?? verb;
  const defaultTarget = values["default-target"];
  const defaultPlan = values["default-plan"];
  if (defaultPlan !== undefined) {
    if (kind !== "project" || action !== "update" || values.patch !== undefined) throw new Error(msg("work.default_plan_usage"));
    if (defaultPlan !== "" && !idOf("wft").safeParse(defaultPlan).success) throw new Error(msg("work.default_plan_id"));
  }
  if (values.ready && values.blocked) throw new Error(msg("work.readiness_exclusive"));
  if (!action || !["new", "create", "list", "show", "update", "edit", "status", "assign", "comment", "continue", "hand", "finish", "cancel", "reopen", "ack", "plan", "checkpoint"].includes(action)) {
    throw new Error(usage());
  }
  if (kind === "task" && ["status", "assign", "ack"].includes(action)) throw new Error(msg("work.use_turn_commands"));
  if ((values.interactive !== undefined || values.connection !== undefined) && (kind !== "task" || action !== "continue" || (values.connection !== undefined && !values.interactive))) throw new Error(usage());
  if (command && Object.keys(values).some(key => key !== "json" && !command.options?.includes(key)))
    throw new Error(usage());
  const client = workClient();
  const emit = (value: unknown) => log(values.json ? JSON.stringify(value) : typeof value === "string" ? value : JSON.stringify(value, null, 2));
  const send = async (op: string, payload: Record<string, unknown>): Promise<WorkCommandResult> => client.workCommand(WorkCommandRequest.parse({
    request_id: values["request-id"] ?? randomUUID(), operation: { op, args: payload },
  }));
  if (kind === "task" && action === "plan") {
    const taskId = rest[0];
    if (!["set", "show"].includes(reference ?? "") || rest.length !== 1 || !taskId || (reference === "set" && !values.file)) throw new Error(msg("work.plan_usage"));
    if (reference === "show") emit((await client.workTask(taskId)).task.plan ?? null);
    else {
      const plan = await readPlan(values.file!, true);
      const task = (await client.workTask(taskId)).task;
      emit(await send("work.task.plan.set", { task: taskId, expected_revision: values.revision === undefined ? task.revision : Number(values.revision),
        plan, from: values.from }));
    }
    return 0;
  }
  if (kind === "task" && action === "checkpoint") {
    if (!reference || rest.length || !values.stage || !values.action || !["continue", "send-back", "finish", "hold"].includes(values.action)) throw new Error(msg("work.checkpoint_usage"));
    emit(await send("work.task.checkpoint", { task: reference, stage: values.stage, action: values.action.replace("-", "_"), back_to: values["back-to"], comment: values.comment }));
    return 0;
  }
  if (action === "list") {
    if (reference) throw new Error(usage());
    if (kind === "project") {
      const projects = await client.workProjects({ status: values.status });
      if (values.json) emit(projects); else for (const project of projects) log(`${project.id}  ${project.status}  ${project.title}`);
    } else {
      const tasks = await client.workTasks({ project: values.project, status: values.status, query: values.query,
        readiness: values.ready ? "ready" : values.blocked ? "blocked" : undefined, tag: values.tag, parent: values.parent });
      const groups = ["me", "agents", "external", "idle", "hold"] as const;
      if (values.turn && !groups.includes(values.turn as typeof groups[number])) throw new Error(msg("work.invalid_turn"));
      const group = (task: typeof tasks[number]) => task.turn.reason === "idle" ? "idle" : task.turn.holder === "human" ? "me" : task.turn.holder === "external" ? "external" : task.turn.holder === "nobody" ? "hold" : "agents";
      const filtered = tasks.filter(task => !values.turn || group(task) === values.turn);
      if (values.json) emit(filtered); else for (const key of groups) {
        const rows = filtered.filter(task => group(task) === key);
        if (!rows.length) continue;
        log(msg(`work.turn.${key}`));
        for (const task of rows) {
          const blocked = taskBlockedLabel(task);
          const facts = [blocked, nextTargetLabel(task)].filter(Boolean);
          log([`${task.id}  ${task.outcome}  ${task.turn.holder} (${task.turn.reason})  ${task.title}`, ...facts].join("  "));
        }
      }
    }
    return 0;
  }
  if (!reference) throw new Error(usage());
  const autoWorktree = values["auto-worktree"];
  if (autoWorktree !== undefined && autoWorktree !== "on" && autoWorktree !== "off") {
    throw new Error(msg("work.auto_worktree_flag"));
  }
  const projectExecution = {
    auto_worktree: autoWorktree === undefined ? undefined : autoWorktree === "on",
    worktree_base: values["worktree-base"],
    max_concurrent: values["max-concurrent"] === undefined ? undefined : Number(values["max-concurrent"]),
  };
  if (action === "new" || action === "create") {
    if (rest.length) throw new Error(msg("work.quote_titles_containing_spaces"));
    if (kind === "task" && (values.to || values.status)) throw new Error(msg("work.use_turn_commands"));
    const description = values.file ? await readFile(values.file, "utf8") : values.description;
    const fields = kind === "project" ? { ...projectExecution, goal: values.goal, repo: values.repo, deadline: values.deadline, workdir: values.workdir, default_target: defaultTarget || undefined }
      : { project: values.project, parent: values.parent,
        dependencies: values.depends?.split(",").filter(Boolean), due: values.due, workdir: values.workdir, model: values.model,
        timeout_minutes: values.timeout === undefined ? undefined : Number(values.timeout), gpus: values.gpus?.split(",").map(Number) };
    const result = await send(`work.${kind}.create`, { title: reference, description, ...fields });
    if (values.json) emit(result); else if (result.kind === "task") log(`${result.task.id}  ${result.task.title}`); else if (result.kind === "project") log(`${result.project.id}  ${result.project.title}`);
    return 0;
  }
  if (kind === "task" && !idOf("task").safeParse(reference).success && ["show", "continue"].includes(action)) throw new Error(usage());
  const taskDetail = kind === "task" ? await client.workTask(reference) : undefined;
  const current = taskDetail?.task ?? await client.workProject(reference);
  if (action === "show") {
    if (values.json) emit(taskDetail ?? current);
    else {
      const nextTarget = taskDetail ? nextTargetLabel(taskDetail.task) : "";
      const relations = taskDetail ? `\n\n${formatTaskRelations(taskDetail, await client.workTasks())}\n\n${JSON.stringify(taskDetail, null, 2)}` : "";
      log(`${current.id}  ${current.type === "task" ? `${current.outcome} / ${current.turn.holder} (${current.turn.reason})` : current.status}  ${current.title}${nextTarget ? `\n${nextTarget}` : ""}\n\n${current.description}${relations}`);
    }
    return 0;
  }
  if (action === "continue" && kind === "task") {
    const result = await send("work.task.dispatch", { task: reference, to: values.to, comment: values.comment, connection: values.connection, ...(values.interactive ? { interaction: "interactive" } : {}), expected_revision: values.revision === undefined ? current.revision : Number(values.revision) });
    if (values.json) emit(result.kind === "job" ? result.job : result);
    else if (result.kind === "job") {
      log(values.to === undefined && result.target
        ? msg("work.dispatched_to", result.job.spec.id, result.target)
        : msg("work.dispatched", result.job.spec.id));
    } else emit(result);
    return 0;
  }
  if (["hand", "finish", "cancel", "reopen"].includes(action) && kind === "task") {
    const payload = { task: reference, expected_revision: values.revision === undefined ? current.revision : Number(values.revision) };
    emit(await send(action === "hand" ? "work.task.hand" : action === "reopen" ? "work.task.reopen" : "work.task.finish",
      { ...payload, ...(action === "hand" ? { to: values.to, note: values.note } : action === "reopen" ? {} : { outcome: action === "finish" ? "done" : "cancelled" }) }));
    return 0;
  }
  if (action === "comment" && kind === "task") {
    const body = values.file ? await readFile(values.file, "utf8") : rest.join(" ");
    const result = await send("work.task.comment", { task: reference, body }); emit(result); return 0;
  }
  let patch: Record<string, unknown>;
  if (action === "edit") {
    if (values.file && values.revision === undefined) throw new Error(msg("work.submitting_existing_text_with_file_requires_revision_read_the_revisi"));
    let directory: string | undefined;
    const path = values.file ?? join(directory = await mkdtemp(join(tmpdir(), "lumio-edit-")), "description.md");
    if (!values.file) {
      await writeFile(path, current.description, { mode: 0o600 });
      const editor = process.env.VISUAL ?? process.env.EDITOR;
      if (!editor) throw new Error(msg("work.set_visual_editor_or_submit_text_with_file_edit_copy_saved_at", path));
      const argv = editor.trim().split(/\s+/);
      const child = Bun.spawn([...argv, path], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      if (await child.exited) throw new Error(msg("execution-routines.editor_failed_text_saved_at", path));
    }
    const description = await readFile(path, "utf8");
    try {
      const result = await send(`work.${kind}.update`, { [kind]: reference, expected_revision: values.revision === undefined ? current.revision : Number(values.revision), patch: { description } });
      emit(result); if (directory) await rm(directory, { recursive: true }); return 0;
    } catch (cause) {
      const message = cause instanceof ApiClientError ? errorMessage(cause) : msg("work.could_not_save_text");
      if (cause instanceof ApiClientError) throw new ApiClientError({ code: cause.code, message: msg("execution-routines.edited_text_saved_at", message, path),
        reason: cause.reason, operation: cause.operation, proposal: cause.proposal }, cause.status);
      throw new Error(msg("execution-routines.edited_text_saved_at", message, path));
    }
  } else if (values.patch) {
    try { patch = JSON.parse(values.patch); } catch { throw new Error(msg("execution-routines.patch_must_be_a_json_object")); }
  } else if (action === "update") {
    const fields = current.type === "project" ? { ...projectExecution, goal: values.goal, repo: values.repo, deadline: values.deadline, workdir: values.workdir, default_target: defaultTarget === "" ? null : defaultTarget, default_plan: defaultPlan === "" ? null : defaultPlan }
      : { project: values.project, parent: values.parent, dependencies: values.depends?.split(",").filter(Boolean), due: values.due, workdir: values.workdir, model: values.model,
        gpus: values.gpus?.split(",").map(Number), timeout_minutes: values.timeout === undefined ? undefined : Number(values.timeout) };
    patch = Object.fromEntries(Object.entries({ ...fields, description: values.file ? await readFile(values.file, "utf8") : values.description }).filter(([, value]) => value !== undefined));
  } else if (action === "status") patch = { status: values.status ?? rest[0] };
  else throw new Error(msg("work.use_patch_to_update_use_edit_for_text_status_for_status_and_assign_f"));
  const result = await send(`work.${kind}.update`, { [kind]: reference, expected_revision: values.revision === undefined ? current.revision : Number(values.revision), patch });
  emit(result); return 0;
}

async function readPlan(path: string, nullable = false): Promise<HandoffPlan | null> {
  const content = await readFile(path, "utf8");
  let value: unknown;
  try { value = JSON.parse(content); }
  catch { throw new Error(msg("work.invalid_plan_json")); }
  if (nullable && value === null) return null;
  const parsed = HandoffPlan.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues.map(issue => [issue.path.join("."), issue.message].filter(Boolean).join(": ")).join("\n");
    throw new Error(msg("work.invalid_plan_file", details));
  }
  return parsed.data;
}

export async function runPlanTemplates(args: string[], log: (line: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: {
    file: { type: "string" }, template: { type: "string" }, json: { type: "boolean" }, "request-id": { type: "string" },
  } });
  const [action, reference, ...rest] = positionals;
  if (rest.length || !["list", "save", "delete"].includes(action ?? "") || (action === "list" ? Boolean(reference) : !reference)
    || (action === "save" && !values.file)) throw new Error(msg("work.template_usage"));
  const client = workClient();
  const requestId = values["request-id"] ?? randomUUID();
  if (action === "list") {
    const templates = await client.workPlanTemplates();
    if (values.json) log(JSON.stringify(templates)); else for (const value of templates) log(`${value.id}  ${value.name}`);
  } else {
    const value = action === "save" ? await client.saveWorkPlanTemplate({ name: reference!, plan: (await readPlan(values.file!))!, template: values.template }, requestId)
      : await client.deleteWorkPlanTemplate(reference!, requestId);
    if (value.kind === "proposal" && !values.json) log(msg("work.template_proposed", value.proposal));
    else log(JSON.stringify(value, null, values.json ? undefined : 2));
  }
  return 0;
}

export async function runAttention(args: string[], log: (line: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" } } });
  if (positionals.length) throw new Error(msg("attention.usage"));
  const items = await createClient({ ...hubCredentials(), language: language() }).workAttention();
  if (values.json) log(JSON.stringify(items));
  else if (!items.length) log(msg("attention.empty"));
  else for (const item of items) log(`${item.task}  ${msg(`attention.${item.kind}`)}  ${item.title}\n${item.question ?? item.summary ?? ""}`);
  return 0;
}

/** Dependency facts are layered over the existing turn; piped output stays plain text. */
export function taskBlockedLabel(task: WorkTask, terminal = process.stdout.isTTY === true && process.env.TERM !== "dumb"): string {
  const count = task.outcome === "open" ? task.blocked_by?.length ?? 0 : 0;
  return count ? `${terminal ? "⛓ " : ""}${msg("work.waiting_for", count)}` : "";
}

function nextTargetLabel(task: WorkTask): string {
  const next = task.next_target;
  return next ? msg("work.next_target", next.target, msg(`work.target_source.${next.source}`)) : "";
}

export function formatTaskRelations(detail: WorkTaskDetail, visible: WorkTask[]): string {
  const tasks = new Map(visible.map(task => [task.id, task]));
  const section = (key: string, ids: string[]) => [msg(key), ...(ids.length ? ids.map(id => {
    const task = tasks.get(id);
    return task ? `  ${id}  ${task.title} (${msg(`work.outcome.${task.outcome}`)})` : `  ${id}  ${msg("work.deleted_task")}`;
  }) : [`  ${msg("tasks.none")}`])].join("\n");
  return [section("work.prerequisites", detail.task.dependencies), section("work.dependents", detail.dependents), section("work.children", detail.children)].join("\n\n");
}
