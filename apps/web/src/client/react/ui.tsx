import { createElement, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { errorText } from "../api.ts";
import { t } from "../i18n.ts";
import type { Navigate, Section } from "../navigation.ts";
import { icons } from "../reicon.ts";
import { renderMarkdown } from "../utils/markdown.ts";
import { routeHref } from "./route.ts";
import type { Resource } from "./resources.ts";

export function Icon({ name }: { name: string }) {
  return <svg className="icon rx-icon" viewBox="-2 -2 28 28" aria-hidden="true" fill="none">
    {(icons[name] ?? []).map(([tag, attrs], index) => createElement(tag, {
      ...Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()), value])),
      key: index,
    }))}
  </svg>;
}

export function Button({ children, primary, className, ...props }: ComponentProps<"button"> & { primary?: boolean }) {
  return <button type="button" {...props} className={["btn rx-button", primary && "btn-primary", className].filter(Boolean).join(" ")}>{children}</button>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="rx-field"><span>{label}</span>{children}</label>;
}

export function Page({ title, subtitle, className, tabs, actions, back, children }: {
  title: string; subtitle?: string; className?: string; tabs?: ReactNode; actions?: ReactNode; back?: () => void; children: ReactNode;
}) {
  return <article className={className ? "rx-page " + className : "rx-page"}>
    <header className="bar rx-page-head">
      {back && <button className="icon-btn mobile-only" type="button" aria-label={t("Back")} onClick={back}><Icon name="back" /></button>}
      <div>{subtitle && <p className="rx-page-subtitle">{subtitle}</p>}<h1>{title}</h1></div>
      {tabs}
      <span className="bar-spacer" />
      {actions && <div className="rx-actions">{actions}</div>}
    </header>
    <div className="rx-page-body">{children}</div>
  </article>;
}

export function Collection({ tools, list, detail, icon }: {
  tools: ReactNode; list: ReactNode; detail?: ReactNode; icon: string;
}) {
  return <div className={detail ? "split has-detail" : "split"}>
    <div className="list-pane">
      <div className="list-tools">{tools}</div>
      <div className="list-scroll">{list}</div>
    </div>
    <div className="detail-pane">
      {detail ? <div className="rx-collection-detail">{detail}</div> : <div className="placeholder"><Icon name={icon} /></div>}
    </div>
  </div>;
}

export function Group({ title, icon, tone, count, actions, children }: {
  title: string; icon?: string; tone?: "warm" | "green"; count?: number; actions?: ReactNode; children: ReactNode;
}) {
  return <section className="rx-group">
    <header>
      <h2>{icon && <span className="rx-tile-icon" data-tone={tone}><Icon name={icon} /></span>}{title}
        {count !== undefined && <span className="rx-group-count">{count}</span>}
      </h2>
      {actions}
    </header>
    {children}
  </section>;
}

export function Item({ children, secondary, badge, icon, ...props }: ComponentProps<"a"> & {
  children: ReactNode; secondary?: ReactNode; badge?: ReactNode; icon?: string;
}) {
  return <a {...props} className="rx-item">
    {icon && <span className="rx-item-icon"><Icon name={icon} /></span>}
    <span className="rx-item-body"><strong>{children}</strong>{secondary && <small>{secondary}</small>}</span>
    {badge && <span className="rx-badge">{badge}</span>}
    <Icon name="chevron" />
  </a>;
}

export function RouteLink({ section, id, navigate, children, ...props }: Omit<ComponentProps<typeof Item>, "href"> &
  { section: Section; id?: string; navigate: Navigate }) {
  return <Item {...props} href={routeHref(section, id)} onClick={event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    navigate(section, id);
  }}>{children}</Item>;
}

export function Read<T>({ resource, children }: { resource: Resource<T>; children: (data: T) => ReactNode }) {
  return <>
    {resource.loading && <p role="status" className="rx-note">{t("Loading…")}</p>}
    {resource.error !== undefined && <p role="alert" className="rx-error">{errorText(resource.error)}</p>}
    {resource.data !== undefined && children(resource.data)}
  </>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rx-note">{children}</p>;
}

export function Markdown({ text, openNote }: { text: string; openNote?: (reference: string) => void }) {
  return <div className="markdown rx-markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} onClick={event => {
    const note = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
    if (!note || !openNote) return;
    event.preventDefault();
    openNote(note);
  }} />;
}

export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run<T>(operation: () => Promise<T>, complete?: (value: T) => void): Promise<void> {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try { complete?.(await operation()); }
    catch (cause) { setError(errorText(cause)); }
    finally { running.current = false; setBusy(false); }
  }
  return { busy, error, run, alert: error && <p role="alert" className="rx-error">{error}</p> };
}
