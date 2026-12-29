import { SIDEBAR_COLLAPSED_KEY } from "../browser-preferences.ts";
import { UsageObservations } from "../usage-observations.ts";
import { referenceLinks } from "../reference-links.ts";
import { resourceLinks } from "../resources.ts";
import { drafts } from "../drafts.ts";
import { turnGroup } from "../turn.ts";
import type { Session } from "../api.ts";
import type { SetInterface } from "../frontend.ts";
import { h, icon, toast, typing, loading, failure, openMenu, dismissMenu } from "../dom.ts";
import { OverviewPane } from "../panes/overview.ts";
import type { KnowledgePane } from "../panes/knowledge.ts";
import { WorkPane } from "../panes/work.ts";
import { ExecutionPane } from "../panes/execution.ts";
import { AssistantPane } from "../panes/assistant.ts";
import { ApprovalsPane } from "../panes/approvals.ts";
import { CommandPalette } from "./palette.ts";
import { SECTIONS, type Navigate, type Pane, type Section } from "../navigation.ts";
import { t } from "../i18n.ts";
import { SettingsPane } from "../panes/settings-page.ts";
import { TrashPane } from "../panes/trash.ts";
import { PersonalPane } from "../panes/personal.ts";
import { InboxPane } from "../panes/inbox.ts";
import { DEFAULT_BINDINGS, GamepadInput } from "../gamepad-input.ts";
import { padButtonLabel } from "../gamepad-settings.ts";
import { GamepadNavigation } from "../gamepad-navigation.ts";
import { SpeechService, setSpeechService } from "../speech-input.ts";
import { UsageIndicator } from "../usage-indicator.ts";
import { MainDock } from "../main-dock.ts";
import { canNavigateNow, navigateRoute, type FocusInput } from "../workbench-assist.ts";
import type { Notice, WorkbenchAction } from "@lumio/schema";
import { needsYouCount } from "../panes/overview.ts";
import { newRequestId } from "../commands.ts";
import { LiveData, settled, type LiveSnapshot, type LiveSource } from "../live-data.ts";

/** 记住侧栏是否收起（只影响本设备）。 */


type PaneKey = Section | "projects";
type MountedPane = { target: HTMLElement; pane: Pane };

function unreadSubject(notice: Notice): string | undefined {
  if (notice.read || notice.level === "silent") return undefined;
  return notice.subject?.id;
}

export class WorkbenchView {
  private gamepad: GamepadInput;
  private speech: SpeechService;
  /** 手柄 B 在页面层返回的位置（G1-6）：最近访问的页面，最多 30 个。 */
  private visited: string[] = [];
  private returning = false;
  private padNavigation: GamepadNavigation;
  private unsubscribePadStatus: () => void;
  private main = h("main", { class: "main", id: "content", tabindex: "-1" });
  private nav = new Map<Section, HTMLButtonElement>();
  private counts = new Map<Section, HTMLElement>();
  // Keep mounted views and their scroll/editor state in this verified session only.
  private panes = new Map<PaneKey, MountedPane>();
  private current?: MountedPane;
  private section: Section = "overview";
  private workMode: "tasks" | "projects" = "tasks";
  private currentHash = "";
  private palette: CommandPalette;
  private disposeReferenceLinks: () => void;
  private disposeResourceLinks: () => void;
  /** Today、计数与提醒共用的实时数据（见 live-data.ts 的刷新规则）。 */
  private live: LiveData;
  private observations = new UsageObservations(drafts().scope);
  /** 主对话面板（ADR 0060，A1-5）。 */
  private dock: MainDock;
  /** 人最近一次在页面上输入、滚动、点击或按键的时间；助手替人跳转前要先空闲一会儿。 */
  private lastActivity = 0;
  private readonly onActivity = () => { this.lastActivity = Date.now(); };
  /** 未读提醒按对象分组（A1-5）：行上标小圆点，打开对象时标为已读。 */
  private unread = new Map<string, string[]>();
  private readonly readingNotices = new Set<string>();
  private marking = false;
  private decorate(): void {
    if (this.marking) return;
    this.marking = true;
    requestAnimationFrame(() => {
      this.marking = false;
      for (const row of this.main.querySelectorAll<HTMLElement>("[data-id]")) {
        const ids = this.unread.get(row.dataset.id!);
        row.classList.toggle("has-unread", ids?.some(id => !this.readingNotices.has(id)) ?? false);
      }
    });
  }
  private observer = new MutationObserver(() => this.decorate());

  private routeGeneration = 0;
  private readonly onRoute = async () => {
    const generation=++this.routeGeneration, route=this.readRoute();
    if (!(await this.beforeLeave())) { if(generation===this.routeGeneration) history.pushState(null, "", this.currentHash || "#overview"); return; }
    if(generation!==this.routeGeneration)return;
    this.show(route.section, route.id);
  };
  private readonly onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "k") { event.preventDefault(); this.palette.open(); return; }
    if (typing(event) || mod || event.altKey || document.querySelector("dialog[open]")) return;
    const section = SECTIONS.find(s => s.key2 === event.key);
    if (section) { event.preventDefault(); this.go(section.key); return; }
    if (event.key === "c") { event.preventDefault(); this.go("work", undefined, "new"); return; }
    if (this.section === "overview" && ["j", "k", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
      const step = ["k", "ArrowUp", "ArrowLeft"].includes(event.key) ? -1 : 1;
      if (this.padNavigation.move(step)) event.preventDefault();
      return;
    }
    if (event.key === "/") {
      const search = this.current?.target.querySelector<HTMLInputElement>("input[type=search]");
      if (search && search.offsetParent !== null) { event.preventDefault(); search.focus(); search.select(); }
    }
  };
  /**
   * 唯一的刷新入口（R4-8，规则见 live-data.ts）：回到前台、窗口重新获得焦点、收到推送时立即刷新；
   * 页面可见时每 15 秒静默刷新一次。两秒内的重复触发合并，模块读取与全局计数并行。
   */
  private lastRefresh = 0;
  private refreshAfterDialog = false;
  private readonly refreshNow = () => this.refresh();
  private refresh(force = false): void {
    if (document.visibilityState !== "visible") return;
    if (!force && Date.now() - this.lastRefresh < 2000) return;
    this.lastRefresh = Date.now();
    this.dock.checkLatest();
    void this.refreshCounts();
    if (document.querySelector("dialog[open]")) this.refreshAfterDialog = true;
    else this.current?.pane.liveRefresh?.();
    void this.usage.refresh();
  }

  private readonly changed = (sources?: readonly LiveSource[]) => {
    this.live.invalidate(sources);
    void this.refreshCounts();
  };
  private readonly onDialogClose = () => {
    queueMicrotask(() => {
      if (this.refreshAfterDialog && !document.querySelector("dialog[open]")) {
        this.refreshAfterDialog = false;
        this.current?.pane.liveRefresh?.();
      }
    });
  };
  private readonly onVisible = () => { if (document.visibilityState === "visible") this.refreshNow(); else void this.current?.pane.beforeLeave?.(); };
  private liveTimer: ReturnType<typeof setInterval> = setInterval(() => this.refreshNow(), 15_000);
  private readonly onUnload = () => { this.current?.pane.canLeave?.(); };

  private name: string;
  /** 侧栏底部的 AI 用量指示器。 */
  private usage: UsageIndicator;
  private account: HTMLButtonElement;
  private mobileMenu: HTMLButtonElement;
  /** 进入设置页之前所在的位置，设置页的返回键回到这里。 */
  private beforeSettings = "#overview";
  /** 语言切换被推迟时，App 在下一次切换模块前重建界面；返回 true 表示已接管。 */
  constructor(root: HTMLElement, private session: Session, humans: string[], private logout: () => void, private beforeShow: () => boolean = () => false,
    private setInterface?: SetInterface) {
    this.live = new LiveData(session.client, session.hub);
    this.main.addEventListener("focusin", event => {
      if (this.section !== "overview" || !(event.target instanceof Element)) return;
      const region = event.target.closest('[data-pad-region="needs"]');
      if (region && !(event.relatedTarget instanceof Node && region.contains(event.relatedTarget))) {
        this.observations.record("decision-focus", "opened");
      }
    });
    this.main.addEventListener("lumio-observation", event => {
      if (!(event.target instanceof HTMLElement) || !this.current?.target.contains(event.target)) return;
      const { action, outcome } = (event as CustomEvent).detail;
      this.observations.record(action, outcome);
    });
    this.disposeReferenceLinks = referenceLinks(this.main, session.client, ref => this.go("knowledge",ref));
    this.disposeResourceLinks = resourceLinks(this.main, session.client, (section, id, intent) => void this.go(section, id, intent));
    this.palette = new CommandPalette(session.client, (section, id, intent) => this.go(section, id, intent));
    this.padNavigation = new GamepadNavigation({
      pane: () => this.current?.target,
      back: () => this.goBack(),
      backLabel: () => { const target = this.backTarget(); return target ? t("Back to {0}", this.sectionLabel(target.section)) : undefined; },
      openAssistant: async () => {
        if (this.section !== "assistant") await this.go("assistant");
        if (this.section !== "assistant") return undefined;
        return this.current?.target.querySelector<HTMLTextAreaElement>("textarea[name=chat-message]") ?? undefined;
      },
      section: step => {
        const next = this.adjacentSection(step);
        if (next) void this.go(next.key);
      },
      sectionLabel: step => {
        const next = this.adjacentSection(step);
        return next && t(next.label);
      },
      buttonLabel: command => {
        const pad = this.gamepad?.activePad;
        const button = (this.gamepad?.mapping ?? DEFAULT_BINDINGS)[command];
        return !pad || button < pad.buttons.length ? padButtonLabel(button, pad) : undefined;
      },
      delegate: id => this.current?.pane.intent?.(`delegate:${id}`),
      palette: () => this.palette.open(true),
      paletteAction: step => this.palette.gamepad(step),
    });
    this.padNavigation.mount();
    this.speech = new SpeechService(session);
    setSpeechService(this.speech);
    this.gamepad = new GamepadInput(input => this.padNavigation.handle(input));
    const warned = new Set<string>();
    this.unsubscribePadStatus = this.gamepad.subscribe(({ pad }) => {
      if (pad && pad.mapping !== "standard" && !warned.has(pad.id)) {
        warned.add(pad.id);
        toast(t("Nonstandard button mapping: {0}", pad.id));
      }
    });
    const nav = h("nav", { class: "nav", "aria-label": t("Main navigation") });
    const overflowSections = SECTIONS.filter(section => !section.short);
    for (const s of SECTIONS.filter(item => item.short)) {
      const count = h("span", { class: "nav-count" });
      const button = h("button", { type: "button", class: `nav-item${s.short ? "" : " desktop-nav"}`, "aria-label": t(s.label), title: t("{0} ({1})", t(s.label), s.key2), onclick: () => this.go(s.key) },
        h("span", { class: "nav-glyph" }, icon(s.icon)), h("span", { class: "nav-label" }, t(s.label)),
        s.short && h("span", { class: "nav-short" }, t(s.short)), count);
      this.nav.set(s.key, button); this.counts.set(s.key, count); nav.append(button);
    }
    this.mobileMenu = h("button", { type: "button", class: "nav-item more-navigation", "aria-label": t("More"),
      "aria-haspopup": "listbox", "aria-expanded": "false", onclick: () => openMenu(this.mobileMenu, [
        ...overflowSections.map(section => ({ value: section.key, label: t(section.label), icon: icon(section.icon), selected: this.section === section.key })),
        { value: "assistant-panel", label: t("Assistant panel"), icon: icon("assistant") },
        { value: "settings", label: t("Settings"), icon: icon("settings"), selected: this.section === "settings" },
        { value: "search", label: t("Search or jump to"), icon: icon("search") },
      ], value => {
        if (value === "search") { this.palette.open(); return; }
        if (value === "assistant-panel") { this.dock.setOpen(true); return; }
        const section = overflowSections.find(section => section.key === value);
        void this.go(section?.key ?? "settings");
      }) }, h("span", { class: "nav-glyph" }, icon("more")), h("span", { class: "nav-label" }, t("More")), h("span", { class: "nav-short" }, t("More")));
    nav.append(this.mobileMenu);
    this.name = humans[0] ?? t("Me");
    this.usage = new UsageIndicator(session.client, () => void this.go("settings", "ai"));
    this.account = h("button", { type: "button", class: "account", title: t("Settings"), "aria-label": t("Settings"), onclick: () => this.go("settings") },
      h("span", { class: "who-avatar", "aria-hidden": "true" }, this.name.slice(0, 1).toUpperCase()),
      h("span", { class: "account-text" }, h("span", { class: "who-name" }, this.name)),
      icon("settings"));
    // 收起侧栏后，左上角只剩 Lumio 图标，点它展开；展开时图标只是标志，收起按钮在右侧。
    const toggle = h("button", { type: "button", class: "icon-btn sidebar-toggle", "aria-controls": "main-sidebar", "aria-expanded": "true", title: t("Collapse sidebar"), "aria-label": t("Collapse sidebar") }, icon("chevron"));
    const logo = h("button", { type: "button", class: "brand-logo", "aria-controls": "main-sidebar", title: t("Expand sidebar"), "aria-label": t("Expand sidebar") }, h("span", { class: "brand-mark", "aria-hidden": "true" }));
    const sidebar = h("aside", { class: "sidebar", id: "main-sidebar" },
      h("div", { class: "brand" }, logo, h("span", { class: "brand-name" }, "Lumio"), toggle),
      h("button", { type: "button", class: "quick-find", title: t("Search or jump to"), "aria-label": t("Search or jump to"), onclick: () => this.palette.open() }, icon("search"), h("span", {}, t("Search or jump to")), h("kbd", {}, "⌘K")),
      nav,
      h("div", { class: "sidebar-foot" }, this.usage.element, this.account));
    const shell = h("div", { class: "shell" }, sidebar, this.main);
    this.dock = new MainDock(session.client, {
      focus: () => this.focusInput(),
      navigate: (section, id, intent) => this.go(section, id, intent),
      apply: (action, requestedAt) => this.applyAction(action, requestedAt),
      clearHighlights: () => this.clearHighlights(),
      latestNotices: () => this.live.latest,
      refreshNotices: () => {
        this.changed();
        const pane = this.current?.pane;
        if (pane instanceof PersonalPane) pane.refreshAfterWrite();
        else if (pane instanceof OverviewPane) pane.liveRefresh();
      },
      layout: open => {
        const wasOpen = shell.classList.contains("dock-open");
        shell.classList.toggle("dock-open", open);
        if (!open && wasOpen && this.mobileMenu.getClientRects().length) this.mobileMenu.focus({ preventScroll: true });
      },
    }, session.hub);
    shell.append(this.dock.element);
    for (const type of ["input", "keydown", "pointerdown", "wheel"]) this.main.addEventListener(type, this.onActivity, { passive: true });
    this.main.addEventListener("scroll", this.onActivity, { capture: true, passive: true });
    this.observer.observe(this.main, { childList: true, subtree: true });
    const collapse = (collapsed: boolean, focus = false) => {
      shell.classList.toggle("sidebar-collapsed", collapsed);
      toggle.setAttribute("aria-expanded", String(!collapsed));
      logo.setAttribute("aria-expanded", String(!collapsed));
      // 展开时 Lumio 图标不可点，也不进入 Tab 顺序。
      logo.tabIndex = collapsed ? 0 : -1;
      logo.setAttribute("aria-hidden", String(!collapsed));
      if (focus) {
        try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0"); } catch { /* 存储不可用时只是不记住 */ }
        (collapsed ? logo : toggle).focus();
      }
    };
    let remembered = false;
    try { remembered = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1"; } catch { remembered = false; }
    collapse(remembered);
    toggle.addEventListener("click", () => collapse(true, true));
    logo.addEventListener("click", () => { if (shell.classList.contains("sidebar-collapsed")) collapse(false, true); });
    root.append(
      h("a", { class: "skip-link", href: "#content", onclick: (event: Event) => { event.preventDefault(); this.main.focus(); } }, t("Skip to content")),
      shell, this.dock.launcher);
    window.addEventListener("hashchange", this.onRoute);
    window.addEventListener("keydown", this.onKey);
    window.addEventListener("beforeunload", this.onUnload);
    window.addEventListener("focus", this.refreshNow);
    window.addEventListener("lumio-refresh", this.refreshNow);
    document.addEventListener("visibilitychange", this.onVisible);
    document.addEventListener("close", this.onDialogClose, true);
    const route = this.readRoute();
    this.lastRefresh = Date.now();
    this.show(route.section, route.id);
    void this.refreshCounts();
  }

  private adjacentSection(step: number): typeof SECTIONS[number] | undefined {
    const index = SECTIONS.findIndex(section => section.key === this.section);
    return index < 0 ? SECTIONS[step > 0 ? 0 : SECTIONS.length - 1] : SECTIONS[index + step];
  }

  private readRoute(): { section: Section; id?: string } {
    const [section, raw] = location.hash.slice(1).split(/\/(.*)/s);
    const known: Section = section === "settings" || section === "trash" ? section : SECTIONS.find(s => s.key === section)?.key ?? "overview";
    try { return { section: known, ...(raw ? { id: decodeURIComponent(raw) } : {}) }; } catch { return { section: known }; }
  }

  private async go(section: Section, id?: string, intent?: string): Promise<void> {
    const generation = ++this.routeGeneration;
    if (section === "work" && !id) id = intent === "new-project" ? "projects" : intent === "new" ? "tasks" : this.workMode;
    // 设置页的二级菜单也走路由（#settings/<分类>），回到分类列表时 id 为空，不能提前返回。
    if (section === this.section && section !== "settings" && !intent && (!id || (section === "work" && id === this.workMode))) return;
    if (!(await this.beforeLeave()) || generation !== this.routeGeneration) return;
    const hash = `#${section}${id ? `/${encodeURIComponent(id)}` : ""}`;
    if (location.hash !== hash) history.pushState(null, "", hash);
    this.show(section, id, intent);
  }

  private show(section: Section, id?: string, intent?: string): void {
    if (!this.dirty && this.beforeShow()) return;
    if (section === "settings" && this.section !== "settings" && this.section !== "trash") this.beforeSettings = this.currentHash || "#overview";
    if (!this.current || this.section !== section) this.observations.enter(section);
    const previous = this.current;
    const previousSection = this.section;
    if (this.currentHash && !this.returning) this.visited = [...this.visited.filter(hash => hash !== this.currentHash), this.currentHash].slice(-30);
    this.returning = false;
    this.section = section;
    this.currentHash = `#${section}${id ? `/${encodeURIComponent(id)}` : ""}`;
    let key: PaneKey = section;
    if (section === "work") {
      if (id) this.workMode = id === "projects" || id.startsWith("prj_") ? "projects" : "tasks";
      if (id === "tasks" || id === "projects") id = undefined;
      if (this.workMode === "projects") key = "projects";
    }
    const label = section === "settings" ? t("Settings") : section === "trash" ? t("Recently deleted") : t(SECTIONS.find(s => s.key === section)?.label ?? "Today");
    document.title = t(t("{0} · Lumio"), label);
    for (const [key, button] of this.nav) button.setAttribute("aria-current", key === section ? "page" : "false");
    // 「最近删除」属于设置，侧栏不单独放入口；打开它时高亮账户（设置）按钮。
    const inSettings = section === "settings" || section === "trash";
    this.account.setAttribute("aria-current", inSettings ? "page" : "false");
    const inOverflow = inSettings || SECTIONS.some(item => item.key === section && !item.short);
    this.mobileMenu.setAttribute("aria-current", inOverflow ? "page" : "false");
    let mounted = this.panes.get(key);
    if (previous !== mounted) {
      document.querySelectorAll<HTMLDialogElement>("dialog").forEach(dialog => { dialog.close(); dialog.remove(); });
      dismissMenu();
      document.querySelector(".menu")?.remove();
      if (previous) previous.target.hidden = true;
      if (previousSection === "settings" && previous) {
        previous.pane.dispose?.();
        previous.target.remove();
        this.panes.delete("settings");
      }
    }
    if (!mounted) {
      mounted = this.mountPane(section, id);
      this.panes.set(key, mounted);
    } else {
      mounted.target.hidden = false;
      // Returning to a retained module: keep its state, but catch up with changes made elsewhere meanwhile.
      if (previous !== mounted) { mounted.pane.resume?.(); mounted.pane.liveRefresh?.(); }
      if (id || section === "settings") mounted.pane.open?.(id ?? "");
    }
    this.current = mounted;
    this.clearHighlights();
    this.dock?.pageChanged();
    if (id && section !== "work" && section !== "knowledge" && section !== "execution") this.readSubject(id);
    this.padNavigation.routeChanged(!!id && section !== "settings");
    if (intent) mounted.pane.intent?.(intent);
  }

  private mountPane(section: Section, id?: string): MountedPane {
    const target = h("div", { class: `pane pane-${section}` });
    this.main.append(target);
    const client = this.session.client;
    const navigate: Navigate = (s, i, n) => this.go(s, i, n);
    const affected: Partial<Record<Section, readonly LiveSource[]>> = {
      work: ["tasks", "attention", "execution", "proposals", "jobAttention", "notices"],
      approvals: ["proposals", "tasks", "attention", "execution", "jobAttention", "notices"],
      execution: ["execution", "tasks", "attention", "jobAttention", "notices"],
      trash: ["tasks"],
    };
    const changed = (sources?: readonly LiveSource[]) => {
      const updates = sources ?? affected[section];
      if (updates?.length) this.changed(updates);
      if (this.section !== section) {
        if (document.querySelector("dialog[open]")) this.refreshAfterDialog = true;
        else {
          const pane = this.current?.pane;
          if (section === "personal" && pane instanceof OverviewPane) void pane.refreshPersonal(true);
          if (section === "assistant" && pane instanceof PersonalPane) pane.refreshAfterWrite();
          else if (updates?.length || section !== "personal") pane?.liveRefresh?.();
        }
      }
    };
    let pane: Pane;
    if (section === "overview") pane = new OverviewPane(target, client, this.session.hub, navigate, this.name, changed, this.live);
    else if (section === "settings") pane = new SettingsPane(target, this.session, this.name, () => void this.signOut(), () => this.leaveSettings(), sub => void this.go("settings", sub), id, this.gamepad, this.observations, this.setInterface);
    else if (section === "knowledge") return this.mountKnowledge(target, id);
    else if (section === "work") pane = new WorkPane(target, client, this.session.hub, this.workMode, id, navigate, changed,
      resetSharing => this.dock?.pageChanged(resetSharing), subject => this.readSubject(subject));
    else if (section === "execution") pane = new ExecutionPane(target, client, this.session.hub, id, navigate, changed, subject => this.readSubject(subject));
    else if (section === "assistant") pane = new AssistantPane(target, client, this.session.hub, navigate, id, changed);
    else if (section === "trash") pane = new TrashPane(target, client, navigate, changed);
    else if (section === "personal") pane = new PersonalPane(target, this.session.hub, (context, label) => this.dock.openPersonal(context, label), changed);
    else if (section === "inbox") pane = new InboxPane(target, client, navigate, changed);
    else pane = new ApprovalsPane(target, client, changed, navigate);
    return { target, pane };
  }

  private mountKnowledge(target: HTMLElement, initialId?: string): MountedPane {
    let id = initialId;
    let intent: string | undefined;
    let LoadedPane: typeof KnowledgePane | undefined;
    let disposed = false;
    const activate = () => {
      if (!LoadedPane || disposed || target.hidden) return;
      target.replaceChildren();
      const pane = new LoadedPane(target, this.session.client, id, () => this.dock?.pageChanged(),
        (s, i, n) => void this.go(s, i, n), subject => this.readSubject(subject));
      mounted.pane = pane;
      if (intent) pane.intent(intent);
    };
    const mounted: MountedPane = { target, pane: {
      open: next => { id = next; }, intent: next => { intent = next; },
      resume: activate, dispose: () => { disposed = true; },
    } };
    target.append(loading());
    void import("../panes/knowledge.ts").then(module => {
      LoadedPane = module.KnowledgePane;
      activate();
    }, () => {
      if (disposed) return;
      // The page can outlive a Hub upgrade. Leave other open panes and drafts intact.
      target.replaceChildren(failure(t("Could not load Knowledge. Reload the page to get the current version.")),
        h("button", { type: "button", class: "btn btn-small", onclick: () => location.reload() }, t("Reload page")));
    });
    return mounted;
  }

  /** 知识与工作页使用实际加载的对象，模块内切换不会更新工作台的路由缓存。 */
  private focusInput(): FocusInput {
    const { section, id } = this.parseHash(this.currentHash || "#overview");
    if (section === "personal") return { section };
    const selection = window.getSelection();
    const anchor = selection?.anchorNode;
    const privateSelection = selection?.rangeCount && [...this.main.querySelectorAll("[data-private-personal]")]
      .some(node => selection.getRangeAt(0).intersectsNode(node));
    const selected = !privateSelection && selection && !selection.isCollapsed && anchor && this.main.contains(anchor)
      ? selection.toString() : undefined;
    const usesPaneFocus = section === "knowledge" || section === "work";
    const ref = usesPaneFocus ? this.current?.pane.focus : undefined;
    const object = usesPaneFocus ? ref && { id: ref.id, label: ref.label, revision: ref.revision } : id ? { id } : undefined;
    return { section, ...object, ...(selected ? { selection: selected } : {}) };
  }

  /** 助手的跳转与高亮（ADR 0060 第 2、3 节）。人正在操作页面时不跳转，交给面板显示「带我过去」。 */
  private async applyAction(action: Extract<WorkbenchAction, { action: "navigate" | "highlight" }>, requestedAt?: number): Promise<"applied" | "deferred" | "stale"> {
    if (action.action === "navigate") {
      const active = document.activeElement;
      const editing = !!this.current?.pane.dirty || !!document.querySelector("dialog[open]") || (!!active && this.main.contains(active) &&
        (active.matches("input, textarea, select") || (active as HTMLElement).isContentEditable));
      const attentive = document.visibilityState === "visible" && document.hasFocus();
      if (!canNavigateNow({ now: Date.now(), lastActivity: this.lastActivity, requestedAt, editing, attentive })) return "deferred";
      const [section, id] = navigateRoute(action);
      await this.go(section, id);
      if (this.section !== section) return "deferred";
      if (id && (section === "work" || section === "knowledge")) {
        if (!await this.waitForObject(section, id)) return "stale";
      } else if (id && this.parseHash(this.currentHash).id !== id) return "stale";
      return "applied";
    }
    this.clearHighlights();
    const target = this.current?.target;
    let first: HTMLElement | undefined;
    const matched = new Set<string>();
    for (const ref of action.refs) {
      for (const element of target?.querySelectorAll<HTMLElement>(`[data-id="${CSS.escape(ref.id)}"]`) ?? []) {
        element.classList.add("assist-highlight");
        if (action.note) element.dataset.assistNote = action.note;
        first ??= element;
        matched.add(ref.id);
      }
    }
    first?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return action.refs.every(ref => matched.has(ref.id)) ? "applied" : "stale";
  }

  private waitForObject(section: Section, id: string): Promise<boolean> {
    const loaded = () => this.section === section && this.current?.pane.focus?.id === id;
    if (loaded()) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = (result: boolean) => { clearTimeout(timer); observer.disconnect(); resolve(result); };
      const observer = new MutationObserver(() => {
        if (loaded() || this.section !== section) done(loaded());
      });
      const timer = setTimeout(() => done(loaded()), 5000);
      observer.observe(this.main, { subtree: true, childList: true, attributes: true });
    });
  }

  private clearHighlights(): void {
    for (const element of this.main.querySelectorAll<HTMLElement>(".assist-highlight")) {
      element.classList.remove("assist-highlight");
      delete element.dataset.assistNote;
    }
  }

  /** 标记当前对象上已经看到的未读提醒。 */
  private readSubject(id: string): void {
    const ids = this.unread.get(id);
    if (ids?.length) {
      this.markNoticesRead(id, ids);
      return;
    }
    // A direct link can finish loading while the workbench's first notice request is pending.
    void this.live.currentNoticeRead?.then(result => {
      const notices = settled(result);
      if (notices) this.markNoticesRead(id, notices.filter(notice => unreadSubject(notice) === id).map(notice => notice.id));
    });
  }

  private markNoticesRead(subject: string, ids: string[]): void {
    const pending = ids.filter(id => !this.readingNotices.has(id));
    if (!pending.length) return;
    for (const id of pending) this.readingNotices.add(id);
    this.decorate();
    void this.session.client.readNotices(newRequestId("notice"), pending).then(() => {
      const remaining = this.unread.get(subject)?.filter(id => !pending.includes(id));
      if (remaining?.length) this.unread.set(subject, remaining);
      else this.unread.delete(subject);
      this.changed(["notices"]);
    }, () => { /* The unread entries remain available for the next interaction to retry. */ }).finally(() => {
      for (const id of pending) this.readingNotices.delete(id);
      this.decorate();
    });
  }

  private applyNotices(notices: Notice[]): void {
    this.unread = new Map();
    for (const notice of notices) {
      const subject = unreadSubject(notice);
      if (subject) this.unread.set(subject, [...this.unread.get(subject) ?? [], notice.id]);
    }
    this.decorate();
    void this.dock.refreshExplorations();
  }

  private async refreshCounts(): Promise<void> {
    const read = this.live.read();
    const update = <T>(promise: Promise<PromiseSettledResult<T>>, section: Section, count: (value: T) => number, attention = false) => {
      void promise.then(result => {
        if (this.current && this.live.isCurrent(read) && result.status === "fulfilled") this.setCount(section, count(result.value), attention);
      });
    };
    update(read.tasks, "work", tasks => tasks.filter(task => turnGroup(task) === "needs" || turnGroup(task) === "todo").length);
    update(read.execution, "execution", execution => execution.execution_count);
    update(read.sources.proposals, "approvals", proposals => proposals.length, true);
    const snapshot = await read.snapshot;
    if (!this.current || snapshot !== this.live.latest) return;
    this.applyCounts(snapshot);
  }

  private applyCounts(snapshot: LiveSnapshot): void {
    const tasks = settled(snapshot.tasks), proposals = settled(snapshot.proposals), execution = settled(snapshot.execution);
    const notices = settled(snapshot.notices);
    this.dock.notices(snapshot);
    if (notices) this.applyNotices(notices);
    if (tasks) this.setCount("work", tasks.filter(t => turnGroup(t) === "needs" || turnGroup(t) === "todo").length);
    this.setCount("inbox", undefined);
    if (proposals) this.setCount("approvals", proposals.length, true);
    if (execution) this.setCount("execution", execution.execution_count);
    // Only actionable decisions belong in the Today badge.
    const complete = [snapshot.execution, snapshot.attention, snapshot.proposals, snapshot.jobAttention]
      .every(result => result.status === "fulfilled");
    if (complete) this.setCount("overview", needsYouCount(snapshot), true);
  }

  private setCount(section: Section, value: number | undefined, attention = false): void {
    const el = this.counts.get(section);
    if (!el) return;
    el.textContent = value ? String(value) : "";
    el.classList.toggle("attention", attention && !!value);
  }

  private leaveSettings(): void {
    const [section, raw] = this.beforeSettings.slice(1).split(/\/(.*)/s);
    const known = SECTIONS.find(s => s.key === section)?.key ?? "overview";
    let id: string | undefined;
    try { id = raw ? decodeURIComponent(raw) : undefined; } catch { id = undefined; }
    this.go(known, id);
  }

  get dirty(): boolean { return [...this.panes.values()].some(({ pane }) => pane.dirty) || !!document.querySelector("dialog[data-dirty=true]"); }

  private async beforeLeave(): Promise<boolean> {
    const pane = this.current?.pane;
    if (!pane?.beforeLeave) return this.canLeave();
    return pane.beforeLeave();
  }

  /** Explicit sign-out: give every retained module a chance to finish autosaving, then drop this account's local drafts. */
  private async signOut(): Promise<void> {
    for (const { pane } of [...this.panes.values()]) if (pane.beforeLeave) await pane.beforeLeave(); else pane.canLeave?.();
    drafts().clear();
    this.logout();
  }

  canLeave(): boolean {
    return this.current?.pane.canLeave?.() ?? true;
  }

  private sectionLabel(section: Section): string {
    return section === "settings" ? t("Settings") : section === "trash" ? t("Recently deleted") : t(SECTIONS.find(s => s.key === section)?.label ?? "Today");
  }

  private parseHash(hash: string): { section: Section; id?: string } {
    const [section, raw] = hash.slice(1).split(/\/(.*)/s);
    const known: Section = section === "settings" || section === "trash" ? section : SECTIONS.find(s => s.key === section)?.key ?? "overview";
    try { return { section: known, ...(raw ? { id: decodeURIComponent(raw) } : {}) }; } catch { return { section: known }; }
  }

  /** 页面层的 B 回到最近访问的另一个模块；没有记录时回到 Today，在 Today 时不动（G1-6）。 */
  private backTarget(): { section: Section; id?: string; hash?: string } | undefined {
    const hash = [...this.visited].reverse().find(value => this.parseHash(value).section !== this.section);
    if (hash) return { ...this.parseHash(hash), hash };
    return this.section === "overview" ? undefined : { section: "overview" };
  }

  private goBack(): void {
    const target = this.backTarget();
    if (!target) return;
    if (target.hash) this.visited = this.visited.slice(0, this.visited.lastIndexOf(target.hash));
    this.returning = true;
    void this.go(target.section, target.id).finally(() => { this.returning = false; });
  }

  dispose(): void {
    dismissMenu();
    this.observations.close();
    this.dock.dispose();
    this.observer.disconnect();
    this.dock.launcher.remove();
    setSpeechService(undefined);
    this.unsubscribePadStatus();
    this.gamepad.dispose();
    this.padNavigation.dispose();
    this.disposeReferenceLinks();
    this.disposeResourceLinks();
    this.routeGeneration++;
    for (const { pane } of this.panes.values()) pane.dispose?.();
    this.panes.clear();
    this.current = undefined;
    this.palette.dispose();
    this.usage.dispose();
    clearInterval(this.liveTimer);
    window.removeEventListener("focus", this.refreshNow);
    window.removeEventListener("lumio-refresh", this.refreshNow);
    document.removeEventListener("visibilitychange", this.onVisible);
    document.removeEventListener("close", this.onDialogClose, true);
    window.removeEventListener("hashchange", this.onRoute);
    window.removeEventListener("keydown", this.onKey);
    window.removeEventListener("beforeunload", this.onUnload);
  }
}
