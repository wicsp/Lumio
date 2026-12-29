import { usePersonalApprovals } from "./personal-approvals.tsx";
import { prefersReducedMotion, useDeskGlide } from "./desk-glide.ts";
import { useInputHistory } from "./input-progress.tsx";
import { refreshTargets, useResource } from "./resources.ts";
import { CurrentDesk, deskColor } from "./current-desk.tsx";
import { Discussion } from "./discussion.tsx";
import {
  pendingReplies,
  pendingSpeech,
  speechKey,
  discussionMaxWidth,
  discussionWidth,
  type DiscussionView,
  type LiveAnswer,
  type ReplyChoice,
} from "./discussion-model.ts";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTopicActions } from "./topic-actions.tsx";
import { DeskActivityPopover, TopicDialog, TopicManageModal } from "./topic-panel.tsx";
import type { DeskState, DeskTopic, Notice, TopicCommand } from "@lumio/schema";
import {
  AlertCircle,
  Circle,
  FileText,
  Home,
  Inbox,
  Check,
  Layers,
  LayoutGrid,
  Search,
  Settings,
} from "lucide-react";
import type { Session } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { drafts } from "../drafts.ts";
import { topicTaskGroups } from "../execution-groups.ts";
import type { SetInterface } from "../frontend.ts";
import { t } from "../i18n.ts";
import { LiveData, settled, type LiveSnapshot, type LiveSource } from "../live-data.ts";
import { onTheme, resolvedTheme } from "../theme.ts";
import { turnGroup } from "../turn.ts";
import { needsYouCount, pendingNotices, visibleDecisions } from "../workbench-data.ts";
import { ContextInspectorModal } from "./context-inspector-modal.tsx";
import type { SnappedSelection, ViewportExcerpt } from "./fuzzy-selection.ts";
import { HomeSheet } from "./home-sheet.tsx";
import { NoteSheet } from "./note-sheet.tsx";
import {
  BringToDeskModal,
  CornerTrayPopover,
  DeskOverview,
  DeskQuickSettings,
  DeskSwitcherPopover,
} from "./overlays.tsx";
import type { EditMemoryEntry, SheetReorderProps } from "./pane-chrome.tsx";
import { active as readingActive, readingFeed } from "./reading-feed.ts";
import { studying, useResearch } from "./research.tsx";
import { RightSheetBody } from "./right-sheet.tsx";
import {
  addPrimaryPaper,
  buildDeskMaterials,
  computeVisibleIdsFromGeometry,
  insertPrimaryPaperAt,
  isTwoUp,
  loadPersistedDesks,
  materialLabel,
  materialPaper,
  materialResourceRef,
  MAX_PRIMARY_DOCS,
  nextMaterialId,
  paperKey,
  referencePrimaryInsertIndex,
  reorderPrimaryPapers,
  resolveFallbackVisibleIds,
  resolveStripMode,
  savePersistedDesks,
  type DeskDecision,
  type DeskMaterial,
  type DeskModel,
  type DeskReference,
  type PaperRef,
  type RightSheetPayload,
} from "./state.ts";
import { TaskSheet } from "./task-sheet.tsx";
import { DeskContents, DeskRail, useDeskWindow } from "./vertical-desk.tsx";
import { WhisperBar, type ComposerTargetOption } from "./whisper-bar.tsx";

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface StripMemory {
  scrollLeft: number;
  width: number;
  leftAnchorId?: string;
}

interface DragReorderState {
  matId: string;
  fromIdx: number;
  targetIdx: number;
  placement: "before" | "after";
}

export function PaperDeskApp({
  session,
  humans,
  signOut,
  setInterface,
  dirty,
}: {
  session: Session;
  humans: readonly string[];
  signOut(): void;
  setInterface: SetInterface;
  dirty: Set<string>;
}) {
  const theme = useSyncExternalStore(cb => onTheme(() => cb()), resolvedTheme, () => "light" as const);
  const live = useMemo(() => new LiveData(session.client, session.hub), [session]);
  const [snapshot, setSnapshot] = useState<LiveSnapshot>();
  const [noteRevision, setNoteRevision] = useState(0);
  const [revision, setRevision] = useState(0);
  const projectList = useResource("pd:projects", revision, async () => {
    const list = await session.client.workProjects();
    return list.filter(p => session.client.supportsTopics() || p.status !== "done");
  });
  const projects = projectList.data ?? [];
  const activeJobs = useResource("pd:active-jobs", revision, async () => {
    const [running, queued, assigned] = await Promise.all([session.client.jobs("running"), session.client.jobs("queued"), session.client.jobs("assigned")]);
    return [...new Map([...queued, ...assigned, ...running].map(job => [job.spec.id, job])).values()];
  });
  const jobs = activeJobs.data ?? [];

  const [chatOpen, setChatOpen] = useState(false);
  const readViewportWidth = () => Math.max(320, Math.round(document.documentElement.clientWidth || window.innerWidth));
  const [screen, setScreen] = useState(readViewportWidth);
  const [preferred, setPreferred] = useState(() => drafts().read<number>("discussion.width") ?? 410);
  const [view, setView] = useState<DiscussionView>("all");
  const [target, setTarget] = useState<ReplyChoice | undefined>(() => drafts().read<ReplyChoice>("discussion.target"));
  const [draftPrefix, setDraftPrefix] = useState<string>();
  const [unread, setUnread] = useState<Set<string>>(() => new Set());
  const arrived = useCallback((id: string) => setUnread(prev => (prev.has(id) ? prev : new Set([...prev, id]))), []);
  const read = useCallback(
    (id: string) =>
      setUnread(prev => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      }),
    [],
  );
  const rail = discussionWidth(screen, Number.isFinite(preferred) ? preferred : 410);
  const inset = chatOpen ? rail.inset : 0;
  const vw = Math.max(320, screen - inset);
  const twoUp = isTwoUp(vw);
  const narrowScreen = !twoUp;
  const [openAt, setOpenAt] = useState<string>();
  const closeDiscussion = () => {
    setChatOpen(false);
    setOpenAt(undefined);
    setCue("");
  };
  useEffect(() => {
    if (target) drafts().write("discussion.target", target);
    else drafts().remove("discussion.target");
  }, [target]);

  const hubKey = typeof location !== "undefined" ? location.origin : "local";
  const persisted = useMemo(() => loadPersistedDesks(hubKey), [hubKey]);
  const [topics, setTopics] = useState<DeskTopic[]>([]);
  const [topicDialog, setTopicDialog] = useState(false);
  const [topicManageOpen, setTopicManageOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [modern, setModern] = useState(false);
  const [deskPapers, setDeskPapers] = useState<Record<string, PaperRef[]>>(() => persisted.desks);
  const [activeDeskId, setActiveDeskId] = useState<string>(() => persisted.activeDeskId ?? "");
  const [rightRefs, setRightRefs] = useState<Record<string, DeskReference | undefined>>({});
  const [focusedByDesk, setFocusedByDesk] = useState<Record<string, string>>({});

  const [deskMenuOpen, setDeskMenuOpen] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cue, setCue] = useState("");
  const [conversationId, setConversationId] = useState<string>();
  const [liveChat, setLiveChat] = useState<LiveAnswer>();
  const [chatVersion, setChatVersion] = useState(0);
  const receipts = useInputHistory(session, chatVersion, liveChat?.input.request_id, trayOpen);
  const personal = usePersonalApprovals(session.hub, revision, trayOpen, receipts.refresh);
  const workVersion = JSON.stringify([chatVersion, jobs.filter(j => j.spec.source?.task).map(j => [j.spec.id, j.status])]);
  const research = useResearch(session, conversationId, workVersion, liveChat?.input.request_id, arrived);
  const seenKey = "discussion.work." + conversationId;
  const [seenJobs, setSeenJobs] = useState<string[]>([]);
  useEffect(() => {
    setSeenJobs(drafts().read<string[]>(seenKey) ?? []);
  }, [seenKey]);
  const pending = research.utterances ? [] : pendingReplies(research.work, seenJobs);
  const speech = pendingSpeech(research.utterances, seenJobs);
  const unseen = new Set([...unread, ...speech.map(speechKey)]);
  const dismissJob = useCallback(
    (job: string) => {
      const prior = drafts().read<string[]>(seenKey) ?? [];
      if (prior.includes(job)) return;
      const next = [job, ...prior].slice(0, 80);
      drafts().write(seenKey, next);
      setSeenJobs(next);
    },
    [seenKey],
  );

  const [selection, setSelection] = useState<SnappedSelection>();
  const [viewportExcerpt, setViewportExcerpt] = useState<ViewportExcerpt>();
  const [dragReorder, setDragReorder] = useState<DragReorderState | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const paneElsRef = useRef<Record<string, HTMLElement | null>>({});
  const scrollMemoryRef = useRef<Map<string, number>>(new Map());
  const editMemoryRef = useRef<Map<string, EditMemoryEntry>>(new Map());
  const stripMemoryRef = useRef<Map<string, StripMemory>>(new Map());
  const preserveScrollLeftRef = useRef<{ deskId: string; scrollLeft: number } | undefined>(undefined);
  const pendingScrollRef = useRef<{ deskId: string; alignId: string; smooth: boolean } | undefined>(undefined);
  const programmaticScrollUntilRef = useRef(0);
  const scrollRafRef = useRef<number | undefined>(undefined);
  const scrollSettleTimerRef = useRef<number | undefined>(undefined);
  const hubHydratedRef = useRef(false);
  const hubUpdatedRef = useRef<string | undefined>(undefined);
  const hubRevisionRef = useRef<number>(0);
  const skipNextHubSaveRef = useRef(false);
  const name = humans[0] ?? t("Me");

  const blockArrival = useRef(false);
  const openedProject = useRef(false);
  blockArrival.current =
    topicDialog ||
    topicManageOpen ||
    activityOpen ||
    overviewOpen ||
    cmdOpen ||
    trayOpen ||
    settingsOpen ||
    deskMenuOpen ||
    inspectorOpen;

  const receive = useCallback(
    (remote: DeskState, follow: boolean) => {
      if (session.signal.aborted || remote.revision < hubRevisionRef.current) return;
      if (remote.revision > hubRevisionRef.current) {
        hubRevisionRef.current = remote.revision;
        hubUpdatedRef.current = remote.updated;
        skipNextHubSaveRef.current = true;
        setTopics(remote.topics ?? []);
        setDeskPapers(remote.desks);
        const open = new Set(remote.topics?.filter(topic => !topic.archived).map(item => item.id));
        setActiveDeskId(old => (old.startsWith("desk_") && !open.has(old) ? "free" : old));
        setRightRefs(prev =>
          Object.fromEntries(Object.entries(prev).filter(([id]) => !id.startsWith("desk_") || open.has(id))),
        );
      }
      if (follow && remote.active_desk && !dirty.size) setActiveDeskId(remote.active_desk);
    },
    [session, dirty],
  );

  const refresh = useCallback(
    (sources?: readonly LiveSource[]) => {
      if (sources) live.invalidate(sources);
      const readSnap = live.read(sources ? 0 : 1500);
      const targets = refreshTargets(sources);
      if (targets.work) setRevision(v => v + 1);
      void readSnap.snapshot.then(value => {
        if (!session.signal.aborted && live.isCurrent(readSnap)) setSnapshot(value);
      });
      if (!targets.notes) return;
      setNoteRevision(v => v + 1);
      void session.client
        .deskState()
        .then(remote => {
          if (session.signal.aborted) return;
          const firstSync = !hubHydratedRef.current;
          hubHydratedRef.current = true;
          setModern(session.client.supportsTopics());
          if (remote.revision > hubRevisionRef.current) {
            const legacyLanding =
              firstSync &&
              !openedProject.current &&
              session.client.supportsTopics() &&
              remote.active_desk?.startsWith("prj_");
            receive(remote, firstSync && !openedProject.current && !legacyLanding);
            if (legacyLanding) setActiveDeskId("free");
          } else if (firstSync && remote.revision === 0 && Object.keys(deskPapers).length > 0) {
            void session.client
              .saveDeskState({
                ...(activeDeskId ? { active_desk: activeDeskId } : {}),
                desks: deskPapers,
                expected_revision: 0,
              })
              .then(saved => {
                hubRevisionRef.current = saved.revision;
                if (saved.updated) hubUpdatedRef.current = saved.updated;
              })
              .catch(() => {});
          }
        })
        .catch(() => {
          hubHydratedRef.current = true;
        });
    },
    [live, session, receive],
  );

  useEffect(() => {
    refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 15_000);
    const onResize = () => setScreen(readViewportWidth());
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", onResize);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      vv?.removeEventListener("resize", onResize);
    };
  }, [refresh]);

  useEffect(() => {
    document.title = t("{0} · Lumio", t("Paper desk"));
  }, []);

  // Only the unconfigured free desk needs a fallback list. Chat and task
  // polls must not invalidate search, current documents or reference panes.
  const fallback = useResource("pd:free-fallback", 0,
    () => session.client.search("", { limit: 4 }),
    !deskPapers.free && (!activeDeskId || activeDeskId === "free"));
  const recentNotes = useMemo<PaperRef[]>(() => (fallback.data?.hits ?? []).map(h =>
    ({kind:"note", id:h.note.id ?? h.note.path, title:h.note.title})), [fallback.data]);

  // Old projects remain accessible without populating the desk switcher when topics are enabled.
  const desks: DeskModel[] = useMemo(() => {
    const list: DeskModel[] = topics
      .filter(topic => !topic.archived)
      .map(topic => ({
        id: topic.id,
        topic,
        name: topic.title,
        primaryDocs: deskPapers[topic.id] ?? [],
      }));
    for (const project of projects) {
      if (modern && project.id !== activeDeskId) continue;
      const saved = deskPapers[project.id];
      const defaultHome: PaperRef[] = [{ kind: "home", id: project.id, title: `${project.title} · 主页` }];
      list.push({
        id: project.id,
        name: project.title,
        project,
        primaryDocs: saved !== undefined ? saved : defaultHome,
      });
    }
    const freeDocs = deskPapers["free"] ?? recentNotes.slice(0, 2);
    list.push({
      id: "free",
      name: "自由书桌",
      primaryDocs: freeDocs,
    });
    return list;
  }, [topics, modern, activeDeskId, projects, deskPapers, recentNotes]);

  const activeDeskIdx = Math.max(
    0,
    desks.findIndex(d => d.id === (activeDeskId || (modern ? "free" : desks[0]?.id))),
  );
  const activeDesk = desks[activeDeskIdx] ?? desks[0]!;
  const activeRightRef = rightRefs[activeDesk.id];
  const activeMaterials = useMemo(
    () => buildDeskMaterials(activeDesk.id, activeDesk.primaryDocs, activeRightRef),
    [activeDesk.id, activeDesk.primaryDocs, activeRightRef],
  );
  const stripMode = resolveStripMode(activeMaterials.length, vw);
  const materialsKey = activeMaterials.map(m => m.id).join("|");

  // Track which sheets are substantively visible inside the horizontal strip viewport.
  const savedAnchor = stripMemoryRef.current.get(activeDesk.id)?.leftAnchorId;
  const fallbackVisibleIds = useMemo(
    () => resolveFallbackVisibleIds(activeMaterials, stripMode, savedAnchor, focusedByDesk[activeDesk.id]),
    [activeMaterials, stripMode, savedAnchor, focusedByDesk, activeDesk.id],
  );
  const [measuredVisible, setMeasuredVisible] = useState<{ deskId: string; ids: string[] }>({
    deskId: activeDesk.id,
    ids: fallbackVisibleIds,
  });

  const validIdSet = useMemo(() => new Set(activeMaterials.map(m => m.id)), [activeMaterials]);
  const visibleIds = useMemo(() => {
    if (measuredVisible.deskId === activeDesk.id && measuredVisible.ids.length > 0) {
      const filtered = measuredVisible.ids.filter(id => validIdSet.has(id));
      if (filtered.length > 0) return filtered;
    }
    return fallbackVisibleIds;
  }, [measuredVisible, activeDesk.id, validIdSet, fallbackVisibleIds]);

  const focusedId = useMemo(() => {
    const raw = focusedByDesk[activeDesk.id];
    if (raw && validIdSet.has(raw) && visibleIds.includes(raw)) return raw;
    if (visibleIds[0] && validIdSet.has(visibleIds[0])) return visibleIds[0];
    if (raw && validIdSet.has(raw)) return raw;
    return activeMaterials[0]?.id;
  }, [focusedByDesk, activeDesk.id, validIdSet, visibleIds, activeMaterials]);

  // Persist desk papers to Hub & localStorage
  const saving = useRef<Promise<void> | undefined>(undefined);
  const pendingLayout = useRef<(() => Promise<void>) | undefined>(undefined);
  useEffect(() => {
    savePersistedDesks(hubKey, { version: 1, activeDeskId: activeDesk.id, desks: deskPapers });
    if (!hubHydratedRef.current || (activeDeskId.startsWith("prj_") && activeDeskId !== activeDesk.id)) return;
    if (skipNextHubSaveRef.current) {
      skipNextHubSaveRef.current = false;
      return;
    }
    const flush = async () => {
      if (saving.current) await saving.current;
      if (pendingLayout.current !== flush) return;
      pendingLayout.current = undefined;
      const write = session.client
        .saveDeskState({
          active_desk: activeDesk.id,
          desks: deskPapers,
          expected_revision: hubRevisionRef.current,
        })
        .then(saved => {
          if (saved.revision <= hubRevisionRef.current) return;
          hubRevisionRef.current = saved.revision;
          hubUpdatedRef.current = saved.updated;
        })
        .catch(async () => {
          receive(await session.client.deskState(), false);
        });
      saving.current = write;
      try {
        await write;
      } finally {
        saving.current = undefined;
      }
    };
    pendingLayout.current = flush;
    const timer = window.setTimeout(() => {
      void flush().catch(() => setCue("布局尚未同步"));
    }, 500);
    return () => {
      window.clearTimeout(timer);
      if (pendingLayout.current === flush) pendingLayout.current = undefined;
    };
  }, [hubKey, activeDesk.id, deskPapers, session, receive, activeDeskId]);

  // Lightweight live brief for the active desk so top-left activity badge updates silently.
  const tasks = (snapshot && settled(snapshot.tasks)) || [];
  const taskById = useMemo(() => new Map(tasks.map(item => [item.id, item])), [tasks]);
  const [briefReload, setBriefReload] = useState(0);
  const briefDeps = useMemo(
    () =>
      JSON.stringify([
        activeDesk.topic?.scope,
        activeDesk.topic?.watching,
        activeDesk.topic?.excluded,
        activeDesk.project?.revision,
        activeDesk.primaryDocs.map(p => p.id),
        tasks.map(item => [item.id, item.revision]),
        jobs.map(j => [j.spec.id, j.status]),
      ]),
    [activeDesk, tasks, jobs],
  );
  const briefRes = useResource(
    `pd:brief:${activeDesk.id}`,
    `${briefReload}:${briefDeps}`,
    () => session.client.deskBrief(activeDesk.id),
    true,
  );
  const brief = briefRes.data;

  const feed = readingFeed(session.client);
  const readingRows = useSyncExternalStore(feed.subscribe, feed.snapshot);
  useEffect(() => {
    const reconnect = () => {
      if (!document.hidden) void feed.refresh();
    };
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", reconnect);
    return () => {
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
    };
  }, [feed]);
  const deskReadingCount = useMemo(() => {
    const docIds = activeDesk.primaryDocs.map(p => p.id);
    return readingRows.filter(
      r => readingActive(r) && (r.desk === activeDesk.id || r.sources.some(s => docIds.includes(s))),
    ).length;
  }, [readingRows, activeDesk.id, activeDesk.primaryDocs]);

  const topicGroups = useMemo(() => activeDesk.topic
    ? topicTaskGroups(activeDesk.topic, taskById, jobs, brief?.signals) : undefined,
    [activeDesk.topic, taskById, jobs, brief]);
  const deskRunningCount = useMemo(() => {
    if (topicGroups) return topicGroups.running.length + deskReadingCount;
    if (activeDesk.project) {
      const liveJobs = jobs.filter(
        j =>
          (j.status === "running" || j.status === "queued") &&
          (j.project ?? taskById.get(j.spec.source?.task ?? "")?.project) === activeDesk.project!.id,
      ).length;
      return liveJobs + deskReadingCount;
    }
    return deskReadingCount;
  }, [activeDesk, topicGroups, taskById, jobs, deskReadingCount]);

  const runsUnavailable = activeJobs.error !== undefined || snapshot?.tasks.status === "rejected";
  const runsLoading = activeJobs.loading || !snapshot;
  const deskHasIssue = useMemo(() => {
    if (activeDesk.project) {
      return tasks.some(
        item => item.project === activeDesk.project!.id && item.outcome === "open" && turnGroup(item) === "needs",
      );
    }
    if (topicGroups) return topicGroups.needs.length > 0 || topicGroups.review.length > 0;
    return false;
  }, [activeDesk, tasks, topicGroups]);

  // ── Horizontal Strip Scroll Geometry & Position Memory ──
  const measureStripVisibility = useCallback((): string[] => {
    const stage = stageRef.current;
    if (!stage || stripMode === "empty") return [];
    if (stripMode === "single") {
      const only = activeMaterials[0]?.id;
      const next = only ? [only] : [];
      stripMemoryRef.current.set(activeDesk.id, {
        scrollLeft: 0,
        width: stage.clientWidth,
        leftAnchorId: only,
      });
      setMeasuredVisible(prev =>
        prev.deskId === activeDesk.id && arraysEqual(prev.ids, next) ? prev : { deskId: activeDesk.id, ids: next },
      );
      return next;
    }
    const stageRect = stage.getBoundingClientRect();
    if (stageRect.width <= 0) return [];
    const boxes = activeMaterials.flatMap(mat => {
      const el = paneElsRef.current[mat.id];
      if (!el) return [];
      const r = el.getBoundingClientRect();
      return [{ id: mat.id, left: r.left, right: r.right, width: r.width }];
    });
    const next = computeVisibleIdsFromGeometry(
      boxes,
      { left: stageRect.left, right: stageRect.right },
      stripMode === "two-up" ? 2 : 1,
    );
    stripMemoryRef.current.set(activeDesk.id, {
      scrollLeft: stage.scrollLeft,
      width: stage.clientWidth,
      leftAnchorId: next[0],
    });
    setMeasuredVisible(prev =>
      prev.deskId === activeDesk.id && arraysEqual(prev.ids, next) ? prev : { deskId: activeDesk.id, ids: next },
    );
    return next;
  }, [activeDesk.id, activeMaterials, stripMode]);

  const scrollStageToMaterial = useCallback(
    (matId: string, smooth: boolean) => {
      const stage = stageRef.current;
      const paneEl = paneElsRef.current[matId];
      if (!stage || !paneEl || stripMode === "empty" || stripMode === "single") return;
      const padLeft = parseFloat(window.getComputedStyle(stage).paddingLeft) || 0;
      const maxScroll = Math.max(0, stage.scrollWidth - stage.clientWidth);
      const targetLeft = Math.max(0, Math.min(maxScroll, paneEl.offsetLeft - padLeft));
      const useSmooth = smooth && !prefersReducedMotion();
      programmaticScrollUntilRef.current = performance.now() + (useSmooth ? 420 : 80);
      stage.scrollTo({ left: targetLeft, behavior: useSmooth ? "smooth" : "instant" });
    },
    [stripMode],
  );

  // Restore horizontal strip position on desk switch, resize, rotation, Discussion toggle, or promotion.
  const lastRestoreRef = useRef({
    deskId: "",
    vw: 0,
    mode: "",
  });

  useLayoutEffect(() => {
    const stage = stageRef.current;
    const prev = lastRestoreRef.current;
    lastRestoreRef.current = { deskId: activeDesk.id, vw, mode: stripMode };
    if (!stage || stripMode === "empty") return;

    const preserved = preserveScrollLeftRef.current;
    if (preserved && preserved.deskId === activeDesk.id) {
      preserveScrollLeftRef.current = undefined;
      const maxScroll = Math.max(0, stage.scrollWidth - stage.clientWidth);
      programmaticScrollUntilRef.current = performance.now() + 80;
      stage.scrollLeft = Math.max(0, Math.min(maxScroll, preserved.scrollLeft));
      measureStripVisibility();
      return;
    }

    const pendingScroll = pendingScrollRef.current;
    if (pendingScroll && pendingScroll.deskId === activeDesk.id) {
      pendingScrollRef.current = undefined;
      scrollStageToMaterial(pendingScroll.alignId, pendingScroll.smooth);
      if (!pendingScroll.smooth || prefersReducedMotion()) {
        measureStripVisibility();
      }
      return;
    }

    const deskChanged = prev.deskId !== activeDesk.id;
    const widthOrModeChanged = prev.vw !== vw || prev.mode !== stripMode;

    if (stripMode === "single") {
      measureStripVisibility();
      return;
    }

    if (deskChanged || widthOrModeChanged) {
      const saved = stripMemoryRef.current.get(activeDesk.id);
      if (deskChanged && saved && Math.abs(saved.width - stage.clientWidth) <= 2) {
        const maxScroll = Math.max(0, stage.scrollWidth - stage.clientWidth);
        programmaticScrollUntilRef.current = performance.now() + 80;
        stage.scrollLeft = Math.max(0, Math.min(maxScroll, saved.scrollLeft));
      } else if (stripMode === "one-up" && focusedId) {
        scrollStageToMaterial(focusedId, false);
      } else if (saved?.leftAnchorId && validIdSet.has(saved.leftAnchorId)) {
        scrollStageToMaterial(saved.leftAnchorId, false);
      } else if (focusedId && validIdSet.has(focusedId)) {
        scrollStageToMaterial(focusedId, false);
      }
    }
    measureStripVisibility();
  }, [activeDesk.id, vw, stripMode, materialsKey, validIdSet, focusedId, scrollStageToMaterial, measureStripVisibility]);

  // Keep strip aligned when stage width changes (e.g., Discussion rail dock/undock or resize)
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || stripMode === "empty" || stripMode === "single" || typeof ResizeObserver === "undefined") return;
    let lastW = stage.clientWidth;
    let raf: number | undefined;
    const ro = new ResizeObserver(() => {
      const nextW = stage.clientWidth;
      if (nextW <= 0 || Math.abs(nextW - lastW) <= 1) return;
      lastW = nextW;
      if (raf !== undefined) window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        raf = undefined;
        const saved = stripMemoryRef.current.get(activeDesk.id);
        const anchor = stripMode === "two-up" && saved?.leftAnchorId && validIdSet.has(saved.leftAnchorId) ? saved.leftAnchorId : focusedId;
        if (anchor && validIdSet.has(anchor)) {
          scrollStageToMaterial(anchor, false);
        }
        measureStripVisibility();
      });
    });
    ro.observe(stage);
    return () => {
      ro.disconnect();
      if (raf !== undefined) window.cancelAnimationFrame(raf);
    };
  }, [activeDesk.id, stripMode, validIdSet, focusedId, scrollStageToMaterial, measureStripVisibility]);

  useLayoutEffect(() => () => {
    if (scrollRafRef.current !== undefined) window.cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = undefined;
    window.clearTimeout(scrollSettleTimerRef.current);
  }, [activeDesk.id, materialsKey, stripMode]);

  // Some trackpads send distinct wheel bursts. Let native scrolling accumulate the
  // entire gesture before CSS snaps, without consuming deltas or picking a page.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || stripMode === "single") return;
    let timer: number | undefined;
    const restoreSnap = () => { delete stage.dataset.wheeling; };
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || (!event.shiftKey && Math.abs(event.deltaX) <= Math.abs(event.deltaY))) return;
      stage.dataset.wheeling = "true";
      programmaticScrollUntilRef.current = 0;
      window.clearTimeout(timer);
      timer = window.setTimeout(restoreSnap, 100);
    };
    stage.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      window.clearTimeout(timer);
      stage.removeEventListener("wheel", onWheel);
      restoreSnap();
    };
  }, [activeDesk.id, stripMode]);

  const handleStageScroll = useCallback(() => {
    if (scrollRafRef.current === undefined) {
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = undefined;
        measureStripVisibility();
        window.clearTimeout(scrollSettleTimerRef.current);
        scrollSettleTimerRef.current = window.setTimeout(() => {
          if (performance.now() < programmaticScrollUntilRef.current) return;
          const settledVis = measureStripVisibility();
          if (settledVis.length === 0) return;
          setFocusedByDesk(prev => {
            const cur = prev[activeDesk.id];
            if (cur && settledVis.includes(cur)) return prev;
            return { ...prev, [activeDesk.id]: settledVis[0]! };
          });
        }, 110);
      });
    }
  }, [activeDesk.id, measureStripVisibility]);

  const {
    rootRef, viewportRef, deskStackRef, glidePreview, scrubIdx, switchDeskByIndex,
    handleDeskPointerDown, handleDeskPointerMove, finishDeskTouch, suppressTopbarClickRef,
    handleRailScrubMove, handleRailScrubEnd,
  } = useDeskGlide(desks, activeDeskIdx, setActiveDeskId, blockArrival.current || (chatOpen && !rail.inset));

  // ── Topic & Paper Actions ──
  async function changeTopic(action: TopicCommand["action"]) {
    if (dirty.size && (action.op === "open" || action.op === "close" || action.op === "archive" || action.op === "home")) {
      throw Error(t("Save your edits first."));
    }
    await pendingLayout.current?.();
    await saving.current;
    try {
      const state = await session.client.topicCommand({
        request_id: newRequestId("topic"),
        expected_revision: hubRevisionRef.current,
        action,
      });
      receive(state, action.op === "open" || action.op === "close" || action.op === "archive");
      if (action.op === "home") {
        const homeKey = paperKey({ kind: "note", id: action.home });
        setFocusedByDesk(prev => ({ ...prev, [action.id]: homeKey }));
        pendingScrollRef.current = { deskId: action.id, alignId: homeKey, smooth: true };
      }
      setTopicDialog(false);
    } catch (error) {
      refresh();
      throw error;
    }
  }

  const topicActions = useTopicActions({
    client: session.client,
    conversation: conversationId,
    tasks,
    dirty,
    open: deskMenuOpen || topicManageOpen,
    change: async action => {
      await changeTopic(action);
      if (topicManageOpen) {
        setTopicManageOpen(false);
        if (action.op === "archive") setDeskMenuOpen(true);
      }
    },
  });

  const updatePaperTitle = useCallback((deskId: string, paper: PaperRef, nextTitle: string) => {
    setDeskPapers(prev => {
      const list = prev[deskId];
      if (!list) return prev;
      const key = paperKey(paper);
      if (!list.some(item => paperKey(item) === key && item.title !== nextTitle)) return prev;
      return { ...prev, [deskId]: list.map(item => (paperKey(item) === key ? { ...item, title: nextTitle } : item)) };
    });
  }, []);

  const focusAndReveal = useCallback(
    (deskId: string, matId: string, smooth = true) => {
      setFocusedByDesk(prev => (prev[deskId] === matId ? prev : { ...prev, [deskId]: matId }));
      if (deskId === activeDesk.id) {
        // Only scroll if the target is not already substantively visible on screen
        if (!visibleIds.includes(matId)) {
          scrollStageToMaterial(matId, smooth);
        }
      } else {
        pendingScrollRef.current = { deskId, alignId: matId, smooth };
      }
    },
    [activeDesk.id, visibleIds, scrollStageToMaterial],
  );

  const reorderPrimary = useCallback(
    (deskId: string, fromIdx: number, toIdx: number) => {
      const desk = desks.find(d => d.id === deskId);
      const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= base.length || toIdx >= base.length) return;
      const movedPaper = base[fromIdx]!;
      const movedKey = paperKey(movedPaper);
      setDeskPapers(prev => ({
        ...prev,
        [deskId]: reorderPrimaryPapers(prev[deskId] ?? base, fromIdx, toIdx),
      }));
      setFocusedByDesk(prev => ({ ...prev, [deskId]: movedKey }));
      if (deskId === activeDesk.id) {
        // Moving D to the left of B should reveal A D, not scroll past A.
        const previous = toIdx < fromIdx ? base[toIdx - 1] : undefined;
        const alignId = twoUp && previous ? paperKey(previous) : movedKey;
        pendingScrollRef.current = { deskId, alignId, smooth: false };
      }
    },
    [desks, deskPapers, activeDesk.id, twoUp],
  );

  const addPrimary = useCallback(
    (deskId: string, paper: PaperRef, options?: { focus?: boolean }) => {
      const desk = desks.find(d => d.id === deskId);
      const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const res = addPrimaryPaper(base, paper);
      if (res.full) {
        setCue(`每张桌子最多放 ${MAX_PRIMARY_DOCS} 篇主文档，请先点某篇纸张顶部的「收离桌面」腾出位置。`);
        return;
      }
      if (res.added) {
        setDeskPapers(prev => {
          const next = addPrimaryPaper(prev[deskId] ?? base, paper);
          return next.added ? { ...prev, [deskId]: next.list } : prev;
        });
      }
      const key = paperKey(paper);
      if (options?.focus !== false) {
        setFocusedByDesk(prev => ({ ...prev, [deskId]: key }));
        if (deskId === activeDesk.id) {
          pendingScrollRef.current = { deskId, alignId: key, smooth: true };
        }
      }
    },
    [desks, deskPapers, activeDesk.id],
  );

  const putAwayPrimary = useCallback(
    (deskId: string, paper: PaperRef) => {
      const key = paperKey(paper);
      const desk = desks.find(d => d.id === deskId);
      const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const removedIdx = base.findIndex(item => paperKey(item) === key);
      const remaining = base.filter(item => paperKey(item) !== key);
      const neighbor = remaining[Math.max(0, removedIdx - 1)] ?? remaining[0];
      const fallbackId = neighbor ? paperKey(neighbor) : rightRefs[deskId] ? "reference" : undefined;

      setDeskPapers(prev => {
        const cur = prev[deskId] ?? base;
        return { ...prev, [deskId]: cur.filter(item => paperKey(item) !== key) };
      });
      setFocusedByDesk(prev => {
        if (prev[deskId] !== key) return prev;
        if (fallbackId) return { ...prev, [deskId]: fallbackId };
        const next = { ...prev };
        delete next[deskId];
        return next;
      });
      scrollMemoryRef.current.delete(`${deskId}:${key}`);
      editMemoryRef.current.delete(`${deskId}:${key}`);
    },
    [desks, deskPapers, rightRefs],
  );

  const openRightSheet = useCallback(
    (deskId: string, payload: RightSheetPayload, options?: { focus?: boolean; afterId?: string }) => {
      const focusRef = options?.focus !== false;
      const desk = desks.find(d => d.id === deskId);
      const primaryDocs = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const curFocus = deskId === activeDesk.id ? focusedId : focusedByDesk[deskId];
      if (!focusRef && curFocus === "reference") return;

      const primaryIds = new Set(primaryDocs.map(paperKey));
      const existingAfter = rightRefs[deskId]?.afterId;
      const afterId =
        (options?.afterId && primaryIds.has(options.afterId) ? options.afterId : undefined) ??
        (curFocus && curFocus !== "reference" && primaryIds.has(curFocus) ? curFocus : undefined) ??
        (existingAfter && primaryIds.has(existingAfter) ? existingAfter : undefined) ??
        (primaryDocs[0] ? paperKey(primaryDocs[0]) : undefined);

      scrollMemoryRef.current.delete(`${deskId}:ref`);
      editMemoryRef.current.delete(`${deskId}:ref`);
      setRightRefs(prev => ({ ...prev, [deskId]: { payload, afterId } }));

      if (focusRef) {
        setFocusedByDesk(prev => ({ ...prev, [deskId]: "reference" }));
        if (deskId === activeDesk.id) {
          // On two-up wide screens, align the source sheet at left so source + reference sit side by side!
          const alignId = twoUp && afterId ? afterId : "reference";
          pendingScrollRef.current = { deskId, alignId, smooth: true };
        }
      } else if (deskId === activeDesk.id && twoUp && afterId) {
        // Silent assistant placement on wide screen: ensure source + reference pair is visible if source is focused
        if (curFocus === afterId) {
          pendingScrollRef.current = { deskId, alignId: afterId, smooth: true };
        }
      }
    },
    [desks, deskPapers, activeDesk.id, focusedId, focusedByDesk, rightRefs, twoUp],
  );

  const closeRightSheet = useCallback(
    (deskId: string) => {
      const entry = rightRefs[deskId];
      const desk = desks.find(d => d.id === deskId);
      const primaryDocs = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const fallbackId =
        (entry?.afterId && primaryDocs.some(p => paperKey(p) === entry.afterId) ? entry.afterId : undefined) ??
        (primaryDocs[0] ? paperKey(primaryDocs[0]) : undefined);

      setRightRefs(prev => ({ ...prev, [deskId]: undefined }));
      setFocusedByDesk(prev => {
        if (prev[deskId] !== "reference") return prev;
        if (fallbackId) return { ...prev, [deskId]: fallbackId };
        const next = { ...prev };
        delete next[deskId];
        return next;
      });
      scrollMemoryRef.current.delete(`${deskId}:ref`);
      editMemoryRef.current.delete(`${deskId}:ref`);
    },
    [rightRefs, desks, deskPapers],
  );

  const promoteRightSheet = useCallback(
    (deskId: string) => {
      const entry = rightRefs[deskId];
      if (!entry || entry.payload.kind !== "ref") return;
      const paper = entry.payload.paper;
      const desk = desks.find(d => d.id === deskId);
      const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const insertIdx = referencePrimaryInsertIndex(base, entry);
      const res = insertPrimaryPaperAt(base, paper, insertIdx);
      if (res.full) {
        setCue(`每张桌子最多放 ${MAX_PRIMARY_DOCS} 篇主文档，请先收离一篇后再转正。`);
        return;
      }
      const promotedKey = paperKey(paper);
      const prevScroll = scrollMemoryRef.current.get(`${deskId}:ref`);
      if (prevScroll !== undefined) {
        scrollMemoryRef.current.set(`${deskId}:${promotedKey}`, prevScroll);
        scrollMemoryRef.current.delete(`${deskId}:ref`);
      }
      const prevEdit = editMemoryRef.current.get(`${deskId}:ref`);
      if (prevEdit) {
        editMemoryRef.current.set(`${deskId}:${promotedKey}`, prevEdit);
        editMemoryRef.current.delete(`${deskId}:ref`);
      }

      if (res.added) {
        // Insert into the exact same strip slot and freeze horizontal scrollLeft -> zero jump!
        if (deskId === activeDesk.id && stageRef.current) {
          preserveScrollLeftRef.current = { deskId, scrollLeft: stageRef.current.scrollLeft };
        }
        setDeskPapers(prev => {
          const cur = prev[deskId] ?? base;
          const next = insertPrimaryPaperAt(cur, paper, referencePrimaryInsertIndex(cur, entry));
          return next.added ? { ...prev, [deskId]: next.list } : prev;
        });
      } else if (deskId === activeDesk.id) {
        // Already open elsewhere as a primary sheet -> smoothly scroll to it
        pendingScrollRef.current = { deskId, alignId: promotedKey, smooth: true };
      }

      setRightRefs(prev => ({ ...prev, [deskId]: undefined }));
      setFocusedByDesk(prev => ({ ...prev, [deskId]: promotedKey }));
    },
    [rightRefs, desks, deskPapers, activeDesk.id],
  );

  // ── Direct Drag-to-Reorder from Sheet Top Bar (supports auto-scroll across strip) ──
  const startSheetDrag = useCallback(
    (matId: string, fromIdx: number, startEvent: ReactPointerEvent<HTMLElement>) => {
      if (activeDesk.primaryDocs.length < 2) return;
      const pointerId = startEvent.pointerId;
      const captureEl = startEvent.currentTarget as HTMLElement | null;
      const startX = startEvent.clientX;
      const startY = startEvent.clientY;
      let engaged = false;
      let captured = false;
      let currentTargetIdx = fromIdx;
      let currentPlacement: "before" | "after" = "before";
      let lastClientX = startX;
      let edgeScrollRaf: number | undefined;

      const stopEdgeScroll = () => {
        if (edgeScrollRaf !== undefined) {
          window.cancelAnimationFrame(edgeScrollRaf);
          edgeScrollRaf = undefined;
        }
      };

      const computeDropTarget = (clientX: number) => {
        const primaries = activeDesk.primaryDocs;
        let bestIdx = fromIdx;
        let bestDist = Infinity;
        let placement: "before" | "after" = "before";
        for (let i = 0; i < primaries.length; i++) {
          const id = paperKey(primaries[i]!);
          const el = paneElsRef.current[id];
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          const mid = rect.left + rect.width / 2;
          const dist = Math.abs(clientX - mid);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
            placement = clientX < mid ? "before" : "after";
          }
        }
        return { targetIdx: bestIdx, placement };
      };

      const tickEdgeScroll = () => {
        edgeScrollRaf = undefined;
        const stage = stageRef.current;
        if (!stage || !engaged) return;
        const rect = stage.getBoundingClientRect();
        const edge = 68;
        let delta = 0;
        if (lastClientX < rect.left + edge) {
          delta = -Math.ceil(((rect.left + edge - lastClientX) / edge) * 14);
        } else if (lastClientX > rect.right - edge) {
          delta = Math.ceil(((lastClientX - (rect.right - edge)) / edge) * 14);
        }
        if (delta !== 0) {
          stage.scrollLeft += delta;
          const hit = computeDropTarget(lastClientX);
          if (hit.targetIdx !== currentTargetIdx || hit.placement !== currentPlacement) {
            currentTargetIdx = hit.targetIdx;
            currentPlacement = hit.placement;
            setDragReorder({ matId, fromIdx, targetIdx: currentTargetIdx, placement: currentPlacement });
          }
          edgeScrollRaf = window.requestAnimationFrame(tickEdgeScroll);
        }
      };

      const cleanup = () => {
        stopEdgeScroll();
        if (captured && captureEl?.hasPointerCapture?.(pointerId)) {
          try { captureEl.releasePointerCapture(pointerId); } catch { /* ignore */ }
        }
        captured = false;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey, true);
      };

      const onMove = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        lastClientX = e.clientX;
        if (!engaged) {
          if (Math.hypot(e.clientX - startX, e.clientY - startY) < 8) return;
          engaged = true;
          try {
            captureEl?.setPointerCapture?.(pointerId);
            captured = true;
          } catch { /* ignore */ }
          const hit = computeDropTarget(e.clientX);
          currentTargetIdx = hit.targetIdx;
          currentPlacement = hit.placement;
          setDragReorder({ matId, fromIdx, targetIdx: currentTargetIdx, placement: currentPlacement });
        } else {
          const hit = computeDropTarget(e.clientX);
          if (hit.targetIdx !== currentTargetIdx || hit.placement !== currentPlacement) {
            currentTargetIdx = hit.targetIdx;
            currentPlacement = hit.placement;
            setDragReorder({ matId, fromIdx, targetIdx: currentTargetIdx, placement: currentPlacement });
          }
        }
        if (edgeScrollRaf === undefined) {
          edgeScrollRaf = window.requestAnimationFrame(tickEdgeScroll);
        }
      };

      const onUp = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        cleanup();
        if (engaged) {
          let toIdx = currentTargetIdx;
          if (currentPlacement === "after" && currentTargetIdx < fromIdx) toIdx = currentTargetIdx + 1;
          else if (currentPlacement === "before" && currentTargetIdx > fromIdx) toIdx = currentTargetIdx - 1;
          setDragReorder(null);
          if (toIdx !== fromIdx) {
            reorderPrimary(activeDesk.id, fromIdx, toIdx);
          }
        }
      };

      const onCancel = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        cleanup();
        if (engaged) setDragReorder(null);
      };

      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        cleanup();
        setDragReorder(null);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKey, true);
    },
    [activeDesk.id, activeDesk.primaryDocs, reorderPrimary],
  );

  function showJob(jobId: string, title?: string) {
    dismissJob(jobId);
    if (!rail.inset) closeDiscussion();
    openRightSheet(activeDesk.id, { kind: "job", jobId, title });
  }

  const openHomeForDesk = useMemo(() => {
    if (activeDesk.topic) {
      return () => {
        addPrimary(activeDesk.id, { kind: "note", id: activeDesk.topic!.home });
      };
    }
    if (activeDesk.project) {
      return () => {
        addPrimary(activeDesk.id, {
          kind: "home",
          id: activeDesk.project!.id,
          title: `${activeDesk.name} · 主页`,
        });
      };
    }
    return undefined;
  }, [activeDesk, addPrimary]);

  // Keyboard shortcuts: ⌘K, Esc, Option+Up/Down, Alt+W, [ / ], Option+[ / Option+] (reorder)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCmdOpen(v => !v);
        setDeskMenuOpen(false);
        setActivityOpen(false);
        setTrayOpen(false);
        setSettingsOpen(false);
        return;
      }
      const targetEl = event.target as HTMLElement | null;
      const inEditable = Boolean(
        targetEl && (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.isContentEditable),
      );
      if (event.key === "Escape") {
        if (cmdOpen) { setCmdOpen(false); return; }
        if (topicManageOpen) { setTopicManageOpen(false); return; }
        if (deskMenuOpen) { setDeskMenuOpen(false); return; }
        if (activityOpen) { setActivityOpen(false); return; }
        if (trayOpen) { setTrayOpen(false); return; }
        if (inspectorOpen) { setInspectorOpen(false); return; }
        if (settingsOpen) { setSettingsOpen(false); return; }
        if (chatOpen) { closeDiscussion(); return; }
        if (overviewOpen) { setOverviewOpen(false); return; }
        if (!inEditable) setOverviewOpen(true);
        return;
      }
      if (inEditable) return;
      if (event.altKey && !event.shiftKey && event.key === "ArrowDown") {
        event.preventDefault();
        if (desks.length > 1) switchDeskByIndex((activeDeskIdx + 1) % desks.length, true);
        return;
      }
      if (event.altKey && !event.shiftKey && event.key === "ArrowUp") {
        event.preventDefault();
        if (desks.length > 1) switchDeskByIndex((activeDeskIdx - 1 + desks.length) % desks.length, true);
        return;
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && (event.code === "KeyW" || event.key.toLowerCase() === "w")) {
        event.preventDefault();
        if (focusedId === "reference" && rightRefs[activeDesk.id]) {
          closeRightSheet(activeDesk.id);
        } else {
          const focusedMat = activeMaterials.find(m => m.id === focusedId);
          if (focusedMat?.kind === "primary") {
            putAwayPrimary(activeDesk.id, focusedMat.paper);
          } else if (rightRefs[activeDesk.id]) {
            closeRightSheet(activeDesk.id);
          }
        }
        return;
      }
      // Keyboard reorder (no drag needed): Alt+[ / Alt+] or Alt+Shift+ArrowLeft / ArrowRight
      if (
        event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        (event.code === "BracketLeft" ||
          event.code === "BracketRight" ||
          (event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")))
      ) {
        const focusedMat = activeMaterials.find(m => m.id === focusedId);
        if (focusedMat?.kind === "primary" && activeDesk.primaryDocs.length >= 2) {
          event.preventDefault();
          const dir = event.code === "BracketRight" || event.key === "ArrowRight" ? 1 : -1;
          const nextIdx = focusedMat.index + dir;
          if (nextIdx >= 0 && nextIdx < activeDesk.primaryDocs.length) {
            reorderPrimary(activeDesk.id, focusedMat.index, nextIdx);
          }
        }
        return;
      }
      // Navigate along the horizontal paper strip: [ and ]
      if (!event.altKey && !event.metaKey && !event.ctrlKey && (event.key === "[" || event.key === "]")) {
        if (activeMaterials.length < 2) return;
        event.preventDefault();
        const dir: -1 | 1 = event.key === "]" ? 1 : -1;
        const nextId = nextMaterialId(activeMaterials, focusedId, dir);
        if (nextId) {
          setFocusedByDesk(prev => ({ ...prev, [activeDesk.id]: nextId }));
          if (!visibleIds.includes(nextId)) {
            if (stripMode === "two-up" && dir === 1) {
              // Moving right past the visible pair: align previous sheet on left so [prev, next] stay paired!
              const nextIdx = activeMaterials.findIndex(m => m.id === nextId);
              const leftPartner = activeMaterials[Math.max(0, nextIdx - 1)];
              scrollStageToMaterial(leftPartner ? leftPartner.id : nextId, true);
            } else {
              scrollStageToMaterial(nextId, true);
            }
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    chatOpen,
    inspectorOpen,
    cmdOpen,
    topicManageOpen,
    deskMenuOpen,
    activityOpen,
    trayOpen,
    settingsOpen,
    overviewOpen,
    desks,
    activeDeskIdx,
    activeDesk,
    activeMaterials,
    focusedId,
    visibleIds,
    stripMode,
    rightRefs,
    switchDeskByIndex,
    closeRightSheet,
    putAwayPrimary,
    reorderPrimary,
    scrollStageToMaterial,
  ]);

  // Global decisions & notices for Corner Tray (桌角管全局)
  const visible = snapshot && visibleDecisions(snapshot, tasks);
  const decisions: DeskDecision[] = [
    ...(visible?.approvals ?? []).map(item => ({ type: "proposal", item }) satisfies DeskDecision),
    ...(visible?.rounds ?? []).map(
      item =>
        ({
          type: "round",
          item,
          taskTitle: tasks.find(task => task.id === item.task)?.title,
        }) satisfies DeskDecision,
    ),
    ...(visible?.liveRequests ?? []).map(
      item =>
        ({
          type: "live",
          item,
          taskTitle: tasks.find(task => task.id === item.task)?.title,
        }) satisfies DeskDecision,
    ),
  ];
  const notices = pendingNotices((snapshot && settled(snapshot.notices)) || []);
  const cornerCount = (snapshot ? needsYouCount(snapshot) : 0) + notices.length + personal.pending.length;
  const needsDecision = decisions.length + personal.pending.length > 0;
  const globalRunningCount = useMemo(
    () => jobs.filter(j => j.status === "running" || j.status === "queued").length,
    [jobs],
  );

  // Context rules: focused visible sheet is primary context; ONLY the currently visible neighbor
  // is sent as related material. Offscreen sheets never enter context.
  const focusedMat = activeMaterials.find(m => m.id === focusedId);
  const companionId = visibleIds.find(id => id !== focusedId);
  const companionMat = companionId ? activeMaterials.find(m => m.id === companionId) : undefined;
  const assistantFocus =
    materialResourceRef(focusedMat, activeDesk.project) ?? materialResourceRef(companionMat, activeDesk.project);
  const companionPaper = materialPaper(companionMat);
  const relatedPaper = companionPaper && companionPaper.id !== assistantFocus?.id ? companionPaper : undefined;

  const targetOptions: ComposerTargetOption[] = useMemo(() => {
    const opts: ComposerTargetOption[] = [];
    const visMats = visibleIds
      .map(id => activeMaterials.find(m => m.id === id))
      .filter((m): m is DeskMaterial => Boolean(m));

    if (visMats.length >= 2) {
      const [leftMat, rightMat] = [visMats[0]!, visMats[1]!];
      const leftPaper = materialPaper(leftMat);
      const rightPaper = materialPaper(rightMat);
      const leftFocus = materialResourceRef(leftMat, activeDesk.project);
      const rightFocus = materialResourceRef(rightMat, activeDesk.project);
      opts.push({
        id: leftMat.id,
        label: materialLabel(leftMat),
        side: "left",
        isReference: leftMat.kind === "reference",
        focus: leftFocus,
        related: rightPaper && rightPaper.id !== leftFocus?.id ? rightPaper : undefined,
      });
      opts.push({
        id: rightMat.id,
        label: materialLabel(rightMat),
        side: "right",
        isReference: rightMat.kind === "reference",
        focus: rightFocus,
        related: leftPaper && leftPaper.id !== rightFocus?.id ? leftPaper : undefined,
      });
    } else if (visMats[0]) {
      const only = visMats[0];
      opts.push({
        id: only.id,
        label: materialLabel(only),
        isReference: only.kind === "reference",
        focus: materialResourceRef(only, activeDesk.project),
      });
    }
    opts.push({
      id: "desk",
      label: opts.length > 0 ? `${activeDesk.name} · 整张书桌` : activeDesk.name,
      focus: activeDesk.project
        ? { module: "work", id: activeDesk.project.id, label: activeDesk.project.title }
        : undefined,
    });
    return opts;
  }, [visibleIds, activeMaterials, activeDesk]);

  const activePrimaryPaper =
    focusedMat?.kind === "primary"
      ? focusedMat.paper
      : companionMat?.kind === "primary"
        ? companionMat.paper
        : activeDesk.primaryDocs[0];

  useLayoutEffect(() => {
    setSelection(undefined);
    setViewportExcerpt(undefined);
  }, [activeDesk.id]);

  useEffect(() => {
    setSelection(prev => (prev?.docId === assistantFocus?.id ? prev : undefined));
    setViewportExcerpt(prev => (prev?.docId === assistantFocus?.id ? prev : undefined));
  }, [assistantFocus?.id]);

  const setDirtyKey = useCallback(
    (key: string, value: boolean) => {
      if (value) dirty.add(key);
      else dirty.delete(key);
    },
    [dirty],
  );

  function handleOpenNotice(notice: Notice) {
    void session.client
      .readNotices(newRequestId("notice"), [notice.id])
      .then(() => refresh(["notices"]))
      .catch(() => {});
    const sub = notice.subject;
    if (sub?.module === "knowledge" && sub.id) {
      openRightSheet(activeDesk.id, { kind: "ref", paper: { kind: "note", id: sub.id }, sourceTitle: "桌角提醒" });
    } else if (sub?.module === "work" && sub.id?.startsWith("task_")) {
      openRightSheet(activeDesk.id, { kind: "ref", paper: { kind: "task", id: sub.id }, sourceTitle: "桌角提醒" });
    }
  }

  function handleSignOut() {
    if (dirty.size && !window.confirm(t("Sign out?"))) return;
    drafts().clear();
    signOut();
  }

  function buildReorderProps(activeDesk: DeskModel, mat: Extract<DeskMaterial, { kind: "primary" }>): SheetReorderProps | undefined {
    const total = activeDesk.primaryDocs.length;
    if (total < 2) return undefined;
    return {
      index: mat.index,
      total,
      onMove: toIdx => reorderPrimary(activeDesk.id, mat.index, toIdx),
      onStartDrag: e => startSheetDrag(mat.id, mat.index, e),
    };
  }

  function renderMaterialBody(activeDesk: DeskModel, warm: boolean, mat: DeskMaterial, isFocused: boolean, isVisible: boolean) {
    if (mat.kind === "reference") {
      const payload = mat.payload;
      return (
        <RightSheetBody
          taskById={snapshot && taskById}
          topics={topics}
          sendingTopic={activeDesk.topic}
          payload={payload}
          isFocused={isFocused}
          isVisible={isVisible}
          scrollKey={mat.key}
          scrollMemory={scrollMemoryRef.current}
          onResolveReference={paper => {
            if (payload.kind !== "ref") return;
            setRightRefs(prev =>
              prev[activeDesk.id]?.payload === payload
                ? { ...prev, [activeDesk.id]: { ...prev[activeDesk.id]!, payload: { ...payload, paper } } }
                : prev,
            );
          }}
          onSelectContext={sel => {
            setFocusedByDesk(prev => (prev[activeDesk.id] === "reference" ? prev : { ...prev, [activeDesk.id]: "reference" }));
            setSelection(sel);
          }}
          onViewportContext={vp => {
            if (isFocused) {
              setViewportExcerpt(prev => (prev?.docId === vp.docId && prev.excerpt === vp.excerpt ? prev : vp));
            }
          }}
          session={session}
          revision={payload.kind === "ref" ? noteRevision : revision}
          onPullRef={(paper, src) =>
            openRightSheet(activeDesk.id, { kind: "ref", paper, sourceTitle: src }, { afterId: mat.afterId })
          }
          onPromote={() => promoteRightSheet(activeDesk.id)}
          onClose={() => closeRightSheet(activeDesk.id)}
          onRefresh={() => refresh()}
          onSpeak={setCue}
        />
      );
    }

    const paper = mat.paper;
    const reorder = buildReorderProps(activeDesk, mat);
    if (paper.kind === "home" && activeDesk.project) {
      return (
        <HomeSheet
          project={activeDesk.project}
          tasks={tasks}
          session={session}
          isVisible={isVisible}
          scrollKey={mat.key}
          scrollMemory={scrollMemoryRef.current}
          reorder={reorder}
          canPutAway
          onPullRef={(refPaper, src) =>
            openRightSheet(activeDesk.id, { kind: "ref", paper: refPaper, sourceTitle: src }, { afterId: mat.id })
          }
          onOpenCmd={() => setCmdOpen(true)}
          onPutAway={() => putAwayPrimary(activeDesk.id, paper)}
          onRefresh={() => refresh(["tasks", "attention", "notices"])}
          onSpeak={setCue}
        />
      );
    }
    if (paper.kind === "note") {
      return (
        <NoteSheet
          id={paper.id}
          warm={warm}
          session={session}
          revision={warm ? 0 : noteRevision}
          isFocused={isFocused}
          isVisible={isVisible}
          scrollKey={mat.key}
          scrollMemory={scrollMemoryRef.current}
          editMemory={editMemoryRef.current}
          reorder={reorder}
          canPutAway
          onTitleResolved={title => updatePaperTitle(activeDesk.id, paper, title)}
          onPullRef={(refPaper, src) =>
            openRightSheet(activeDesk.id, { kind: "ref", paper: refPaper, sourceTitle: src }, { afterId: mat.id })
          }
          onSelectContext={sel => {
            setFocusedByDesk(prev => (prev[activeDesk.id] === mat.id ? prev : { ...prev, [activeDesk.id]: mat.id }));
            setSelection(sel);
          }}
          onViewportContext={vp => {
            if (isFocused) {
              setViewportExcerpt(prev => (prev?.docId === vp.docId && prev.excerpt === vp.excerpt ? prev : vp));
            }
          }}
          onPutAway={() => putAwayPrimary(activeDesk.id, paper)}
          onDirty={value => setDirtyKey(mat.key, value)}
          onRefresh={() => refresh()}
          onSpeak={setCue}
        />
      );
    }
    return (
      <TaskSheet
        topics={topics}
        sendingTopic={activeDesk.topic}
        id={paper.id}
        session={session}
        revision={revision}
        isVisible={isVisible}
        scrollKey={mat.key}
        scrollMemory={scrollMemoryRef.current}
        reorder={reorder}
        canPutAway
        onTitleResolved={title => updatePaperTitle(activeDesk.id, paper, title)}
        onPullRef={(refPaper, src) =>
          openRightSheet(activeDesk.id, { kind: "ref", paper: refPaper, sourceTitle: src }, { afterId: mat.id })
        }
        onPutAway={() => putAwayPrimary(activeDesk.id, paper)}
        onRefresh={() => refresh(["tasks", "attention", "notices"])}
        onSpeak={setCue}
      />
    );
  }

  function renderDesk(activeDesk: DeskModel, active: boolean, warm: boolean) {
    const materials = active ? activeMaterials : buildDeskMaterials(activeDesk.id, activeDesk.primaryDocs, rightRefs[activeDesk.id]);
    const mode = resolveStripMode(materials.length, vw);
    return mode === "empty" ? (
      <div className="pd-empty-desk">
        <div className="pd-empty-desk-inner">
          <h1 className="pd-sheet-title">{activeDesk.name}</h1>
          {(activeDesk.topic?.scope || activeDesk.project?.goal) && (
            <p className="text-[13.5px] leading-relaxed text-[var(--pd-ink-3)] line-clamp-2">
              {activeDesk.topic?.scope || activeDesk.project?.goal}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button type="button" onClick={() => setCmdOpen(true)} className="pd-btn pd-btn-primary">
              <Search size={14} strokeWidth={1.6} />
              <span>拿资料上桌</span>
            </button>
            {active && openHomeForDesk && (
              <button type="button" onClick={openHomeForDesk} className="pd-btn">
                {activeDesk.topic ? <FileText size={14} strokeWidth={1.6} /> : <Home size={14} strokeWidth={1.6} />}
                <span>{activeDesk.topic ? "打开首页" : "打开项目主页"}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    ) : (
      /* Modeless Continuous Horizontal Paper Strip (native overflow-x auto + scroll-snap) */
      <div
        ref={active ? stageRef : undefined}
        className="pd-stage"
        data-layout={mode}
        data-count={materials.length}
        onPointerDownCapture={() => {
          programmaticScrollUntilRef.current = 0;
          window.clearTimeout(scrollSettleTimerRef.current);
        }}
        onScroll={active ? handleStageScroll : undefined}
      >
        {materials.map((mat, index) => {
          const isVisible = active && visibleIds.includes(mat.id);
          const isFocused = active && focusedId === mat.id;
          const refKindCls =
            mat.kind === "reference"
              ? mat.payload.kind === "approval"
                ? "reference kind-approval"
                : mat.payload.kind === "job"
                  ? "reference kind-job"
                  : "reference"
              : "";
          const isDragging = active && dragReorder?.matId === mat.id;
          const dropSide =
            active && dragReorder &&
            mat.kind === "primary" &&
            dragReorder.matId !== mat.id &&
            dragReorder.targetIdx === mat.index
              ? dragReorder.placement
              : undefined;

          return (
            <article
              key={mat.key}
              ref={active ? el => { paneElsRef.current[mat.id] = el; } : undefined}
              data-mat-id={mat.id}
              data-peeking={!isVisible || undefined}
              data-pane-side={mode === "single" ? "single" : "strip"}
              data-pd-pane-active={isFocused && isVisible ? "true" : undefined}
              data-drop-indicator={dropSide}
              onPointerDownCapture={() => {
                if (focusedByDesk[activeDesk.id] !== mat.id) {
                  setFocusedByDesk(prev => ({ ...prev, [activeDesk.id]: mat.id }));
                }
              }}
              onClick={() => {
                // Clicking/tapping a peeking adjacent sheet smoothly glides it fully into view
                if (!isVisible && mode !== "single") {
                  scrollStageToMaterial(mat.id, true);
                }
              }}
              className={`pd-pane ${refKindCls} ${isFocused ? "active" : ""} ${isDragging ? "is-dragging" : ""}`}
            >
              {warm && (index >= (twoUp ? 2 : 1) || mat.kind !== "primary" || mat.paper.kind !== "note")
                ? null
                : renderMaterialBody(activeDesk, warm, mat, isFocused, isVisible)}
            </article>
          );
        })}
      </div>
    );
  }

  const rows = useDeskWindow(desks, activeDeskIdx, glidePreview);

  return (
    <div
      ref={rootRef}
      className={`pd-root pd-workbench h-full w-full overflow-hidden ${dragReorder ? "is-reordering" : ""}`}
      data-discussion={chatOpen ? (inset ? "dock" : "overlay") : undefined}
      data-single-pane={narrowScreen ? "true" : undefined}
      data-has-rail={desks.length > 1 ? "true" : undefined}
      style={
        {
          "--discussion-inset": inset + "px",
          "--discussion-width": rail.width + "px",
          "--current-desk-color": deskColor(activeDesk.id),
        } as CSSProperties
      }
      onClick={e => {
        if (!selection || e.detail > 1) return;
        const el = e.target as HTMLElement | null;
        if (el?.closest(".pd-whisper-wrap")) return;
        const text = window.getSelection()?.toString().trim() ?? "";
        if (!text) setSelection(undefined);
      }}
    >
      {topicDialog && (
        <TopicDialog
          current={activePrimaryPaper}
          projects={projects}
          tasks={tasks}
          session={session}
          change={changeTopic}
          dismiss={() => setTopicDialog(false)}
          legacy={id => {
            setTopicDialog(false);
            setActiveDeskId(id);
          }}
        />
      )}

      {/* Global Top Bar (also supports touch vertical drag to glide between desks) */}
      <header
        className="pd-topbar pd-top-center"
        onPointerDown={handleDeskPointerDown}
        onPointerMove={handleDeskPointerMove}
        onPointerUp={e => finishDeskTouch(e, false)}
        onPointerCancel={e => finishDeskTouch(e, true)}
        onClickCapture={e => {
          if (suppressTopbarClickRef.current && e.detail !== 0) {
            suppressTopbarClickRef.current = false;
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        <div className="pd-topbar-left">
          <img src="/assets/icon.svg" alt="" aria-hidden="true" className="pd-brand-dot" />
          <CurrentDesk
            desk={activeDesk}
            expanded={deskMenuOpen}
            showMenuHint
            onClick={() => {
              setDeskMenuOpen(v => !v);
              setActivityOpen(false);
              setTrayOpen(false);
              setSettingsOpen(false);
            }}
          />
          {/* Independent Desk Activity / Status Entry */}
          <button
            type="button"
            aria-label={
              deskRunningCount > 0
                ? `本桌动态 · ${deskRunningCount} 个任务运行中`
                : deskHasIssue
                  ? "本桌动态 · 有异常或待处理"
                  : "本桌动态"
            }
            aria-expanded={activityOpen}
            title={
              deskRunningCount > 0
                ? `${activeDesk.name}：${deskRunningCount} 项运行中`
                : deskHasIssue
                  ? `${activeDesk.name}：有待处理或状态异常`
                  : `${activeDesk.name}：关注范围与动态`
            }
            onClick={() => {
              setActivityOpen(v => !v);
              setDeskMenuOpen(false);
              setTrayOpen(false);
              setSettingsOpen(false);
            }}
            className={`pd-desk-status-btn ${activityOpen ? "is-active" : ""} ${
              deskRunningCount > 0 ? "is-running" : deskHasIssue ? "is-issue" : "is-idle"
            }`}
          >
            {deskRunningCount > 0 ? (
              <>
                <span className="pd-status-dot is-sage animate-pulse" />
                <span className="pd-mono text-[11.5px] font-semibold">{deskRunningCount}</span>
                {deskHasIssue && <span className="pd-status-dot is-crimson" />}
              </>
            ) : deskHasIssue ? (
              <AlertCircle size={14} strokeWidth={1.8} className="text-[var(--pd-crimson)]" />
            ) : (
              <Circle size={14} strokeWidth={1.6} />
            )}
          </button>
        </div>

        <div className="pd-topbar-center">
          <button
            type="button"
            onClick={() => {
              setCmdOpen(true);
              setDeskMenuOpen(false);
              setActivityOpen(false);
              setTrayOpen(false);
              setSettingsOpen(false);
            }}
            className="pd-cmd-trigger"
          >
            <Search size={14} strokeWidth={1.6} className="shrink-0" />
            <span className="pd-cmd-trigger-text">拿上桌</span>
            <kbd className="pd-kbd">⌘K</kbd>
          </button>
        </div>

        <div className="pd-topbar-right">
          <button
            type="button"
            aria-label="拿上桌"
            onClick={() => {
              setCmdOpen(true);
              setDeskMenuOpen(false);
              setActivityOpen(false);
              setTrayOpen(false);
              setSettingsOpen(false);
            }}
            className="pd-hud-pill pd-hud-search-compact"
          >
            <Search size={15} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            title={overviewOpen ? "返回桌面 (Esc)" : "鸟瞰全部书桌 (Esc)"}
            onClick={() => {
              setOverviewOpen(v => !v);
              setDeskMenuOpen(false);
              setActivityOpen(false);
              setTrayOpen(false);
              setSettingsOpen(false);
            }}
            className={`pd-hud-pill pd-hud-overview ${overviewOpen ? "is-active" : "pd-hud-secondary"}`}
          >
            <LayoutGrid size={15} strokeWidth={1.6} />
            <span>{overviewOpen ? "返回桌面" : "鸟瞰"}</span>
          </button>
          <button
            type="button"
            aria-expanded={trayOpen}
            aria-label="桌角"
            onClick={() => {
              setTrayOpen(v => !v);
              setDeskMenuOpen(false);
              setActivityOpen(false);
              setSettingsOpen(false);
            }}
            className={`pd-hud-pill ${trayOpen ? "is-active" : ""}`}
          >
            <span className="relative inline-flex items-center">
              {receipts.saved ? <Check size={15} className="text-[var(--pd-sage)]" /> : <Inbox size={15} strokeWidth={1.6} />}
              {(cornerCount > 0 || globalRunningCount > 0 || receipts.issues.length > 0) && (
                <span
                  className={`absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full ${
                    globalRunningCount > 0 && !needsDecision ? "animate-pulse" : ""
                  }`}
                  style={{
                    background:
                      needsDecision
                        ? "var(--pd-crimson)"
                        : globalRunningCount > 0
                          ? "var(--pd-sage)"
                          : "var(--pd-ochre)",
                  }}
                />
              )}
            </span>
            <span className="pd-hud-label-sm" aria-live="polite">{receipts.saved ? t("Saved") : "桌角"}</span>
            {cornerCount > 0 ? (
              <span className={`pd-hud-count pd-hud-detail ${needsDecision ? "is-crimson" : ""}`}>
                {cornerCount}
              </span>
            ) : globalRunningCount > 0 ? (
              <span className="pd-hud-count pd-hud-detail is-sage">{globalRunningCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            aria-expanded={inspectorOpen}
            onClick={() => {
              setInspectorOpen(v => !v);
              setDeskMenuOpen(false);
              setActivityOpen(false);
              setTrayOpen(false);
              setSettingsOpen(false);
            }}
            className={`pd-hud-pill ${inspectorOpen ? "is-active" : ""}`}
            title="查看每轮 AI 上下文来源、Token 构成与前缀缓存命中率"
          >
            <Layers size={15} strokeWidth={1.6} />
            <span className="pd-hud-label-wide">上下文</span>
          </button>
          <button
            type="button"
            aria-label={t("Settings")}
            aria-expanded={settingsOpen}
            onClick={() => {
              setSettingsOpen(v => !v);
              setDeskMenuOpen(false);
              setActivityOpen(false);
              setTrayOpen(false);
            }}
            className={`pd-hud-pill pd-hud-settings shrink-0 ${settingsOpen ? "is-active" : ""}`}
          >
            <Settings size={15} strokeWidth={1.6} />
          </button>
        </div>
      </header>

      {/* Main 2D Spatial Viewport: Left Vertical Desk Rail + Vertical Desk Stack + Horizontal Paper Strip */}
      <main
        onPointerDown={e => {
          if ((e.target as Element).closest(".pd-desk-rail-track, .pd-pane")) return;
          handleDeskPointerDown(e);
        }}
        onPointerMove={handleDeskPointerMove}
        onPointerUp={e => finishDeskTouch(e, false)}
        onPointerCancel={e => finishDeskTouch(e, true)}
        ref={viewportRef}
        className={`pd-viewport ${overviewOpen ? "in-overview" : ""}`}
        data-layout={stripMode}
      >
        <DeskRail
          desks={desks}
          activeDeskIdx={activeDeskIdx}
          scrubIdx={scrubIdx}
          onSelectDesk={idx => switchDeskByIndex(idx, true)}
          onScrubMove={handleRailScrubMove}
          onScrubEnd={handleRailScrubEnd}
        />

        <div ref={deskStackRef} className="pd-desk-stack">
          {rows.map(({ desk, active, side, warm }) => (
            <section
              key={desk.id}
              className="pd-desk-row"
              data-desk={desk.id}
              data-position={side}
              data-single-pane={narrowScreen ? "true" : undefined}
              aria-hidden={active ? undefined : true}
              inert={!active}
            >
              <DeskContents
                active={active}
                layout={JSON.stringify([desk.primaryDocs, rightRefs[desk.id], warm, twoUp])}
                render={() => renderDesk(desk, active, warm)}
              />
            </section>
          ))}
        </div>
      </main>

      {/* Overlays: Topic Switcher, Desk Activity, Topic Manage, Overview, ⌘K, Corner Tray, Context, Quick Settings */}
      <DeskSwitcherPopover
        open={deskMenuOpen}
        desks={desks}
        activeDeskIdx={activeDeskIdx}
        topics={topics}
        modern={modern}
        onClose={() => setDeskMenuOpen(false)}
        onSelectDesk={deskId => {
          setOverviewOpen(false);
          const idx = desks.findIndex(d => d.id === deskId);
          if (idx >= 0) switchDeskByIndex(idx, true);
          else setActiveDeskId(deskId);
        }}
        onOpenHome={openHomeForDesk}
        onOpenTopicManage={activeDesk.topic ? () => setTopicManageOpen(true) : undefined}
        actions={topicActions}
        onOpenOverview={() => setOverviewOpen(true)}
        onOpenNewTopic={() => setTopicDialog(true)}
      />

      <DeskActivityPopover
        open={activityOpen}
        onClose={() => setActivityOpen(false)}
        desk={activeDesk}
        modern={modern}
        tasks={tasks}
        jobs={jobs}
        brief={brief}
        briefLoading={briefRes.loading}
        briefError={briefRes.error}
        groups={topicGroups}
        runsUnavailable={runsUnavailable}
        runsLoading={runsLoading}
        session={session}
        change={changeTopic}
        onRefreshBrief={async () => {
          const updated = await session.client.refreshDeskBrief(activeDesk.id);
          briefRes.replace(updated);
        }}
        onReload={() => {
          setBriefReload(v => v + 1);
          refresh(["tasks", "notices"]);
        }}
        onOpenHome={openHomeForDesk}
        onOpenTopicManage={activeDesk.topic ? () => setTopicManageOpen(true) : undefined}
        onOpenNewTopic={() => setTopicDialog(true)}
        onOpenCmd={() => setCmdOpen(true)}
        onShowTask={paper => openRightSheet(activeDesk.id, { kind: "ref", paper, sourceTitle: activeDesk.name })}
        onShowRun={(jobId, title) => openRightSheet(activeDesk.id, { kind: "job", jobId, title })}
        onPullNote={id => openRightSheet(activeDesk.id, { kind: "ref", paper: { kind: "note", id }, sourceTitle: "后台精读" })}
        onSpeak={setCue}
      />

      <TopicManageModal
        open={topicManageOpen}
        actions={topicActions}
        onClose={() => setTopicManageOpen(false)}
        topic={activeDesk.topic}
        conversation={conversationId}
        papers={activeDesk.primaryDocs}
        tasks={tasks}
        session={session}
        change={changeTopic}
        openPaper={paper => addPrimary(activeDesk.id, paper)}
        refresh={() => refresh(["tasks", "notices"])}
      />

      <DeskOverview
        open={overviewOpen}
        desks={desks}
        activeDeskIdx={activeDeskIdx}
        onClose={() => setOverviewOpen(false)}
        onReorderPaper={reorderPrimary}
        onSelectDesk={(deskIdx, targetPaper) => {
          const targetDesk = desks[deskIdx];
          setOverviewOpen(false);
          if (!targetDesk) return;
          setActiveDeskId(targetDesk.id);
          if (targetPaper) {
            const key = paperKey(targetPaper);
            setFocusedByDesk(prev => ({ ...prev, [targetDesk.id]: key }));
            pendingScrollRef.current = { deskId: targetDesk.id, alignId: key, smooth: false };
          }
        }}
      />

      <BringToDeskModal
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        session={session}
        activeDesk={activeDesk}
        onAddPrimary={paper => addPrimary(activeDesk.id, paper)}
        onPullRef={(paper, src) => openRightSheet(activeDesk.id, { kind: "ref", paper, sourceTitle: src })}
        onRefresh={() => refresh()}
        onSpeak={setCue}
      />

      <CornerTrayPopover
        personal={personal}
        receipts={receipts}
        onChat={() => {
          setOpenAt(undefined);
          setChatOpen(true);
          setView("all");
          setCue("");
        }}
        onFollowReading={job => {
          setDraftPrefix("对后台精读 " + job + " 补充问题，请另做一次关联精读。");
          document.querySelector<HTMLTextAreaElement>(".pd-whisper-input")?.focus();
        }}
        open={trayOpen}
        onClose={() => setTrayOpen(false)}
        session={session}
        activeDeskId={activeDesk.id}
        decisions={decisions}
        notices={notices}
        jobs={jobs}
        revision={revision}
        onOpenDecision={decision => openRightSheet(activeDesk.id, { kind: "approval", decision })}
        onOpenNotice={handleOpenNotice}
        onOpenJob={(jobId, title) => openRightSheet(activeDesk.id, { kind: "job", jobId, title })}
        onPullRef={(paper, src) => openRightSheet(activeDesk.id, { kind: "ref", paper, sourceTitle: src })}
        onSelectDesk={deskId => {
          if (desks.some(d => d.id === deskId)) setActiveDeskId(deskId);
        }}
        onRefresh={() => refresh()}
        onSpeak={setCue}
      />

      <ContextInspectorModal
        openNote={(id, title) => {
          setInspectorOpen(false);
          addPrimary(activeDesk.id, { kind: "note", id, title });
        }}
        open={inspectorOpen}
        onClose={() => setInspectorOpen(false)}
        session={session}
        conversationId={conversationId}
      />

      <DeskQuickSettings
        session={session}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        theme={theme}
        name={name}
        setInterface={setInterface}
        signOut={handleSignOut}
        onSpeak={setCue}
      />

      {/* Discussion Rail (stays fixed outside vertical desk stack) */}
      {chatOpen && (
        <Discussion
          taskById={snapshot && taskById}
          openSettings={() => { closeDiscussion(); setSettingsOpen(true); }}
          session={session}
          conversation={conversationId}
          version={chatVersion + research.revision}
          research={research.updates}
          live={liveChat}
          desk={activeDesk}
          desks={desks}
          reference={activeRightRef?.payload.kind === "ref" ? activeRightRef.payload.paper : undefined}
          jobs={jobs}
          decisions={decisions}
          view={view}
          setView={setView}
          width={rail.width}
          maxWidth={discussionMaxWidth(screen)}
          docked={!!rail.inset}
          resize={value => {
            const width = discussionWidth(screen, value).width;
            setPreferred(width);
            drafts().write("discussion.width", width);
          }}
          close={closeDiscussion}
          openAt={openAt}
          unread={unseen}
          read={read}
          readJob={dismissJob}
          reply={choice => {
            setTarget(choice);
            document.querySelector<HTMLTextAreaElement>(".pd-whisper-input")?.focus();
          }}
          followJob={id => {
            setDraftPrefix(t("Regarding run {0}: ", id));
            document.querySelector<HTMLTextAreaElement>(".pd-whisper-input")?.focus();
          }}
          openDecision={decision => {
            if (!rail.inset) closeDiscussion();
            openRightSheet(activeDesk.id, { kind: "approval", decision });
          }}
          openJob={showJob}
          openDocument={id => {
            if (!rail.inset) closeDiscussion();
            addPrimary(activeDesk.id, { kind: "note", id });
          }}
          openRef={(paper, sourceTitle) => {
            if (!rail.inset) closeDiscussion();
            openRightSheet(activeDesk.id, { kind: "ref", paper, sourceTitle });
          }}
        />
      )}

      {/* Single Bottom-Centered Composer (stays fixed outside vertical desk stack) */}
      <WhisperBar
        openDocument={id => addPrimary(activeDesk.id, { kind: "note", id })}
        session={session}
        deskRevision={() => hubRevisionRef.current}
        focus={assistantFocus}
        deskId={activeDesk.id}
        reference={relatedPaper}
        targetOptions={targetOptions}
        onFocusTarget={id => focusAndReveal(activeDesk.id, id, true)}
        selection={selection?.docId === assistantFocus?.id ? selection : undefined}
        viewport={viewportExcerpt?.docId === assistantFocus?.id ? viewportExcerpt : undefined}
        onChangeGranularity={g => setSelection(prev => (prev ? { ...prev, granularity: g } : prev))}
        onClearSelection={() => setSelection(undefined)}
        unified={!!research.utterances}
        speech={speech[0]}
        workReply={pending[0]}
        onWorkOpen={showJob}
        onWorkDismiss={dismissJob}
        cue={cue}
        chatOpen={chatOpen}
        researching={research.updates.filter(studying).length}
        unread={unseen.size}
        onArrival={arrived}
        deskName={activeDesk.name}
        replyTarget={target}
        clearReply={() => setTarget(undefined)}
        draftPrefix={draftPrefix}
        clearPrefix={() => setDraftPrefix(undefined)}
        autoExpand={(!activeRightRef || activeRightRef.payload.kind === "ref") && !blockArrival.current && !dirty.size}
        openSettings={() => { closeDiscussion(); setSettingsOpen(true); }}
        onCue={setCue}
        onClearCue={expected => setCue(current => expected === undefined || current === expected ? "" : current)}
        onConversationReady={setConversationId}
        onLiveChange={setLiveChat}
        onChatUpdated={notesChanged => {
          if (notesChanged) setNoteRevision(v => v + 1);
          setChatVersion(v => v + 1);
          void feed.refresh();
          refresh(["tasks", "notices"]);
        }}
        onExpandChat={id => {
          setOpenAt(id);
          setChatOpen(true);
          setView("all");
          setCue("");
        }}
        onPullRef={(paper, src) => openRightSheet(activeDesk.id, { kind: "ref", paper, sourceTitle: src })}
        onProjectCreated={project => {
          if (dirty.size || blockArrival.current || session.signal.aborted) return false;
          openedProject.current = true;
          projectList.replace([...projects.filter(p => p.id !== project.id), project]);
          const homeKey = paperKey({ kind: "home", id: project.id });
          setFocusedByDesk(prev => ({ ...prev, [project.id]: homeKey }));
          setActiveDeskId(project.id);
          return true;
        }}
        onTopicUpdated={follow => {
          void session.client
            .deskState()
            .then(state => receive(state, follow && !blockArrival.current))
            .catch(() => refresh());
        }}
        onDeskPlace={({ desk: targetDeskId, slot, paper, note }) => {
          const destDeskId = targetDeskId ?? activeDesk.id;
          if (destDeskId !== activeDesk.id) return;
          if (slot === "primary") {
            addPrimary(destDeskId, paper, { focus: true });
          } else {
            openRightSheet(
              destDeskId,
              { kind: "ref", paper, sourceTitle: note ?? "助手递来的参考" },
              { focus: false },
            );
          }
        }}
        onRefresh={() => refresh()}
      />
    </div>
  );
}
