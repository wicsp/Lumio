import { useEffect, useState, useSyncExternalStore, type ComponentType } from "react";
import { BUTTONS, DEFAULT_BINDINGS, PAD_COMMANDS, remap, type PadStatus } from "../gamepad-input.ts";
import type { TrashKind } from "@lumio/schema";
import { errorText } from "../api.ts";
import { sidebarUsageStyle } from "../browser-preferences.ts";
import { formatTime, newRequestId } from "../commands.ts";
import { lang, onLang, setLang, t } from "../i18n.ts";
import { DEFAULT_SETTINGS_SECTION, settingsNavGroups, settingsSection, type SettingsSection } from "../settings-sections.ts";
import { LANGS, THEMES } from "../settings.ts";
import { onTheme, setTheme, themeChoice } from "../theme.ts";
import { useWorkspace } from "./context.ts";
import { CaptureSettings, ExecutionSettings } from "./settings-extra.tsx";
import { GitHub, HostingSettings, Models, Notifications } from "./shared-settings.tsx";
import { useResource } from "./resources.ts";
import { routeHref } from "./route.ts";
import { Button, Empty, Field, Group, Icon, Page, Read, RouteLink, useAction } from "./ui.tsx";

const CATEGORIES: Record<SettingsSection, ComponentType> = {
  general: General, controls: Controls, notifications: Notifications, ai: Models, execution: ExecutionSettings, github: GitHub,
  devices: Devices, agents: Agents, capture: CaptureSettings, data: DataSettings, about: About,
};

export function Settings() {
  const { route, name, signOut, navigate } = useWorkspace();
  const category = settingsSection(route.id);
  const selected = category ?? DEFAULT_SETTINGS_SECTION;
  const Panel = CATEGORIES[selected];
  const groups = settingsNavGroups();
  const label = groups.flatMap(group => group.sections).find(item => item.key === selected)?.label;
  return <article className="rx-settings-page">
    <header className="bar set-bar rx-page-head">
      <button type="button" className="icon-btn mobile-only" aria-label={t("Back")} onClick={() => category ? navigate("settings") : navigate("overview")}><Icon name="back" /></button>
      <h1 className="bar-title"><span className="set-desktop-title">{t("Settings")}</span>
        <span className="set-mobile-title">{t(label && category ? label : "Settings")}</span></h1>
    </header>
    <div className={category ? "set-shell" : "set-shell at-index"}>
      <div className="set-nav">
        <div className="rx-settings-user"><span className="who-avatar" aria-hidden="true">{Array.from(name.trim())[0]?.toUpperCase()}</span><strong>{name}</strong></div>
        {groups.map(group => <nav className="set-nav-group" key={group.title} aria-label={group.title ? t(group.title) : t("About")}>
          {group.title && <small className="set-nav-heading">{t(group.title)}</small>}
          <div className="set-nav-list">{group.sections.map(item => <a key={item.key} className="set-nav-item"
            href={routeHref("settings", item.key)} aria-current={item.key === selected ? "page" : undefined} onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
              event.preventDefault();
              navigate("settings", item.key);
            }}>
            <span className="set-nav-icon"><Icon name={item.icon} /></span><span className="set-nav-label">{t(item.label)}</span>
            <span className="set-nav-chevron" aria-hidden="true"><Icon name="chevron" /></span>
          </a>)}</div>
        </nav>)}
        <button type="button" className="set-nav-item set-nav-signout" onClick={signOut}><span className="set-nav-icon"><Icon name="logout" /></span>{t("Sign out")}</button>
      </div>
      <div className="set-content">
        <div className="set-page">
          {label && <h2 className="set-title">{t(label)}</h2>}
          <Panel />
        </div>
      </div>
    </div>
  </article>;
}

function General() {
  const theme = useSyncExternalStore(onTheme, themeChoice);
  const language = useSyncExternalStore(onLang, lang);
  const sidebar = useSyncExternalStore(sidebarUsageStyle.subscribe, () => sidebarUsageStyle.value);
  const { setInterface } = useWorkspace();
  const [switchError, setSwitchError] = useState("");
  return <>
    <Group title={t("Appearance")}>
      <div className="theme-tiles" role="group" aria-label={t("Theme")}>
        {THEMES.map(([key, label, glyph]) => <button key={key} type="button" className={`theme-tile theme-tile-${key}`}
          aria-pressed={theme === key} onClick={() => setTheme(key)}>
          <span className="theme-preview" aria-hidden="true"><span className="tp-side" />
            <span className="tp-main"><span className="tp-line" /><span className="tp-line short" /><span className="tp-dot" /></span>
          </span>
          <span className="theme-name"><Icon name={glyph} />{t(label)}</span>
        </button>)}
      </div>
      <label className="set-row">
        <span className="set-label">{t(sidebarUsageStyle.label)}</span>
        <select className="set-choice" value={sidebar} onChange={event => sidebarUsageStyle.choose(event.target.value)}>
          {sidebarUsageStyle.options.map(option => <option key={option.value} value={option.value}>{t(option.label)}</option>)}
        </select>
      </label>
      <div className="set-row">
        <span className="set-label">{t("Web interface")}</span>
        <div className="rx-actions">
          <Button onClick={() => void setInterface("classic")
            .catch(cause => setSwitchError(cause instanceof Error ? cause.message : errorText(cause)))}>{t("Classic interface")}</Button>
          <Button primary onClick={() => void setInterface("desk")
            .catch(cause => setSwitchError(cause instanceof Error ? cause.message : errorText(cause)))}>{t("Paper desk")}</Button>
        </div>
      </div>
      {switchError && <p className="rx-error" role="alert">{switchError}</p>}
    </Group>
    <Group title={t("Language")}>
      <div className="set-rows" role="group" aria-label={t("Language")}>
        {LANGS.map(([key, label]) => <button key={key} className="set-row" type="button" aria-pressed={language === key}
          onClick={() => setLang(key)}><span className="set-label">{label}</span>{language === key && <Icon name="check" />}</button>)}
      </div>
    </Group>
  </>;
}

function Controls() {
  const { gamepad } = useWorkspace();
  const [status, setStatus] = useState<PadStatus>();
  const [bindings, setBindings] = useState(DEFAULT_BINDINGS);
  useEffect(() => {
    if (!gamepad) return;
    setBindings(gamepad.mapping);
    return gamepad.subscribe(setStatus);
  }, [gamepad]);
  return <div className="rx-stack">
    <Group title={t("Keyboard shortcuts")}>
      <dl className="rx-meta"><dt>{t("Switch sections")}</dt><dd><kbd>1</kbd>–<kbd>8</kbd></dd>
        <dt>{t("Command menu")}</dt><dd><kbd>⌘</kbd>/<kbd>Ctrl</kbd> <kbd>K</kbd></dd></dl>
    </Group>
    <Group title={t("Gamepad")}>
      <p className="rx-note">{status?.pad?.id ?? t(status?.state === "unavailable" ? "Unavailable" : "Waiting for a controller")}</p>
      <div className="rx-fields">{PAD_COMMANDS.map(command => <Field key={command} label={t(command)}>
        <select value={bindings[command]} onChange={event => {
          const next = remap(bindings, command, Number(event.target.value));
          gamepad?.configure(next); setBindings(next);
        }}>{Array.from({ length: Math.max(BUTTONS.length, status?.pad?.buttons.length ?? 0, bindings[command] + 1) }, (_, index) =>
          <option key={index} value={index}>{BUTTONS[index] ?? String(index)}</option>)}</select>
      </Field>)}</div>
      <Button onClick={() => { gamepad?.configure(DEFAULT_BINDINGS); setBindings(DEFAULT_BINDINGS); }}>{t("Restore defaults")}</Button>
    </Group>
  </div>;
}

function Devices() {
  const { session, active, revision, navigate } = useWorkspace();
  const health = useResource("health", revision, () => session.health(), active);
  return <Group title={t("Hub & runtimes")}>
    <Read resource={health}>{value => <dl className="rx-meta">
      <dt>{t("Address")}</dt><dd>{location.host}</dd><dt>{t("Status")}</dt><dd>{t(value.ok ? "Online" : "Offline")}</dd>
      <dt>{t("Hub version")}</dt><dd>{value.version ?? "—"}</dd>
    </dl>}</Read>
    <RouteLink section="execution" id="devices" navigate={navigate}>{t("Devices")}</RouteLink>
  </Group>;
}

function Agents() {
  const { session, active, revision } = useWorkspace();
  const agents = useResource("agents", revision, () => session.client.agents(), active);
  return <Group title={t("Connected agents")}><Read resource={agents}>{value => value.map(item => <div key={item.actor.id} className="rx-entry"><strong>{item.actor.name}</strong></div>)}</Read></Group>;
}

function DataSettings() {
  const { navigate } = useWorkspace();
  return <div className="rx-stack"><HostingSettings /><Group title={t("Data")}><RouteLink section="trash" navigate={navigate} icon="trash">{t("Recently deleted")}</RouteLink></Group></div>;
}

function About() {
  return <Group title={t("About")}><a href="https://github.com/wicsp/Lumio" rel="noopener noreferrer" target="_blank">{t("Source code")}</a></Group>;
}

export function Trash() {
  const { session, active, revision, refresh, navigate } = useWorkspace();
  const [kind, setKind] = useState<TrashKind | "">("");
  const trash = useResource(kind, revision, () => session.client.trash(kind ? { kind } : {}), active);
  const action = useAction();
  return <Page title={t("Recently deleted")} actions={<Button onClick={() => navigate("settings", "data")}>{t("Back")}</Button>}>
    <Field label={t("Filter by type")}><select value={kind} onChange={event => setKind(event.target.value as TrashKind | "")}>
      <option value="">{t("All")}</option>
      {(["task", "project", "note", "conversation"] as const).map(value => <option key={value} value={value}>{t(value[0]!.toUpperCase() + value.slice(1))}</option>)}
    </select></Field>
    <Group title={t("Recently deleted")}>
      <Read resource={trash}>{value => value.items.length ? value.items.map(item => <div key={item.id} className="rx-entry">
        <strong>{item.title}</strong>
        <p className="rx-note">{formatTime(item.deleted_at)}</p>
        <div className="rx-actions">
          <Button disabled={action.busy} onClick={() => void action.run(() => session.client.restoreTrash(item.id, { request_id: newRequestId("restore") }),
            () => { trash.replace({ items: value.items.filter(row => row.id !== item.id) }); refresh(["tasks", "notices"]); })}>{t("Restore")}</Button>
          <Button data-pad-hold="true" disabled={action.busy} onClick={() => {
            if (window.confirm(t("Delete permanently?") + "\n" + item.title + "\n" + t("This can't be undone."))) {
              void action.run(() => session.client.purgeTrash(item.id, { request_id: newRequestId("purge") }),
                () => { trash.replace({ items: value.items.filter(row => row.id !== item.id) }); refresh([]); });
            }
          }}><Icon name="trash" />{t("Delete permanently")}</Button>
        </div>
      </div>) : <Empty>{t("Nothing deleted in the last 30 days.")}</Empty>}</Read>
      {action.alert}
    </Group>
  </Page>;
}
