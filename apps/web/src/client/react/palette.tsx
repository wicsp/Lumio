import { useEffect, useRef, useState } from "react";
import type { Session } from "../api.ts";
import { t } from "../i18n.ts";
import { SECTIONS, type Navigate, type Section } from "../navigation.ts";
import { useResource } from "./resources.ts";
import { Button, Field, RouteLink } from "./ui.tsx";

export function Palette({ open, close, session, navigate }: { open: boolean; close(): void; session: Session; navigate: Navigate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const needle = query.trim();
  const search = useResource(open && needle ? needle : undefined, 0, () => Promise.allSettled([
    session.client.workTasks({ query: needle }), session.client.workProjects(), session.client.search(needle, { limit: 12 }),
  ]));
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open) { if (!element.open) element.showModal(); input.current?.focus(); }
    else {
      if (element.open) element.close();
      setQuery("");
    }
  }, [open]);

  const pick: Navigate = (section, id, intent) => { close(); navigate(section, id, intent); };
  const matches = (label: string) => !needle || t(label).toLocaleLowerCase().includes(needle.toLocaleLowerCase());
  const entries: { label: string; section: Section; id?: string; icon: string; key?: string }[] = [
    ...SECTIONS.map(item => ({ label: item.label, section: item.key, icon: item.icon })),
    { label: "Settings", section: "settings", icon: "settings" },
    { label: "New task", section: "work", id: "new-task", icon: "plus" },
    { label: "New project", section: "work", id: "new-project", icon: "plus" },
    { label: "New note", section: "knowledge", id: "new", icon: "plus" },
  ];
  const tasks = search.data?.[0].status === "fulfilled" ? search.data[0].value : [];
  const projects = search.data?.[1].status === "fulfilled" ? search.data[1].value : [];
  const notes = search.data?.[2].status === "fulfilled" ? search.data[2].value.hits : [];
  return <dialog className="rx-palette" ref={dialog} onCancel={event => { event.preventDefault(); close(); }} aria-label={t("Search or jump to")}>
    <div className="rx-palette-head">
      <Field label={t("Search or jump to")}><input type="search" ref={input} value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          dialog.current?.querySelector<HTMLAnchorElement>("a")?.focus();
        }} /></Field>
      <Button onClick={close}>{t("Close")}</Button>
    </div>
    <div className="rx-palette-list">
      {entries.filter(item => matches(item.label)).map(item =>
        <RouteLink key={item.label} section={item.section} id={item.id} icon={item.icon} navigate={pick}>{t(item.label)}</RouteLink>)}
      {tasks.slice(0, 10).map(task => <RouteLink key={task.id} section="work" id={task.id} icon="work" navigate={pick}>{task.title}</RouteLink>)}
      {projects.filter(project => matches(project.title)).slice(0, 10).map(project =>
        <RouteLink key={project.id} section="work" id={project.id} icon="work" navigate={pick}>{project.title}</RouteLink>)}
      {notes.map(({ note }) => <RouteLink key={note.path} section="knowledge" id={note.id ?? note.path} icon="knowledge" navigate={pick}>{note.title}</RouteLink>)}
      {search.loading && <p role="status">{t("Loading…")}</p>}
    </div>
  </dialog>;
}
