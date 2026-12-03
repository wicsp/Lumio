import { useEffect, useRef, useState, type FormEvent } from "react";
import { PROJECT_STATUSES, type WorkCommandRequest, type WorkProject, type WorkTask, type WorkTaskDetail } from "@lumio/schema";
import { answerCommand, commentCommand, dispatchCommand, engineTargets, projectCreateCommand, taskCreateCommand, workPatchCommand } from "../commands.ts";
import { drafts } from "../drafts.ts";
import { ago, dateInputValue, dueLabel, isoFromDateInput } from "../format.ts";
import { t } from "../i18n.ts";
import { confirmDelete, prepareWorkDelete } from "../trash-actions.ts";
import { groupTasksByTurn, isBlocked, turnActionCommand, turnActions, TURN_ACTION_LABELS, TURN_GROUP_LABELS, turnGroup, turnText } from "../turn.ts";
import { useDirty, useFocus, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { ProjectGraph } from "./graphs.tsx";
import { Voice } from "./voice.tsx";
import { ReviewRound } from "./review.tsx";
import { ProjectControls } from "./project.tsx";
import { Plan } from "./plan.tsx";
import { Button, Collection, Empty, Field, Group, Icon, Markdown, Page, Read, RouteLink, useAction } from "./ui.tsx";

const WORK = ["tasks", "attention", "execution", "proposals", "jobAttention", "notices"] as const;

export function Work() {
  const { active, session, route, revision, navigate } = useWorkspace();
  const [query, setQuery] = useState("");
  const { client } = session;
  const projectId = route.id?.startsWith("prj_") ? route.id : undefined;
  const taskId = route.id?.startsWith("task_") ? route.id : undefined;
  const showProjects = !!projectId || route.id === "projects" || route.id === "new-project";
  const projects = useResource("projects", revision, () => client.workProjects(), active);
  const tasks = useResource("tasks", revision, () => client.workTasks(), active && !showProjects);
  const projectTasks = useResource(projectId, revision, () => client.workTasks({ project: projectId! }), active);
  const task = useResource(taskId, revision, () => client.workTask(taskId!), active);
  const project = useResource(projectId, revision, () => client.workProject(projectId!), active);
  const creating = route.id === "new-task" || route.id === "new-project";
  const detail = creating ? <CreateWork key={route.id} project={route.id === "new-project"} projects={projects.data ?? []} />
    : taskId ? <Read resource={task}>{value => <TaskView key={value.task.id} detail={value} saved={task.replace} projects={projects.data ?? []} />}</Read>
    : projectId ? <Read resource={project}>{value => <>
      <Group title={value.title}><WorkFields key={value.id} record={value} saved={project.replace} projects={projects.data ?? []} /></Group>
      <ProjectControls key={value.id + ":project"} record={value} saved={project.replace} />
      <Read resource={projectTasks}>{list => <ProjectTasks tasks={list} />}</Read>
    </>}</Read> : undefined;
  const back = () => navigate("work", showProjects ? "projects" : "tasks");

  return <Page title={t("Work")} className="rx-collection" back={detail ? back : undefined} tabs={
    <div className="segmented rx-tabs" role="group" aria-label={t("Work")}>
      <button type="button" aria-pressed={!showProjects} onClick={() => navigate("work", "tasks")}>{t("Tasks")}</button>
      <button type="button" aria-pressed={showProjects} onClick={() => navigate("work", "projects")}>{t("Projects")}</button>
    </div>
  } actions={<Button className="rx-create" aria-label={t(showProjects ? "New project" : "New task")} primary
    onClick={() => navigate("work", showProjects ? "new-project" : "new-task")}><Icon name="plus" /><span>{t("New")}</span></Button>}>
    <Collection icon="work" detail={detail} tools={
      <div className="search-box"><Icon name="search" /><input type="search" aria-label={t("Search")} placeholder={t(showProjects ? "Search projects" : "Search tasks")}
        value={query} onChange={event => setQuery(event.target.value)} /></div>
    } list={showProjects ? <Read resource={projects}>{list => list.filter(item => matches(item.title, query)).map(item =>
      <RouteLink key={item.id} section="work" id={item.id} navigate={navigate} icon="folder"
        aria-current={item.id === projectId ? "page" : undefined} secondary={item.goal}>{item.title}</RouteLink>)}</Read>
      : <Read resource={tasks}>{list => <TaskList tasks={list.filter(item => matches(item.title, query))} />}</Read>} />
  </Page>;
}

function ProjectTasks({ tasks }: { tasks: WorkTask[] }) {
  const [graph, setGraph] = useState(false);
  return <Group title={t("Tasks")} actions={<Button aria-pressed={graph} onClick={() => setGraph(value => !value)}>{t(graph ? "List" : "Dependency graph")}</Button>}>
    {graph ? <ProjectGraph tasks={tasks} /> : <TaskList tasks={tasks} />}
  </Group>;
}

function matches(text: string, query: string): boolean { return text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()); }

function TaskList({ tasks }: { tasks: WorkTask[] }) {
  const { navigate, snapshot, route } = useWorkspace();
  const unread = new Set(snapshot?.notices.status === "fulfilled" ? snapshot.notices.value.map(notice => notice.subject?.id) : []);
  return tasks.length ? groupTasksByTurn(tasks).map(([group, grouped]) => <Group key={group} title={TURN_GROUP_LABELS[group]} count={grouped.length}>{grouped.map(task =>
    <RouteLink key={task.id} section="work" id={task.id} navigate={navigate} icon="work" aria-current={route.id === task.id ? "page" : undefined}
      badge={unread.has(task.id) ? t("Unread") : dueLabel(task.due)?.text} secondary={turnText(task)}>
      {task.title}
    </RouteLink>)}</Group>) : <Empty>{t("No tasks")}</Empty>;
}

function CreateWork({ project, projects }: { project: boolean; projects: WorkProject[] }) {
  const { session, navigate, refresh } = useWorkspace();
  const [draft, setDraft] = useState({ title: "", description: "", project: "", goal: "" });
  const action = useAction();
  useDirty("work:create", action.busy || !!(draft.title || draft.description || draft.goal));
  const edit = (field: keyof typeof draft, value: string) => setDraft(previous => ({ ...previous, [field]: value }));
  return <Group title={t(project ? "New project" : "New task")}>
    <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      void action.run(() => session.client.workCommand(project ? projectCreateCommand(draft) : taskCreateCommand(draft)), result => {
        refresh(WORK);
        if (result.kind === "project") navigate("work", result.project.id);
        if (result.kind === "task") navigate("work", result.task.id);
      });
    }}>
      <Field label={t("Title")}><input required value={draft.title} onChange={event => edit("title", event.target.value)} /></Field>
      {project ? <Field label={t("Goal")}><input value={draft.goal} onChange={event => edit("goal", event.target.value)} /></Field>
        : <Field label={t("Project")}><select value={draft.project} onChange={event => edit("project", event.target.value)}>
          <option value="">{t("No project")}</option>{projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></Field>}
      <Field label={t("Description")}><textarea rows={6} value={draft.description} onChange={event => edit("description", event.target.value)} /></Field>
      {action.alert}
      <Button primary type="submit" disabled={action.busy}>{t("Save")}</Button>
    </form>
  </Group>;
}

function TaskView({ detail, saved, projects }: { detail: WorkTaskDetail; saved(value: WorkTaskDetail): void; projects: WorkProject[] }) {
  const { session, active, revision, navigate, refresh, snapshot, readNotices, speech } = useWorkspace();
  const { task } = detail;
  const targetChoices = useResource(task.outcome === "open" ? "targets" : undefined, revision, () => session.client.runtimes(), active);
  const [target, setTarget] = useState("");
  const [discussion, setDiscussion] = useState(() => drafts().read<string>(`comment:${task.id}`) ?? "");
  const discussionRef = useRef<HTMLTextAreaElement>(null);
  const action = useAction();
  const unread = snapshot?.notices.status === "fulfilled" ? snapshot.notices.value.filter(notice => notice.subject?.id === task.id).map(notice => notice.id) : [];
  useDirty(task.id + ":discussion", !!discussion.trim() || action.busy);
  useEffect(() => { if (discussion) drafts().write(`comment:${task.id}`, discussion); else drafts().remove(`comment:${task.id}`); }, [task.id, discussion]);
  useEffect(() => { if (active && unread.length) void readNotices(unread).catch(() => {}); }, [active, unread.join(), readNotices]);

  const run = (request: WorkCommandRequest, clearText = false) => void action.run(() => session.client.workCommand(request), result => {
    if (result.kind === "task") saved({ ...detail, task: result.task });
    if (clearText) setDiscussion("");
    refresh(WORK);
  });

  const reviewJob = turnGroup(task) === "needs" && task.turn.job;
  return <div className="rx-stack">
    {reviewJob && <ReviewRound task={task} job={reviewJob} text={discussion} setText={setDiscussion} busy={action.busy} submit={run} />}
    <Group title={task.title}>
      <p className="rx-note">{turnText(task)}</p>
      <WorkFields record={task} saved={value => saved({ ...detail, task: value })} projects={projects} />
      <div className="rx-actions">
        {turnActions(task).map(actionName => <Button key={actionName} disabled={action.busy} onClick={() => {
          const label = TURN_ACTION_LABELS[actionName];
          if (actionName === "external") {
            const note = window.prompt(label)?.trim();
            if (note) run(turnActionCommand(task, actionName, note));
          } else if (window.confirm(label + "\n" + task.title)) run(turnActionCommand(task, actionName));
        }}>{TURN_ACTION_LABELS[actionName]}</Button>)}
      </div>
    </Group>
    {task.references.length > 0 && <Group title={t("References")}>{task.references.map(ref =>
      <RouteLink key={ref.id} section={ref.module} id={ref.id} navigate={navigate}>{ref.label ?? ref.id}</RouteLink>)}</Group>}
    {!!(detail.children.length || detail.dependents.length || task.dependencies.length || task.parent) && <Group title={t("Related tasks")}>
      {[...new Set([...(task.parent ? [task.parent] : []), ...detail.children, ...detail.dependents, ...task.dependencies])].map(id =>
        <RouteLink key={id} section="work" id={id} navigate={navigate}>{id}</RouteLink>)}
    </Group>}
    <Group title={t("Runs")}>
      {detail.executions.map(entry => <RouteLink key={entry.job} section="execution" id={entry.job} navigate={navigate}
        secondary={ago(entry.created)}>{t("Round {0}", entry.round)}</RouteLink>)}
      {!detail.executions.length && <Empty>{t("No runs yet.")}</Empty>}
    </Group>
    <Plan task={task} saved={value => saved({ ...detail, task: value })} />
    <Group title={t("Discussion")}>
      {detail.comments.map(comment => <div className="rx-entry" key={comment.id}><small>{ago(comment.created)}</small><Markdown text={comment.body} /></div>)}
      <form className="rx-form" onSubmit={event => {
        event.preventDefault();
        if (discussion.trim()) run(commentCommand(task.id, discussion.trim()), true);
      }}>
        <Field label={t("Discussion")}><textarea ref={discussionRef} rows={3} value={discussion} onChange={event => setDiscussion(event.target.value)} /></Field>
        <div className="rx-actions">
          <Voice field={discussionRef} service={speech} change={setDiscussion} />
          <Button type="submit" disabled={!discussion.trim() || action.busy}>{t("Post")}</Button>
          {turnGroup(task) === "needs" && <Button disabled={!discussion.trim() || action.busy || isBlocked(task)}
            onClick={() => run(answerCommand(task, undefined, discussion), true)}>{t("Answer and continue")}</Button>}
        </div>
      </form>
    </Group>
    {task.outcome === "open" && <Group title={t("Delegate")}>
      <Field label={t("Execution target")}><select value={target} onChange={event => setTarget(event.target.value)}>
        <option value="">{t("Select a target")}</option>
        {engineTargets(targetChoices.data ?? []).map(item => <option key={item.target} value={item.target} disabled={!item.online}>{item.label}</option>)}
      </select></Field>
      <Button data-pad-action="delegate" disabled={!target || isBlocked(task) || action.busy} onClick={() => {
        if (window.confirm(t("Delegate to {0}?", target))) run(dispatchCommand(task, target));
      }}>{t("Delegate")}</Button>
    </Group>}
    {action.alert}
  </div>;
}

function WorkFields<T extends WorkTask | WorkProject>({ record, saved, projects }: {
  record: T; saved(value: T): void; projects: WorkProject[];
}) {
  const { session, navigate, refresh } = useWorkspace();
  useFocus({ module: "work", id: record.id, label: record.title });
  const [title, setTitle] = useState<{ text: string; revision: number }>();
  const [description, setDescription] = useState(() => drafts().read<{ text: string; revision: number }>(`react-work:${record.id}`));
  const action = useAction();
  const dirty = title !== undefined || description !== undefined;
  useDirty(record.id + ":fields", dirty || action.busy);
  useEffect(() => {
    if (description === undefined) drafts().remove(`react-work:${record.id}`);
    else drafts().write(`react-work:${record.id}`, description);
  }, [record.id, description]);

  function patch(value: Record<string, unknown>, onSave?: () => void, expected = record) {
    const request = workPatchCommand(expected, value);
    if (!request) { onSave?.(); return; }
    void action.run(() => session.client.workCommand(request), result => {
      const updated = result.kind === "task" ? result.task : result.kind === "project" ? result.project : undefined;
      if (updated?.type === record.type) saved(updated as T);
      onSave?.();
      refresh(WORK);
    });
  }

  function submitDescription(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (description !== undefined) {
      patch({ description: description.text }, () => setDescription(undefined), { ...record, revision: description.revision });
    }
  }

  function remove() {
    const route = location.hash;
    const current = () => !session.signal.aborted && location.hash === route;
    void action.run(() => prepareWorkDelete(session.client, record), target => {
      if (!current() || document.querySelector("dialog[open]")) return;
      confirmDelete(session.client, {
        ...target,
        deleted: () => { refresh(WORK); if (current()) navigate("trash"); },
        restored: () => refresh(WORK),
      });
    });
  }

  return <div className="rx-form">
    <form className="rx-actions" onSubmit={event => { event.preventDefault(); if (title?.text.trim()) patch({ title: title.text.trim() }, () => setTitle(undefined), { ...record, revision: title.revision }); }}>
      <Field label={t("Title")}><input required value={title?.text ?? record.title} disabled={action.busy} onChange={event => setTitle({ text: event.target.value, revision: title?.revision ?? record.revision })} /></Field>
      <Button type="submit" disabled={title === undefined || action.busy}>{t("Save")}</Button>
    </form>
    {record.type === "task" && <div className="rx-fields">
      <Field label={t("Project")}><select value={record.project ?? ""} disabled={dirty || action.busy} onChange={event => patch({ project: event.target.value || null })}>
        <option value="">{t("No project")}</option>{projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></Field>
      <Field label={t("Due date")}><input type="date" value={dateInputValue(record.due)} disabled={dirty || action.busy}
        onChange={event => patch({ due: isoFromDateInput(event.target.value) })} /></Field>
    </div>}
    {record.type === "project" && <div className="rx-fields">
      <Field label={t("Status")}><select value={record.status} disabled={dirty || action.busy} onChange={event => patch({ status: event.target.value })}>
        {PROJECT_STATUSES.map(status => <option key={status} value={status}>{t(status)}</option>)}
      </select></Field>
      <Field label={t("Deadline")}><input type="date" value={dateInputValue(record.deadline)} disabled={dirty || action.busy}
        onChange={event => patch({ deadline: isoFromDateInput(event.target.value) })} /></Field>
    </div>}
    <form className="rx-form" onSubmit={submitDescription}>
      <Field label={t("Description")}><textarea rows={8} value={description?.text ?? record.description} disabled={action.busy}
        onChange={event => setDescription({ text: event.target.value, revision: description?.revision ?? record.revision })} /></Field>
      <div className="rx-actions">
        <Button type="submit" disabled={description === undefined || action.busy}>{t("Save description")}</Button>
        {description !== undefined && <Button disabled={action.busy} onClick={() => setDescription(undefined)}>{t("Discard edits")}</Button>}
      </div>
    </form>
    {record.description && <Markdown text={record.description} openNote={ref => navigate("knowledge", ref)} />}
    <Button disabled={dirty || action.busy} onClick={remove}>{t("Delete")}</Button>
    {action.alert}
  </div>;
}
