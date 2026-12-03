import { useEffect, useMemo, useRef, useState } from "react";
import { NOTE_TYPES, KnowledgeCreateRequest, type KnowledgeDocument, type KnowledgeNoteKind, type NoteDetail } from "@lumio/schema";
import { errorText, isConflict } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { drafts } from "../drafts.ts";
import { lang, t } from "../i18n.ts";
import { NotesGraph } from "./graphs.tsx";
import { NoteBody } from "./note-body.tsx";
import { safeExternalUrl } from "../utils/markdown.ts";
import { useDirty, useFocus, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Collection, Empty, Field, Group, Icon, Markdown, Page, Read, RouteLink, useAction } from "./ui.tsx";

export function Knowledge() {
  const { route, revision, active, session, navigate } = useWorkspace();
  const [query, setQuery] = useState("");
  const [type, setType] = useState<(typeof NOTE_TYPES)[number] | "">("");
  const [includePrivate, setIncludePrivate] = useState(false);
  const [showGraph, setShowGraph] = useState(false);
  const scope = JSON.stringify([query, type, includePrivate]);
  const list = useResource(scope, revision, () => session.client.search(query.trim(), { type: type || undefined, includePrivate, limit: 100 }), active && !showGraph);
  const reference = route.id && route.id !== "new" ? route.id : undefined;
  const noteKey = reference && JSON.stringify([reference, includePrivate]);
  const note = useResource(noteKey, revision, () => session.client.show(reference!, { includePrivate }), active);
  const links = useResource(noteKey, revision, () => session.client.links(reference!, { includePrivate }), active);

  const editingNew = route.id === "new";
  const detail = editingNew ? <CreateNote /> : reference ? <>
    <Read resource={note}>{value => <Note key={value.note.id ?? value.note.path} value={value} />}</Read>
    <Read resource={links}>{value => <>
      {!!value.incoming.length && <Group title={t("Backlinks")}>{value.incoming.map((link, index) =>
        <RouteLink key={link.note.path + index} section="knowledge" id={link.note.id ?? link.note.path} navigate={navigate}>{link.note.title}</RouteLink>)}</Group>}
      {!!value.work_incoming?.length && <Group title={t("Tasks")}>{value.work_incoming.map(link =>
        <RouteLink key={link.task.id} section="work" id={link.task.id} navigate={navigate}>{link.task.title}</RouteLink>)}</Group>}
    </>}</Read>
  </> : undefined;
  const filters = <>
    {!showGraph && <div className="search-box"><Icon name="search" /><input aria-label={t("Search notes")} placeholder={t("Search notes")}
      value={query} type="search" onChange={event => setQuery(event.target.value)} /></div>}
    <select className="rx-note-filter" aria-label={t("Filter by type")} value={type} onChange={event => setType(event.target.value as typeof type)}>
      <option value="">{t("All types")}</option>{NOTE_TYPES.map(kind => <option key={kind} value={kind}>{kind}</option>)}
    </select>
    <label className="rx-check"><input type="checkbox" checked={includePrivate} onChange={event => setIncludePrivate(event.target.checked)} />{t("Show private notes")}</label>
  </>;
  function view(graph: boolean) {
    setShowGraph(graph);
    navigate("knowledge");
  }

  return <Page title={t("Knowledge")} className={showGraph && !detail ? undefined : "rx-collection"}
    back={detail ? () => navigate("knowledge") : undefined} tabs={
      <div className="segmented rx-tabs" role="group" aria-label={t("Knowledge")}>
        <button type="button" aria-pressed={!showGraph} onClick={() => view(false)}>{t("List")}</button>
        <button type="button" aria-pressed={showGraph} onClick={() => view(true)}>{t("Graph")}</button>
        <button type="button" onClick={() => navigate("inbox")}>{t("Saved sources")}</button>
      </div>
    } actions={<Button className="rx-create" aria-label={t("New note")} primary onClick={() => navigate("knowledge", "new")}><Icon name="plus" /><span>{t("New note")}</span></Button>}>
    {showGraph && !detail ? <><div className="rx-actions">{filters}</div><NotesGraph filter={{ include_private: includePrivate, type: type || undefined }} /></> :
      <Collection icon="knowledge" tools={filters} detail={detail} list={
        <Read resource={list}>{value => value.hits.length ? value.hits.map(hit => {
          const id = hit.note.id ?? hit.note.path;
          return <RouteLink key={id} section="knowledge" id={id} navigate={navigate} aria-current={reference === id ? "page" : undefined}
            secondary={hit.snippet} badge={hit.note.type} icon="knowledge">{hit.note.title}</RouteLink>;
        }) : <Empty>{t("No matching notes.")}</Empty>}</Read>
      } />}
  </Page>;
}

function Note({ value }: { value: NoteDetail }) {
  const { revision, active, session, navigate, refresh, readNotices, snapshot } = useWorkspace();
  const { client } = session;
  const id = value.note.id;
  const editable = id && value.frontmatter.private !== true && !value.note.path.startsWith("life/")
    && ["paper", "source", "idea", "experiment", "post", "ai-note"].includes(value.note.type);
  const document = useResource(editable ? id : undefined, revision, () => client.knowledgeDocument(id!), active);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(!!editable);
  const [history, setHistory] = useState(false);
  const [original, setOriginal] = useState(false);
  const [graph, setGraph] = useState(false);
  const historyData = useResource(history && editable ? id : undefined, revision, () => client.knowledgeEditHistory(id!), active);
  const archive = useResource(original ? value.note.path : undefined, revision, () => client.showOriginal(id ?? value.note.path), active);
  const unread = snapshot?.notices.status === "fulfilled" ? snapshot.notices.value.filter(item => id && item.subject?.id === id).map(item => item.id) : [];
  useEffect(() => { if (active && unread.length) void readNotices(unread).catch(() => {}); }, [active, unread.join(), readNotices]);

  const text = document.data?.document ?? value;
  useFocus(id && text.frontmatter.private !== true ? { module: "knowledge", id, label: text.note.title, revision: document.data?.revision } : undefined);
  const source = typeof text.frontmatter.url === "string" ? safeExternalUrl(text.frontmatter.url) : undefined;
  return <Group title={text.note.title} actions={editable && <Button onClick={() => setEditing(current => !current)}>{t(editing ? "Preview" : "Edit")}</Button>}>
    <div className="rx-entry">
      {source && <a href={source} rel="noopener noreferrer" target="_blank">{t("Open original link")}</a>}
      {editing && editable ? <Read resource={document}>{data => <EditNote id={id} document={data} saved={document.replace} />}</Read>
        : <Markdown text={text.body} openNote={ref => navigate("knowledge", ref)} />}
      <div className="rx-actions">
        <Button onClick={() => setGraph(value => !value)} aria-expanded={graph}>{t("Graph")}</Button>
        {editable && <Button onClick={() => setHistory(value => !value)}>{t("My saved edits")}</Button>}
        {(value.note.type === "paper" || value.note.type === "source") && <Button onClick={() => setOriginal(value => !value)}>{t("View archived text")}</Button>}
        {editable && !editing && <Button onClick={() => {
          if (!document.data || !window.confirm(t("Delete this note?") + "\n" + value.note.title)) return;
          void client.deleteNote(id, { request_id: newRequestId(), expected_revision: document.data.revision }).then(() => {
            refresh(["notices"]); navigate("trash");
          }, cause => setError(errorText(cause)));
        }}>{t("Delete")}</Button>}
      </div>
      {error && <p role="alert" className="rx-error">{error}</p>}
      {history && <Read resource={historyData}>{data => data.change ? <details><summary>{t("My saved edits")}</summary>
        <Markdown text={data.change.before.body} openNote={ref => navigate("knowledge", ref)} /></details> : <Empty>{t("No saved edits.")}</Empty>}</Read>}
      {graph && <NotesGraph reference={id ?? value.note.path} filter={{ include_private: value.frontmatter.private === true }} />}
      {original && <Read resource={archive}>{data => <Markdown text={data.body} />}</Read>}
    </div>
  </Group>;
}

function EditNote({ id, document, saved }: { id: string; document: KnowledgeDocument; saved(value: KnowledgeDocument): void }) {
  const { session, navigate } = useWorkspace();
  const key = `react-note:${id}`;
  const [draft, setDraft] = useState(() => drafts().read<{ title: string; body: string; expected: string }>(key));
  const action = useAction();
  const [conflict, setConflict] = useState<KnowledgeDocument>();
  const [imagePending, setImagePending] = useState(false);
  const [paused, setPaused] = useState(false);
  const input = draft ?? { title: document.document.note.title, body: document.document.body, expected: document.revision };
  const request = useRef<{ value: string; id: string } | undefined>(undefined);
  const composing = useRef(false);
  const imageOrigins = useMemo(() => new Set(globalThis.document.querySelector<HTMLMetaElement>('meta[name="lumio-image-origins"]')?.content.split(" ").filter(Boolean)), []);
  useDirty(key, !!draft || action.busy || imagePending);
  useEffect(() => { if (draft) drafts().write(key, draft); else drafts().remove(key); }, [draft, key]);

  function submit() {
    if (!draft || !draft.title.trim() || action.busy) return;
    const value = JSON.stringify(draft);
    if (!request.current || request.current.value !== value) request.current = { value, id: newRequestId("note") };
    const request_id = request.current.id;
    void action.run(async () => {
      try {
        return await session.client.updateNote(id, {
          request_id, title: draft.title, body: draft.body, expected_revision: draft.expected,
        });
      } catch (cause) {
        setPaused(true);
        if (isConflict(cause)) setConflict(await session.client.knowledgeDocument(id).catch(() => undefined));
        throw cause;
      }
    }, result => {
      saved(result);
      request.current = undefined;
      setConflict(undefined);
      setPaused(false);
      setDraft(current => {
        if (!current) return current;
        if (JSON.stringify(current) === value) return undefined;
        return { ...current, expected: result.revision };
      });
    });
  }

  useEffect(() => {
    if (!draft || paused || action.busy || composing.current) return;
    const timer = window.setTimeout(submit, 800);
    return () => window.clearTimeout(timer);
  }, [draft, paused, action.busy]);

  return <form className="rx-form" onSubmit={event => { event.preventDefault(); submit(); }}>
    <Field label={t("Title")}><input value={input.title} maxLength={500} required
      onChange={event => setDraft({ ...input, title: event.target.value })} /></Field>
    <NoteBody client={session.client} id={id} title={input.title} value={input.body} imageOrigins={imageOrigins}
      onChange={(body, activeComposition) => { composing.current = activeComposition; setDraft({ ...input, body }); }}
      open={ref => navigate("knowledge", ref)} save={submit} imagePending={setImagePending} />
    <div className="rx-actions">
      <Button primary type="submit" disabled={action.busy || !draft}>{t("Save")}</Button>
      {draft && <Button disabled={action.busy} onClick={() => {
        if (conflict) saved(conflict);
        setConflict(undefined); setPaused(false); setDraft(undefined);
      }}>{t("Discard edits")}</Button>}
      {action.busy && <span role="status">{t("Saving…")}</span>}
    </div>
    {action.alert}
    {conflict && <details><summary>{t("Compare with saved version")}</summary>
      <Markdown text={conflict.document.body} openNote={ref => navigate("knowledge", ref)} />
      <Button onClick={() => {
        if (!window.confirm(t("Use latest version as base?"))) return;
        setDraft({ ...input, expected: conflict.revision }); setConflict(undefined); setPaused(false);
      }}>{t("Keep my edits")}</Button>
    </details>}
  </form>;
}

function CreateNote() {
  const { session, navigate } = useWorkspace();
  const [kind, setKind] = useState<KnowledgeNoteKind>("idea");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [url, setUrl] = useState("");
  const [authors, setAuthors] = useState("");
  const [year, setYear] = useState("");
  const action = useAction();
  useDirty("new-note", !!(title || body || url || authors || year) || action.busy);

  return <Group title={t("New note")}>
    <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      const note = kind === "paper" ? { kind, title, authors: authors.split(";").map(value => value.trim()).filter(Boolean), year: Number(year), url: url || undefined, tags: [] }
        : kind === "idea" ? { kind, title: title.trim() || undefined, tags: [] } : { kind, title, url: url || undefined, tags: [] };
      void action.run(() => session.client.createNote(KnowledgeCreateRequest.parse({ request_id: newRequestId(), note, body })),
        value => navigate("knowledge", value.id));
    }}>
      <div className="rx-fields">
        <Field label={t("Type")}><select value={kind} onChange={event => setKind(event.target.value as KnowledgeNoteKind)}>
          {(["idea", "paper", "web", "video"] as const).map(value => <option value={value} key={value}>{t(value === "web" ? "Web page" : value === "video" ? "Video" : value === "paper" ? "Paper" : "Idea")}</option>)}
        </select></Field>
        <Field label={t("Title")}><input value={title} maxLength={500} onChange={event => setTitle(event.target.value)} required={kind !== "idea"} /></Field>
      </div>
      {kind !== "idea" && <Field label={t("URL")}><input type="url" value={url} onChange={event => setUrl(event.target.value)} /></Field>}
      {kind === "paper" && <div className="rx-fields">
        <Field label={t("Authors")}><input value={authors} onChange={event => setAuthors(event.target.value)} required /></Field>
        <Field label={t("Year")}><input type="number" min="1000" max="9999" value={year} onChange={event => setYear(event.target.value)} required /></Field>
      </div>}
      <Field label={t("Body")}><textarea rows={12} value={body} maxLength={500000} onChange={event => setBody(event.target.value)} /></Field>
      <div className="rx-actions">
        <Button primary type="submit" disabled={action.busy}>{t("Save")}</Button>
        {!body && <Button disabled={action.busy} onClick={() => void action.run(() => session.client.knowledgeTemplate({ kind, locale: lang() }), result => setBody(result.body))}>{t("Insert template")}</Button>}
      </div>
      {action.alert}
    </form>
  </Group>;
}
