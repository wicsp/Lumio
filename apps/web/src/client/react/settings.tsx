import { useEffect, useState, useSyncExternalStore, type ComponentType } from "react";
import { BUTTONS, DEFAULT_BINDINGS, PAD_COMMANDS, remap, type PadStatus } from "../gamepad-input.ts";
import { SpeechSettings } from "./voice.tsx";
import { NOTIFICATION_KINDS, type AIConfiguration, type PushDevice, type TrashKind } from "@lumio/schema";
import { errorText } from "../api.ts";
import { sidebarUsageStyle } from "../browser-preferences.ts";
import { formatTime, newRequestId } from "../commands.ts";
import { lang, onLang, setLang, t } from "../i18n.ts";
import { base64UrlBytes, pushBlocker } from "../notification-settings.ts";
import { DEFAULT_SETTINGS_SECTION, settingsNavGroups, settingsSection, type SettingsSection } from "../settings-sections.ts";
import { LANGS, THEMES } from "../settings.ts";
import { onTheme, setTheme, themeChoice, type ThemeChoice } from "../theme.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { CaptureSettings, ExecutionSettings, GitHub, HostingSettings } from "./settings-extra.tsx";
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
  return <Page title={t("Settings")} actions={<Button onClick={signOut}>{t("Sign out")}</Button>}>
    <div className={"rx-settings" + (category ? " rx-settings-selected" : "")}>
      <div className="rx-settings-index">
        <strong>{name}</strong>
        {settingsNavGroups().map(group => <nav key={group.title} aria-label={group.title ? t(group.title) : t("About")}>
          {group.title && <small>{t(group.title)}</small>}
          {group.sections.map(item => <RouteLink key={item.key} section="settings" id={item.key} navigate={navigate}
            aria-current={item.key === category ? "page" : undefined} icon={item.icon}>{t(item.label)}</RouteLink>)}
        </nav>)}
      </div>
      <div className="rx-settings-panel">
        {category && <Button onClick={() => navigate("settings")}>{t("Back")}</Button>}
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
      <div className="rx-actions"><span>{t("Web interface")}</span><Button onClick={() => void setInterface("classic")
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

const PUSH_KEY = "lumio.web.push-device";
function currentPush() { try { return localStorage.getItem(PUSH_KEY); } catch { return null; } }

function Notifications() {
  const { session, revision, active, refresh } = useWorkspace();
  const { client } = session;
  const devices = useResource("push", revision, () => client.pushDevices(), active);
  const action = useAction();
  const [result, setResult] = useState("");
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  const blocker = pushBlocker({ secure: window.isSecureContext, supported: "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
    ios, standalone: window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true });

  function enable() {
    if (blocker) return;
    void action.run(async () => {
      if (await Notification.requestPermission() !== "granted") { setResult(t("Notifications weren't allowed.")); return; }
      const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const key = base64UrlBytes((await client.pushKey()).public_key);
      let subscription = await registration.pushManager.getSubscription();
      const previous = subscription?.options.applicationServerKey;
      if (subscription && (!previous || key.length !== previous.byteLength || !new Uint8Array(previous).every((byte, index) => byte === key[index]))) {
        await subscription.unsubscribe(); subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const data = subscription.toJSON();
      if (!data.endpoint || !data.keys?.p256dh || !data.keys?.auth) throw new Error("Invalid push subscription");
      const device = await client.subscribePush({ endpoint: data.endpoint, expirationTime: data.expirationTime ?? null, keys: { p256dh: data.keys.p256dh, auth: data.keys.auth } });
      try { localStorage.setItem(PUSH_KEY, device.id); } catch { /* The browser can still receive notifications. */ }
      setResult(t("Notifications are on for this device."));
      refresh([]);
    });
  }

  function remove(device: PushDevice) {
    if (!window.confirm(t("Stop sending notifications to {0}?", device.label))) return;
    void action.run(async () => {
      if (device.id === currentPush() && !blocker) {
        const registration = await navigator.serviceWorker.getRegistration("/");
        await (await registration?.pushManager.getSubscription())?.unsubscribe();
      }
      await client.removePushDevice(device.id);
    }, () => refresh([]));
  }

  return <Group title={t("Notifications")}>
    <div className="rx-entry">
      {blocker ? <p className="rx-note">{blocker}</p> : <Button disabled={action.busy} onClick={enable}>{t("Turn on")}</Button>}
      {result && <p role="status">{result}</p>}{action.alert}
    </div>
    <Read resource={devices}>{list => <>
      {list.map(item => <div className="rx-entry" key={item.id}><strong>{item.label}</strong>
        {item.id === currentPush() && NOTIFICATION_KINDS.map(kind => <label className="rx-check" key={kind}>
          <input type="checkbox" checked={item.events.includes(kind)} disabled={action.busy} onChange={event => {
            const checked = event.target.checked;
            const events = checked ? [...item.events, kind] : item.events.filter(value => value !== kind);
            void action.run(() => client.updatePushDevice(item.id, { events }), updated => devices.replace(list.map(device => device.id === updated.id ? updated : device)));
          }} />{kind}
        </label>)}
        <Button disabled={action.busy} onClick={() => remove(item)}>{t("Remove")}</Button>
      </div>)}
      {!!list.length && <Button disabled={action.busy} onClick={() => void action.run(() => client.testPush(),
        test => setResult(test.delivered ? t("Test sent. It should arrive in a few seconds.") : test.error ?? t("Could not send test.")))}>{t("Send to all devices")}</Button>}
    </>}</Read>
  </Group>;
}

function Models() {
  const { session, revision, active, refresh } = useWorkspace();
  const config = useResource("model-settings", revision, () => session.client.aiConfiguration(), active);
  const profile = useResource("default-model", revision, () => session.client.assistantDefault(), active);
  const action = useAction();
  const [create, setCreate] = useState<"connection" | "profile">();
  useDirty("settings:model", !!create || action.busy);
  return <div className="rx-stack">
    <Group title={t("Default profile")}>
      <Read resource={config}>{data => <Field label={t("Assistant profile")}><select value={profile.data?.profile ?? ""} disabled={action.busy}
        onChange={event => {
          const value = event.target.value;
          void action.run(() => session.client.setAssistantDefault({ request_id: newRequestId("profile"), profile: value || null, expected_revision: profile.data?.revision }), profile.replace);
        }}><option value="">{t("Choose a profile")}</option>{data.profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}</Read>
      {action.alert}
    </Group>
    <Read resource={config}>{data => <>
      <Group title={t("Connections")} actions={<Button onClick={() => setCreate("connection")}>{t("New connection")}</Button>}>
        {data.connections.map(item => <div key={item.id} className="rx-entry"><strong>{item.name}</strong><p className="rx-note">{item.kind} · {item.host}</p></div>)}
      </Group>
      <Group title={t("Profiles")} actions={<Button onClick={() => setCreate("profile")}>{t("New profile")}</Button>}>
        {data.profiles.map(item => <div key={item.id} className="rx-entry"><strong>{item.name}</strong><p className="rx-note">{item.engine} · {item.model}</p></div>)}
      </Group>
      <SpeechSettings profiles={data.profiles} />
      {create && <CreateModel key={create} type={create} config={data} close={() => { setCreate(undefined); refresh([]); }} />}
    </>}</Read>
  </div>;
}

function CreateModel({ type, config, close }: { type: "connection" | "profile"; config: AIConfiguration; close(): void }) {
  const { session } = useWorkspace();
  const action = useAction();
  return <Group title={t(type === "connection" ? "New connection" : "New profile")}>
    <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const get = (field: string) => String(fields.get(field) ?? "");
      const name = get("name");
      void action.run(async () => {
        if (type === "connection") await session.client.saveAIConnection({ name, kind: "openai-compatible", host: "hub", base_url: get("base"), api_key: get("key") || undefined });
        else await session.client.saveAIProfile({ name, connection: get("connection"), engine: "lumio", model: get("model"), thinking: "default" });
      }, close);
    }}>
      <Field label={t("Name")}><input name="name" required /></Field>
      {type === "connection" ? <>
        <Field label={t("Base URL")}><input type="url" name="base" required /></Field>
        <Field label={t("API key")}><input name="key" type="password" autoComplete="off" /></Field>
      </> : <>
        <Field label={t("Connection")}><select name="connection" required><option value="">{t("Select a connection")}</option>
          {config.connections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Field label={t("Model")}><input name="model" required /></Field>
      </>}
      {action.alert}
      <div className="rx-actions"><Button primary type="submit" disabled={action.busy}>{t("Save")}</Button>
        <Button disabled={action.busy} onClick={close}>{t("Cancel")}</Button></div>
    </form>
  </Group>;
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
