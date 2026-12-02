import { useEffect, useState, useSyncExternalStore, type ComponentType } from "react";
import { BUTTONS, DEFAULT_BINDINGS, PAD_COMMANDS, remap, type PadStatus } from "../gamepad-input.ts";
import type { TrashKind } from "@lumio/schema";
import { errorText } from "../api.ts";
import { sidebarUsageStyle } from "../browser-preferences.ts";
import { formatTime, newRequestId } from "../commands.ts";
import { lang, onLang, setLang, t } from "../i18n.ts";
import { DEFAULT_SETTINGS_SECTION, settingsNavGroups, settingsSection, type SettingsSection } from "../settings-sections.ts";
import { LANGS, THEMES } from "../settings.ts";
import { onTheme, setTheme, themeChoice, type ThemeChoice } from "../theme.ts";
import { useWorkspace } from "./context.ts";
import { CaptureSettings, ExecutionSettings } from "./settings-extra.tsx";
import { GitHub, HostingSettings, Models, Notifications } from "./shared-settings.tsx";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, Icon, Page, Read, RouteLink, useAction } from "./ui.tsx";

const CATEGORIES: Record<SettingsSection, ComponentType> = {
  general: General, controls: Controls, notifications: Notifications, ai: Models, execution: ExecutionSettings, github: GitHub,
  devices: Devices, agents: Agents, capture: CaptureSettings, data: DataSettings, about: About,
};

export function Settings() {
  const { route, name, signOut, navigate } = useWorkspace();
  const category = settingsSection(route.id);
  const Panel = CATEGORIES[category ?? DEFAULT_SETTINGS_SECTION];
  const selected = category ?? DEFAULT_SETTINGS_SECTION;
  const groups = settingsNavGroups();
  const label = groups.flatMap(group => group.sections).find(item => item.key === selected)?.label;
  return <Page title={t("Settings")} className="rx-settings-page" actions={<Button onClick={signOut}><Icon name="logout" />{t("Sign out")}</Button>}>
    <div className={"rx-settings" + (category ? " rx-settings-selected" : "")}>
      <div className="rx-settings-index">
        <div className="rx-settings-user"><span className="rx-avatar" aria-hidden="true">{Array.from(name.trim())[0]?.toUpperCase()}</span><strong>{name}</strong></div>
        {groups.map(group => <nav key={group.title} aria-label={group.title ? t(group.title) : t("About")}>
          {group.title && <small>{t(group.title)}</small>}
          {group.sections.map(item => <RouteLink key={item.key} section="settings" id={item.key} navigate={navigate}
            aria-current={item.key === selected ? "page" : undefined} icon={item.icon}>{t(item.label)}</RouteLink>)}
        </nav>)}
      </div>
      <div className="rx-settings-panel">
        <header className="rx-settings-heading">
          {category && <Button className="rx-settings-back" onClick={() => navigate("settings")} aria-label={t("Back")}><Icon name="back" /></Button>}
          {label && <h2>{t(label)}</h2>}
        </header>
        <Panel />
      </div>
    </div>
  </Page>;
}

function General() {
  const theme = useSyncExternalStore(onTheme, themeChoice);
  const language = useSyncExternalStore(onLang, lang);
  const sidebar = useSyncExternalStore(sidebarUsageStyle.subscribe, () => sidebarUsageStyle.value);
  const { setInterface } = useWorkspace();
  const [switchError, setSwitchError] = useState("");
  return <Group title={t("Appearance")}>
    <div className="rx-form">
      <Field label={t("Theme")}><select value={theme} onChange={event => setTheme(event.target.value as ThemeChoice)}>
        {THEMES.map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
      </select></Field>
      <Field label={t("Language")}><select value={language} onChange={event => setLang(event.target.value === "zh" ? "zh" : "en")}>
        {LANGS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></Field>
      <Field label={t(sidebarUsageStyle.label)}><select value={sidebar} onChange={event => sidebarUsageStyle.choose(event.target.value)}>
        {sidebarUsageStyle.options.map(option => <option key={option.value} value={option.value}>{t(option.label)}</option>)}
      </select></Field>
      <div className="rx-preference"><span>{t("Web interface")} <small>{t("React interface")}</small></span><Button onClick={() => void setInterface("classic")
        .catch(cause => setSwitchError(cause instanceof Error ? cause.message : errorText(cause)))}>{t("Classic interface")}</Button></div>
      {switchError && <p className="rx-error" role="alert">{switchError}</p>}
    </div>
  </Group>;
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
