import { useState } from "react";
import { errorText } from "../api.ts";
import { ago, dueLabel } from "../format.ts";
import { t, locale } from "../i18n.ts";
import { JOB_LABELS } from "../labels.ts";
import { settled } from "../live-data.ts";
import { needsYouCount, pendingNotices, visibleDecisions } from "../workbench-data.ts";
import { turnGroup } from "../turn.ts";
import { noticePreview, noticeTitle } from "../workbench-assist.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { Button, Empty, Group, Icon, Page, RouteLink, useAction } from "./ui.tsx";

export function Today() {
  const { snapshot, session, navigate, readNotices } = useWorkspace();
  const [question, setQuestion] = useState("");
  const reading = useAction();
  useDirty("today:question", !!question.trim());
  const runs = snapshot && settled(snapshot.execution);
  const { rounds: decisions, approvals, liveRequests } = snapshot
    ? visibleDecisions(snapshot, settled(snapshot.tasks))
    : { rounds: [], approvals: [], liveRequests: [] };
  const notices = pendingNotices(snapshot && settled(snapshot.notices) || []);
  const tasks = (snapshot && settled(snapshot.tasks) || []).filter(task => turnGroup(task) === "todo")
    .sort((first, second) => (first.due ?? "Z").localeCompare(second.due ?? "Z"));
  const decisionError = snapshot && [snapshot.attention, snapshot.proposals, snapshot.execution].find(result => result.status === "rejected");
  const currentDate = new Intl.DateTimeFormat(locale(), { month: "long", day: "numeric", weekday: "long" }).format(new Date());

  return <Page title={t("Today")} subtitle={currentDate} className="rx-today" actions={<>
    <Button onClick={() => navigate("inbox", undefined, "capture")}><Icon name="inbox" />{t("Save source")}</Button>
    <Button primary onClick={() => navigate("work", "new-task")}><Icon name="plus" />{t("New task")}</Button>
  </>}>
    <section className="rx-assistant-banner">
      <div className="rx-banner-art" aria-hidden="true" />
      <div className="rx-banner-title"><span className="rx-tile-icon"><Icon name="assistant" /></span><h2>{t("Ask the assistant")}</h2></div>
      <form className="rx-compose" onSubmit={event => {
        event.preventDefault();
        if (!question.trim()) return;
        navigate("assistant", undefined, "ask:" + question.trim());
        setQuestion("");
      }}>
        <input value={question} aria-label={t("Message")} placeholder={t("Message")} onChange={event => setQuestion(event.target.value)} />
        <Button primary type="submit" disabled={!question.trim()}><Icon name="send" />{t("Ask")}</Button>
      </form>
    </section>
    {!snapshot && <Empty>{t("Gathering today's work…")}</Empty>}
    <div className="rx-columns">
      <div className="rx-stack">
        <Group title={t("Needs you")} icon="alert" tone="warm" count={snapshot && !decisionError ? needsYouCount(snapshot) : undefined}>
          {decisionError?.status === "rejected" && <p role="alert" className="rx-error">{errorText(decisionError.reason)}</p>}
          {liveRequests.map(item => <RouteLink key={item.job} section="execution" id={item.job} navigate={navigate} icon="execution">
            {t(item.kind === "question" ? "Agent has a question" : "Waiting for your approval")}
          </RouteLink>)}
          {decisions.map(item => <RouteLink key={item.job + ":" + item.kind} section="work" id={item.task}
            navigate={navigate} icon="work">{item.title}</RouteLink>)}
          {approvals.map(item => <RouteLink key={item.id} section="approvals" id={item.id} navigate={navigate} icon="approvals"
            secondary={item.reason}>{t("Approval")}</RouteLink>)}
          {runs?.standalone_attention.items.map(item => <RouteLink key={item.id} section="execution" id={item.id} navigate={navigate}
            icon="execution" secondary={item.preview}>{item.label || JOB_LABELS[item.status]}</RouteLink>)}
          {snapshot && !decisions.length && !liveRequests.length && !approvals.length && !runs?.standalone_attention.total && !decisionError && <Empty>{t("Nothing needs your attention.")}</Empty>}
        </Group>
        <Group title={t("Ready to start")} icon="work" count={snapshot?.tasks.status === "fulfilled" ? tasks.length : undefined}>
          {tasks.slice(0, 8).map(task => <RouteLink key={task.id} section="work" id={task.id} navigate={navigate}
            badge={dueLabel(task.due)?.text} icon="work">{task.title}</RouteLink>)}
          {snapshot?.tasks.status === "rejected" && <p role="alert" className="rx-error">{errorText(snapshot.tasks.reason)}</p>}
          {snapshot?.tasks.status === "fulfilled" && !tasks.length && <Empty>{t("Your to-do list is clear.")}</Empty>}
        </Group>
      </div>
      <div className="rx-stack">
        <Group title={t("Agent activity")} icon="execution" tone="green" count={runs?.execution_count}>
          {runs?.activity.map(item => <RouteLink key={item.id} section="execution" id={item.id} navigate={navigate}
            icon="execution" secondary={JOB_LABELS[item.status]}>{item.label || t("Agent run")}</RouteLink>)}
          {runs && !runs.activity.length && <Empty>{t("No current agent activity.")}</Empty>}
        </Group>
        <Group title={t("To look at")} icon="bell" count={snapshot?.notices.status === "fulfilled" ? notices.length : undefined} actions={!!notices.length && <Button disabled={reading.busy} onClick={() => void reading.run(async () => {
          while (!session.signal.aborted) {
            const { notices: unread } = await session.client.notices({ unread: true, limit: 100 });
            if (!unread.length) break;
            if (!(await readNotices(unread.map(notice => notice.id)))) break;
          }
        })}>{t("Mark all read")}</Button>}>
          {reading.alert}
          {notices.map(notice => <button key={notice.id} className="rx-notice" type="button" onClick={() => void reading.run(async () => {
            await readNotices([notice.id]);
            const subject = notice.subject;
            if (subject?.module === "work") navigate("work", subject.id);
            else if (subject?.module === "knowledge") navigate("knowledge", subject.id);
            else if (subject?.module === "execution") navigate("execution", subject.id);
            else if (subject?.module === "assistant") navigate("assistant", subject.id);
          })}>
            <strong>{noticeTitle(notice)}</strong>{notice.summary && <span>{noticePreview(notice.summary)}</span>}
            <small>{ago(notice.created)}</small>
          </button>)}
          {snapshot && !notices.length && <Empty>{t("No unread notifications.")}</Empty>}
        </Group>
      </div>
    </div>
  </Page>;
}
