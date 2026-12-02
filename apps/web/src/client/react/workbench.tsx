import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import type { ResourceRef } from "@lumio/schema";
import type { Session } from "../api.ts";
import { drafts } from "../drafts.ts";
import type { SetInterface } from "../frontend.ts";
import { lang, onLang, t } from "../i18n.ts";
import { LiveData, type LiveSnapshot, type LiveSource } from "../live-data.ts";
import { SECTIONS, type Navigate, type Section } from "../navigation.ts";
import { DEFAULT_BINDINGS, GamepadInput } from "../gamepad-input.ts";
import { padButtonLabel } from "../gamepad-settings.ts";
import { GamepadNavigation } from "../gamepad-navigation.ts";
import { setSpeechService, SpeechService } from "../speech-input.ts";
import { newRequestId } from "../commands.ts";
import { needsYouCount } from "../workbench-data.ts";
import { Dock } from "./dock.tsx";
import { Palette } from "./palette.tsx";
import { WorkspaceContext } from "./context.ts";
import { readRoute, routeHref, type Route } from "./route.ts";
import { Button, Icon } from "./ui.tsx";
import { Today } from "./today.tsx";
import { Work } from "./work.tsx";
import { Knowledge } from "./knowledge.tsx";
import { Inbox } from "./inbox.tsx";
import { Personal } from "./personal.tsx";
import { Execution } from "./execution.tsx";
import { Assistant } from "./assistant.tsx";
import { Approvals } from "./approvals.tsx";
import { Settings, Trash } from "./settings.tsx";

const PANES: Record<Section, ComponentType> = {
  overview: Today, work: Work, knowledge: Knowledge, inbox: Inbox, personal: Personal,
  execution: Execution, assistant: Assistant, approvals: Approvals, settings: Settings, trash: Trash,
};

const primarySections = SECTIONS.filter(({ key }) => key !== "execution" && key !== "assistant" && key !== "approvals");
const secondarySections = SECTIONS.filter(item => !primarySections.includes(item));

export function Workbench({ session, humans, signOut, setInterface, dirty }: {
  session: Session; humans: readonly string[]; signOut(): void; setInterface: SetInterface; dirty: Set<string>;
}) {
  const language = useSyncExternalStore(onLang, lang);
  const [route, setRoute] = useState<Route>(() => readRoute(location.hash));
  const [opened, setOpened] = useState<Partial<Record<Section, Route>>>(() => ({ [route.section]: route }));
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<LiveSnapshot>();
  const [more, setMore] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [focus, setFocuses] = useState<Record<string, ResourceRef>>({});
  const [palette, setPalette] = useState(false);
  const scroll = useRef(new Map<string, number>());
  const previousRoute = useRef(route);
  const main = useRef<HTMLElement>(null);
  const [speech, setSpeech] = useState<SpeechService>();
  const [gamepad, setGamepad] = useState<GamepadInput>();
  const padNav = useRef<GamepadNavigation | undefined>(undefined);
  const live = useMemo(() => new LiveData(session.client, session.hub), [session]);
  const readIds = useRef(new Set<string>());
  const blockedReads = useRef(new Set<string>());
  const name = humans[0] ?? t("Me");

  const openRoute = useCallback((next: Route) => {
    setOpened(previous => ({ ...previous, [next.section]: next }));
    setRoute(next);
    setMore(false);
  }, []);
  useLayoutEffect(() => {
    const content = main.current;
    const previous = previousRoute.current;
    const before = routeHref(previous.section, previous.id), after = routeHref(route.section, route.id);
    if (!content || before === after) return;
    scroll.current.set(before, content.scrollTop);
    content.scrollTop = scroll.current.get(after) ?? 0;
    previousRoute.current = route;
  }, [route]);
  const navigate: Navigate = useCallback((section, id, intent) => {
    const hash = routeHref(section, id);
    if (location.hash !== hash) history.pushState(null, "", hash);
    openRoute({ section, id, intent });
  }, [openRoute]);
  useEffect(() => {
    const service = new SpeechService(session);
    setSpeechService(service);
    setSpeech(service);
    return () => setSpeechService(undefined);
  }, [session]);
  useEffect(() => {
    const activePane = () => main.current?.querySelector<HTMLElement>(".rx-pane:not([hidden])") ?? undefined;
    const nextSection = (step: number) => SECTIONS[SECTIONS.findIndex(item => item.key === readRoute(location.hash).section) + step];
    const pad = new GamepadNavigation({
      pane: activePane,
      back: () => history.back(),
      backLabel: () => t("Back"),
      openAssistant: async () => {
        navigate("assistant");
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        return activePane()?.querySelector<HTMLTextAreaElement>("textarea") ?? undefined;
      },
      section: step => { const next = nextSection(step); if (next) navigate(next.key); },
      sectionLabel: step => { const next = nextSection(step); return next ? t(next.label) : undefined; },
      palette: () => setPalette(value => !value),
      delegate: () => activePane()?.querySelector<HTMLButtonElement>('[data-pad-action="delegate"]:not(:disabled)')?.click(),
      paletteAction: step => {
        const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(".rx-palette[open] a"));
        const index = links.indexOf(document.activeElement as HTMLAnchorElement);
        if (step) links[Math.min(Math.max(index + step, 0), links.length - 1)]?.focus();
        else links[index]?.click();
      },
      buttonLabel: command => padButtonLabel(input.mapping[command] ?? DEFAULT_BINDINGS[command], input.activePad),
    });
    pad.mount();
    const input = new GamepadInput(event => pad.handle(event));
    padNav.current = pad;
    setGamepad(input);
    return () => { input.dispose(); pad.dispose(); padNav.current = undefined; };
  }, [navigate]);
  useEffect(() => { padNav.current?.routeChanged(!!route.id && route.section !== "settings"); }, [route]);
  useEffect(() => {
    if (!more) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setMore(false);
      moreButton.current?.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [more]);
  const setDirty = useCallback((key: string, value: boolean) => {
    if (value) dirty.add(key); else dirty.delete(key);
  }, [dirty]);

  const setFocus = useCallback((route: Route, resource?: ResourceRef) => {
    const key = routeHref(route.section, route.id);
    setFocuses(previous => {
      if (resource) return { ...previous, [key]: resource };
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);
  const dockDirty = useCallback((value: boolean) => setDirty("assistant:dock", value), [setDirty]);
  const refresh = useCallback((sources?: readonly LiveSource[]) => {
    if (sources) live.invalidate(sources);
    const read = live.read(sources ? 0 : 1500);
    setRevision(previous => previous + 1);
    void read.snapshot.then(value => {
      if (session.signal.aborted || !live.isCurrent(read)) return;
      if (value.notices.status === "fulfilled") {
        const unread = new Set(value.notices.value.map(item => item.id));
        for (const id of readIds.current) if (!unread.has(id)) readIds.current.delete(id);
        value = { ...value, notices: { status: "fulfilled", value: value.notices.value.filter(item => !readIds.current.has(item.id)) } };
      }
      setSnapshot(value);
    });
  }, [live, session]);

  const readNotices = useCallback(async (ids: string[]) => {
    const pending = [...new Set(ids)].filter(id => !readIds.current.has(id) && !blockedReads.current.has(id));
    if (!pending.length) return 0;
    pending.forEach(id => blockedReads.current.add(id));
    try {
      const receipt = await session.client.readNotices(newRequestId("notice"), pending);
      receipt.updated.forEach(id => readIds.current.add(id));
      setSnapshot(previous => previous?.notices.status === "fulfilled" ? {
        ...previous, notices: { status: "fulfilled", value: previous.notices.value.filter(item => !readIds.current.has(item.id)) },
      } : previous);
      refresh(["notices"]);
      return receipt.updated.length;
    } finally { pending.forEach(id => blockedReads.current.delete(id)); }
  }, [session, refresh]);

  useEffect(() => {
    const onHash = () => openRoute(readRoute(location.hash));
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    const timer = window.setInterval(onVisible, 15_000);
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    window.addEventListener("lumio-refresh", onVisible);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    refresh();
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
      window.removeEventListener("lumio-refresh", onVisible);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [openRoute, refresh]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPalette(value => !value);
        return;
      }
      if (event.repeat || event.defaultPrevented || event.metaKey || event.altKey || event.ctrlKey ||
        (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true], dialog"))) return;
      const section = SECTIONS.find(item => item.key2 === event.key);
      if (section) { event.preventDefault(); navigate(section.key); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);

  useEffect(() => {
    const label = route.section === "settings" ? "Settings" : route.section === "trash" ? "Recently deleted" : SECTIONS.find(item => item.key === route.section)?.label ?? "Today";
    document.title = t("{0} · Lumio", t(label));
  }, [language, route.section]);

  function leave() {
    if (dirty.size && !window.confirm(t("Sign out?"))) return;
    drafts().clear();
    signOut();
  }

  const count = (section: Section): number => {
    if (!snapshot) return 0;
    if (section === "overview") return needsYouCount(snapshot);
    if (section === "approvals" && snapshot.proposals.status === "fulfilled") return snapshot.proposals.value.length;
    if (section === "execution" && snapshot.execution.status === "fulfilled") return snapshot.execution.value.execution_count;
    return 0;
  };
  const nav = (section: Section, label: string, icon: string, extraClass?: string) =>
    <a key={section} className={extraClass} href={routeHref(section)} aria-current={route.section === section || (route.section === "trash" && section === "settings") ? "page" : undefined} onClick={event => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      navigate(section);
    }}><Icon name={icon} /><span>{t(label)}</span>{count(section) > 0 && <small className="rx-badge">{count(section)}</small>}</a>;
  const sectionLabel = SECTIONS.find(item => item.key === route.section)?.label ?? (route.section === "trash" ? "Recently deleted" : "Settings");
  const common = { revision, session, name, snapshot, speech, gamepad, navigate, refresh, readNotices, setDirty, setFocus, setInterface, signOut: leave };

  return <div className="rx-workbench">
    <a href="#react-content" className="skip-link" onClick={event => { event.preventDefault(); main.current?.focus(); }}>{t("Skip to content")}</a>
    <aside className="rx-sidebar">
      <a className="rx-brand" href="#overview" onClick={event => { event.preventDefault(); navigate("overview"); }}><span className="brand-mark" aria-hidden="true" />Lumio</a>
      <nav aria-label={t("Main navigation")} className="rx-nav">
        {primarySections.map(item => nav(item.key, item.label, item.icon, item.short ? undefined : "rx-desktop"))}
        <div className="rx-nav-separator" />
        {secondarySections.map(item => nav(item.key, item.label, item.icon, "rx-desktop"))}
        <button type="button" ref={moreButton} className="rx-mobile-more" aria-expanded={more} aria-controls="react-more" onClick={() => setMore(value => !value)}>
          <Icon name="more" /><span>{t("More")}</span>
        </button>
      </nav>
      <div className="rx-account">
        {nav("settings", "Settings", "settings")}
        <div className="rx-account-identity"><span className="rx-avatar" aria-hidden="true">{Array.from(name.trim())[0]?.toUpperCase()}</span><strong>{name}</strong></div>
      </div>
    </aside>
    {more && <button className="rx-more-backdrop" aria-label={t("Close")} tabIndex={-1} onClick={() => { setMore(false); moreButton.current?.focus(); }} />}
    <nav id="react-more" aria-label={t("More")} className="rx-more" hidden={!more}>
      {SECTIONS.filter(item => !item.short).map(item => nav(item.key, item.label, item.icon))}
      {nav("settings", "Settings", "settings")}
    </nav>
    <header className="rx-toolbar">
      <div className="rx-location"><span className="brand-mark" aria-hidden="true" /><span>Lumio</span><Icon name="chevron" /><strong>{t(sectionLabel)}</strong></div>
      <div className="rx-toolbar-actions">
        <Button className="rx-search" onClick={() => { setMore(false); setPalette(true); }} aria-label={t("Search or jump to")}>
          <Icon name="search" /><span>{t("Search or jump to")}</span><kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"} K</kbd>
        </Button>
        <Button className="rx-icon-button" onClick={() => refresh()} aria-label={t("Refresh")} title={t("Refresh")}><Icon name="refresh" /></Button>
      </div>
    </header>
    <main id="react-content" className="rx-content" ref={main} tabIndex={-1}>
      {Object.entries(opened).map(([section, selected]) => {
        const Pane = PANES[section as Section];
        return <div key={section} className="rx-pane" hidden={route.section !== section}>
          <WorkspaceContext.Provider value={{ ...common, route: selected, active: route.section === section }}><Pane /></WorkspaceContext.Provider>
        </div>;
      })}
    </main>
    <Dock session={session} speech={speech} route={route} focus={focus[routeHref(route.section, route.id)]} navigate={navigate} dirty={dockDirty} changed={refresh} />
    <Palette open={palette} close={() => setPalette(false)} session={session} navigate={navigate} />
  </div>;
}
