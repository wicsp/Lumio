import { useEffect, useRef, useState, type ReactNode } from "react";
import type { WorkTask } from "@lumio/schema";
import { errorText } from "../api.ts";
import { statusIcon } from "../dom.ts";
import { formatTime } from "../commands.ts";
import { ago, dueLabel } from "../format.ts";
import { t, locale } from "../i18n.ts";
import { JOB_LABELS } from "../labels.ts";
import { settled } from "../live-data.ts";
import { overviewTitle, pendingNotices, todayTaskGroups, visibleDecisions } from "../workbench-data.ts";
import { turnGroup } from "../turn.ts";
import { noticePreview, noticeTitle } from "../workbench-assist.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { decisionKey, TodayDecisionCard, ViewRun, type TodayDecision } from "./today-decisions.tsx";
import { Icon, useAction } from "./ui.tsx";

function TodaySection({ title, region, count, all, actions, children }: {
  title: string; region: string; count?: number; all?: () => void; actions?: ReactNode; children: ReactNode;
}) {
  return <section className="today-section" data-pad-region={region}>
    <header className="today-section-head">
      <h2>{title}</h2>
      {!!count && <span className={region === "needs" ? "count attention" : "count"}>{count}</span>}
      {all && <button type="button" className="today-section-link" onClick={all}>{t("All")}<Icon name="chevron" /></button>}
      {actions}
    </header>
    <div className="today-card">{children}</div>
  </section>;
}

function Status({ status }: { status: string }) {
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => { host.current?.replaceChildren(statusIcon(status)); }, [status]);
  return <span className="rx-today-status" aria-hidden="true" ref={host} />;
}

function TaskRows({ tasks, projects }: { tasks: WorkTask[]; projects: ReadonlyMap<string, string> }) {
  const { navigate } = useWorkspace();
  if (!tasks.length) return <p className="today-empty">{t("Your to-do list is clear.")}</p>;
  return <div className="today-rows">{tasks.map(task => {
    const due = dueLabel(task.due);
    const project = task.project && projects.get(task.project);
    return <button type="button" className="today-row" key={task.id} data-pad-row={task.id} onClick={() => navigate("work", task.id)}>
      <Status status="todo" />
      <span className="row-main"><span className="row-title">{task.title}</span>
        {project && <span className="row-sub"><span className="project-chip"><Icon name="folder" />{project}</span></span>}
      </span>
      {due && <span className={"due-tag" + (due.overdue ? " overdue" : due.soon ? " soon" : "")}>
        {due.overdue ? t("Overdue · {0}", due.text) : due.text}</span>}
    </button>;
  })}</div>;
}

export function Today() {
  const { snapshot, session, navigate, readNotices, refresh, active, revision, name } = useWorkspace();
  const [question, setQuestion] = useState("");
  const [handled, setHandled] = useState<Set<string>>(new Set());
  const expanded = useRef(new Set<string>());
  const reading = useAction();
  useDirty("today:question", !!question.trim());
  const projectRead = useResource("today-projects", revision, () => session.client.workProjects(), active);
  const projects = projectRead.data ?? [];
  const openProjects = projects.filter(project => project.status !== "done");
  const projectNames = new Map(projects.map(project => [project.id, project.title]));
  const runs = snapshot && settled(snapshot.execution);
  const tasks = snapshot && settled(snapshot.tasks) || [];
  const visible = snapshot && visibleDecisions(snapshot, tasks);
  const decisions = [
    ...(visible?.rounds ?? []).map(item => ({ type: "round", item }) satisfies TodayDecision),
    ...(visible?.approvals ?? []).map(item => ({ type: "proposal", item }) satisfies TodayDecision),
  ].filter(decision => !handled.has(decisionKey(decision)));
  const liveRequests = visible?.liveRequests ?? [];
  const standalone = runs?.standalone_attention;
  const decisionCount = decisions.length + liveRequests.length + (standalone?.total ?? 0);
  const notices = pendingNotices(snapshot && settled(snapshot.notices) || []);
  const now = new Date();
  const { focus, next } = todayTaskGroups(tasks.filter(task => turnGroup(task) === "todo"), now);
  const decisionError = snapshot && [snapshot.attention, snapshot.proposals, snapshot.jobAttention, snapshot.execution].find(result => result.status === "rejected");
  const currentDate = new Intl.DateTimeFormat(locale(), { month: "long", day: "numeric", weekday: "long" }).format(now);
  const showTasks = () => navigate("work", "tasks");

  function complete(id: string) {
    setHandled(previous => new Set(previous).add(id));
    refresh(["tasks", "attention", "execution", "proposals", "jobAttention", "notices"]);
  }

  return <div className="today rx-today">
    <div className="today-inner">
      <header className="today-head">
        <div className="today-head-text">
          <h1 className="today-title">{t("Today")}</h1>
          <time className="today-date" dateTime={new Intl.DateTimeFormat("sv-SE", { dateStyle: "short" }).format(now)}>{currentDate}</time>
        </div>
        <div className="today-actions">
          <button type="button" className="btn btn-small" aria-label={t("Save source")} onClick={() => navigate("inbox", undefined, "capture")}><Icon name="inbox" /><span>{t("Save source")}</span></button>
          <button type="button" className="btn btn-primary" aria-label={t("New task")} onClick={() => navigate("work", "new-task")}><Icon name="plus" /><span>{t("New task")}</span></button>
          <button type="button" className="avatar-btn mobile-flex" aria-label={t("Settings")} onClick={() => navigate("settings")}>{Array.from(name.trim())[0]?.toUpperCase()}</button>
        </div>
      </header>
      <div className="today-grid">
        <div className="today-col">
          {!snapshot && <p className="today-empty" role="status">{t("Gathering today's work…")}</p>}
          {(decisionCount > 0 || decisionError) && <TodaySection title={t("Needs you")} region="needs" count={decisionCount}>
            {decisionError?.status === "rejected" && <p role="alert" className="rx-error">{errorText(decisionError.reason)}</p>}
            <div className="needs">
              {liveRequests.map(item => <ViewRun key={item.job} job={item.job}
                title={tasks.find(task => task.id === item.task)?.title ?? t("Agent run")}
                kind={t(item.kind === "question" ? "Agent has a question" : "Waiting for your approval")} />)}
              {decisions.map(decision => <TodayDecisionCard key={decisionKey(decision)} decision={decision} onDone={complete} expanded={expanded.current} />)}
              {standalone?.items.map(item => <ViewRun key={item.id} job={item.id} title={overviewTitle(item, tasks)}
                kind={JOB_LABELS[item.status] ?? item.status} summary={item.preview} />)}
            </div>
          </TodaySection>}
          {(focus.length > 0 || snapshot?.tasks.status === "rejected") && <TodaySection title={t("Due or overdue")} region="due" count={focus.length} all={showTasks}>
            {snapshot?.tasks.status === "rejected" ? <p role="alert" className="rx-error">{errorText(snapshot.tasks.reason)}</p>
              : <TaskRows tasks={focus} projects={projectNames} />}
          </TodaySection>}
          {snapshot?.tasks.status === "fulfilled" && (next.length > 0 || !focus.length) && <TodaySection title={t("Ready to start")} region="todo" count={next.length} all={showTasks}>
            <TaskRows tasks={next.slice(0, 6)} projects={projectNames} />
          </TodaySection>}
          {!!notices.length && <TodaySection title={t("To look at")} region="pending" count={notices.length}
            actions={<button className="text-btn" type="button" disabled={reading.busy} onClick={() => void reading.run(async () => {
              while (!session.signal.aborted) {
                const { notices: unread } = await session.client.notices({ unread: true, limit: 100 });
                if (!unread.length || !(await readNotices(unread.map(notice => notice.id)))) break;
              }
            })}>{t("Mark all read")}</button>}>
            {reading.alert}
            <div className="today-rows">{notices.map(notice => <button key={notice.id} className="today-row" type="button" onClick={() => void reading.run(async () => {
              await readNotices([notice.id]);
              const subject = notice.subject;
              if (subject?.module === "work" || subject?.module === "knowledge" || subject?.module === "execution" || subject?.module === "assistant") {
                navigate(subject.module, subject.id);
              }
            })}>
              <Icon name="bell" />
              <span className="row-main"><span className="row-title">{noticeTitle(notice)}</span>
                {notice.summary && <span className="row-sub">{noticePreview(notice.summary)}</span>}
              </span><span className="row-time">{ago(notice.created)}</span>
            </button>)}</div>
          </TodaySection>}
        </div>
        <div className="today-col today-side">
          {snapshot && <TodaySection title={t("Agent activity")} region="runs" count={runs?.activity_live_count} all={() => navigate("execution")}>
            {snapshot.execution.status === "rejected" && <p role="alert" className="rx-error">{errorText(snapshot.execution.reason)}</p>}
            {runs && !runs.activity.length && <p className="today-empty">{t("No current agent activity.")}</p>}
            <div className="today-rows">{runs?.activity.map(item => <button type="button" className="today-row" key={item.id} data-pad-row={item.id}
              onClick={() => navigate("execution", item.id)}>
              <Status status={item.status} />
              <span className="row-main"><span className="row-title">{overviewTitle(item, tasks)}</span>
                <span className="row-sub">{item.engine ?? t("Command")} · {JOB_LABELS[item.status] ?? item.status}</span>
              </span>
              <span className="row-time" title={formatTime(item.created)}>{ago(item.created)}</span>
            </button>)}</div>
          </TodaySection>}
          <form className="today-ask" onSubmit={event => {
            event.preventDefault();
            if (!question.trim()) return;
            navigate("assistant", undefined, "ask:" + question.trim());
            setQuestion("");
          }}>
            <Icon name="assistant" />
            <input value={question} aria-label={t("Ask the assistant")} placeholder={t("Ask the assistant")} onChange={event => setQuestion(event.target.value)} />
            <button type="submit" className="icon-btn" aria-label={t("Ask")} disabled={!question.trim()}><Icon name="send" /></button>
          </form>
          {(projectRead.data !== undefined || projectRead.error !== undefined) && <TodaySection title={t("Projects")} region="projects" count={openProjects.length} all={() => navigate("work", "projects")}>
            {projectRead.error !== undefined && <p role="alert" className="rx-error">{errorText(projectRead.error)}</p>}
            {!openProjects.length && <p className="today-empty">{t("No active projects.")}</p>}
            <div className="today-rows">{openProjects.slice(0, 6).map(project => {
              const related = tasks.filter(task => task.project === project.id && task.outcome !== "cancelled");
              const done = related.filter(task => task.outcome === "done").length;
              return <button type="button" className="today-row project-row" key={project.id} data-pad-row={project.id} onClick={() => navigate("work", project.id)}>
                <span className="row-main"><span className="row-title">{project.title}</span>
                  <span className="project-progress">
                    {related.length > 0 && <progress className="rx-project-progress" aria-label={project.title} value={done} max={related.length} />}
                    <span className="ratio">{related.length ? `${done}/${related.length}` : t("No tasks")}</span>
                  </span>
                </span>
              </button>;
            })}</div>
          </TodaySection>}
        </div>
      </div>
    </div>
  </div>;
}
