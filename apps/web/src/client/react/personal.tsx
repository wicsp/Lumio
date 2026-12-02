import { useState } from "react";
import { type PersonalJournalEntry, type PersonalProposal, type PersonalTodo, PersonalView } from "@lumio/schema";
import { newRequestId } from "../commands.ts";
import { ago } from "../format.ts";
import { t } from "../i18n.ts";
import { personalSchedule } from "../personal-format.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, Markdown, Page, Read, RouteLink, useAction } from "./ui.tsx";

export function Personal() {
  const { revision, active, session } = useWorkspace();
  const view = useResource("personal", revision, () => session.hub.personalView?.() ?? Promise.resolve(undefined), active);
  return <Page title={t("Personal")}>
    <Read resource={view}>{value => value && <PersonalContent view={value} replace={view.replace} />}</Read>
    {!view.loading && !view.error && !view.data && <Empty>{t("Personal tools are unavailable on this Hub.")}</Empty>}
  </Page>;
}

type View = ReturnType<typeof PersonalView.parse>;

function PersonalContent({ view, replace }: { view: View; replace(value: View): void }) {
  const { session, refresh, navigate } = useWorkspace();
  const todoAction = useAction();
  const approvalAction = useAction();
  const [content, setContent] = useState("");
  const [promote, setPromote] = useState<PersonalTodo>();
  const journalAction = useAction();
  const [correcting, setCorrecting] = useState<PersonalJournalEntry>();
  useDirty("personal:journal", !!content.trim() || journalAction.busy || todoAction.busy || approvalAction.busy);

  function toggle(todo: PersonalTodo) {
    if (!session.hub.personalTodoStatus) return;
    void todoAction.run(() => session.hub.personalTodoStatus!({
      request_id: newRequestId("personal"),
      operation: { op: todo.status === "open" ? "personal.todo.complete" : "personal.todo.reopen",
        args: { todo: todo.id, expected_revision: todo.revision } },
    }), () => refresh([]));
  }

  function decide(proposal: PersonalProposal, decision: "approve" | "reject") {
    if (!session.hub.personalDecide || !window.confirm(t(decision === "approve" ? "Accept" : "Reject"))) return;
    void approvalAction.run(() => session.hub.personalDecide!({ proposal: proposal.id, decision }), updated => {
      replace({ ...view, proposals: view.proposals.map(item => item.id === updated.id ? updated : item) });
      refresh([]);
    });
  }

  return <div className="rx-columns" data-private-personal="true">
    <div className="rx-stack">
      <Group title={t("Calendar")} icon="calendar">
        {!view.sync_ok && <Empty>{t("Calendar sync is pending or unavailable.")}</Empty>}
        {view.events.map(item => <div key={item.id} className="rx-entry"><strong>{item.title}</strong><p>{personalSchedule(item.schedule)}</p></div>)}
        {view.sync_ok && !view.events.length && <Empty>{t("No calendar events.")}</Empty>}
      </Group>
      <Group title={t("To-dos")} icon="work">
        {view.todos.map(item => <div key={item.id} className="rx-entry">
          <div className="rx-actions"><strong>{item.title}</strong><Button disabled={item.read_only || todoAction.busy} onClick={() => toggle(item)}>{t(item.status === "open" ? "Complete" : "Reopen")}</Button></div>
          {view.work_links && (view.work_links.find(link => link.todo === item.id)
            ? <RouteLink section="work" id={view.work_links.find(link => link.todo === item.id)?.task} navigate={navigate}>{t("Open project task")}</RouteLink>
            : <Button onClick={() => setPromote(item)}>{t("Create project task")}</Button>)}
        </div>)}
        {promote && <Promote key={promote.id} todo={promote} close={() => setPromote(undefined)} />}
        {!view.todos.length && <Empty>{t("No to-dos.")}</Empty>}
        {todoAction.alert}
      </Group>
      {!!view.proposals.length && <Group title={t("Approvals")} icon="approvals" tone="warm">
        {view.proposals.map(proposal => <div className="rx-entry" key={proposal.id}>
          <strong>{t("Personal approval")}</strong>
          <pre>{JSON.stringify(proposal.operation.args.operation, null, 2)}</pre>
          <div className="rx-actions">
            <Button disabled={approvalAction.busy} onClick={() => decide(proposal, "approve")}>{t("Accept")}</Button>
            <Button disabled={approvalAction.busy} onClick={() => decide(proposal, "reject")}>{t("Reject")}</Button>
          </div>
        </div>)}
        {approvalAction.alert}
      </Group>}
    </div>
    <Group title={t("Journal")} icon="knowledge">
      <form className="rx-form" onSubmit={event => {
        event.preventDefault();
        if (!content.trim() || !session.hub.personalJournal) return;
        const occurred = { kind: "datetime" as const, at: new Date().toISOString(), timezone: view.timezone };
        const operation = correcting ? { kind: "correction" as const, corrects: correcting.id, occurred, content } : { kind: "entry" as const, occurred, content };
        void journalAction.run(() => session.hub.personalJournal!({ request_id: newRequestId("journal"), operation }),
          () => { setContent(""); setCorrecting(undefined); refresh([]); });
      }}>
        <Field label={t(correcting ? "Correction" : "New journal entry")}><textarea rows={4} value={content} onChange={event => setContent(event.target.value)} /></Field>
        <div className="rx-actions">
          <Button primary type="submit" disabled={journalAction.busy || !content.trim()}>{t("Save")}</Button>
          {correcting && <Button disabled={journalAction.busy} onClick={() => setCorrecting(undefined)}>{t("Cancel")}</Button>}
        </div>
        {journalAction.alert}
      </form>
      {view.journal.map(entry => <div className="rx-entry" key={entry.id}>
        <small>{ago(entry.recorded_at)}</small>
        <Markdown text={entry.content} />
        {entry.kind === "entry" && <Button disabled={!!content.trim() || journalAction.busy} onClick={() => setCorrecting(entry)}>{t("Correct")}</Button>}
      </div>)}
    </Group>
  </div>;
}


function Promote({ todo, close }: { todo: PersonalTodo; close(): void }) {
  const { session, active, revision, refresh, navigate } = useWorkspace();
  const [project, setProject] = useState("");
  const [summary, setSummary] = useState("");
  const action = useAction();
  const choices = useResource("promotion-projects", revision, () => session.client.workProjects(), active);
  useDirty("personal:promotion", !!summary.trim() || action.busy);
  return <Group title={t("Create project task")}>
    <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      const promote = session.hub.personalPromote;
      if (!promote || !project || !summary.trim()) return;
      void action.run(() => promote({ request_id: newRequestId("personal-work"), todo: todo.id, expected_revision: todo.revision,
        project, summary: summary.trim() }), result => { refresh(["tasks"]); close(); navigate("work", result.task); });
    }}>
      <Field label={t("Project")}><select value={project} onChange={event => setProject(event.target.value)} required>
        <option value="">{t("Choose a project")}</option>
        {choices.data?.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></Field>
      <Field label={t("Summary shared with the project")}><input value={summary} onChange={event => setSummary(event.target.value)} maxLength={500} required /></Field>
      <div className="rx-actions">
        <Button primary type="submit" disabled={action.busy || !project || !summary.trim()}>{t("Create project task")}</Button>
        <Button onClick={close} disabled={action.busy}>{t("Cancel")}</Button>
      </div>
      {action.alert}
    </form>
  </Group>;
}
