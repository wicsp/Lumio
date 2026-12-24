import { useResource } from "./resources.ts";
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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DeskActivityPopover, TopicDialog, TopicManageModal } from "./topic-panel.tsx";
import type { DeskState, DeskTopic, Notice, TopicCommand } from "@lumio/schema";
import {
  Activity,
  AlertCircle,
  Columns2,
  FileText,
  Home,
  Inbox,
  Layers,
  LayoutGrid,
  Search,
  Settings,
} from "lucide-react";
import type { Session } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { drafts } from "../drafts.ts";
import { runningTopicTasks } from "../execution-groups.ts";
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
import type { PaneLayoutControls } from "./pane-chrome.tsx";
import { active as readingActive, readingFeed } from "./reading-feed.ts";
import { studying, useResearch } from "./research.tsx";
import { RightSheetBody } from "./right-sheet.tsx";
import {
  addPrimaryPaper,
  buildDeskMaterials,
  clampSplitRatio,
  computeSplitWidths,
  EXPLICIT_SPLIT_MIN_WIDTH,
  GUTTER_WIDTH,
  isSinglePane,
  loadPersistedDesks,
  materialLabel,
  materialPaper,
  materialResourceRef,
  MAX_PRIMARY_DOCS,
  nextMaterialId,
  paperKey,
  reorderPrimaryPapers,
  replaceFocusedSide,
  resolveDeskLayout,
  savePersistedDesks,
  type DeskDecision,
  type DeskMaterial,
  type DeskModel,
  type DeskSplitState,
  type PaperRef,
  type RightSheetPayload,
} from "./state.ts";
import { TaskSheet } from "./task-sheet.tsx";
import { WhisperBar, type ComposerTargetOption } from "./whisper-bar.tsx";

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
  const [recentNotes, setRecentNotes] = useState<PaperRef[]>([]);
  const [revision, setRevision] = useState(0);
  const projectList = useResource("pd:projects", revision, async () => {
    const list = await session.client.workProjects();
    return list.filter(p => session.client.supportsTopics() || p.status !== "done");
  });
  const projects = projectList.data ?? [];
  const activeJobs = useResource("pd:active-jobs", revision, async () => {
    const [running, queued] = await Promise.all([session.client.jobs("running"), session.client.jobs("queued")]);
    return [...new Map([...queued, ...running].map(job => [job.spec.id, job])).values()];
  });
  const jobs = activeJobs.data ?? [];

  const [chatOpen, setChatOpen] = useState(false);
  const readViewportWidth = () => Math.max(320, Math.round(document.documentElement.clientWidth || window.innerWidth));
  const [screen, setScreen] = useState(readViewportWidth);
  const [preferred, setPreferred] = useState(() => drafts().read<number>("discussion.width") ?? 410);
  const [view, setView] = useState<DiscussionView>("all");
  const [target, setTarget] = useState<ReplyChoice | undefined>(() => drafts().read<ReplyChoice>("discussion.target"));
  const [jobTarget, setJobTarget] = useState<string>();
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
  const singlePane = isSinglePane(vw);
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
  const [rightSheets, setRightSheets] = useState<Record<string, RightSheetPayload | undefined>>({});
  const [focusedByDesk, setFocusedByDesk] = useState<Record<string, string>>({});
  const [splitByDesk, setSplitByDesk] = useState<Record<string, DeskSplitState | undefined>>({});
  const [splitRatio, setSplitRatio] = useState<number>(() => drafts().read<number>("desk.splitRatio") ?? 0.5);
  const splitRatioRef = useRef(splitRatio);
  splitRatioRef.current = splitRatio;
  const [draggingSplit, setDraggingSplit] = useState(false);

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
  const [draggingChipId, setDraggingChipId] = useState<string>();
  const [dropRightActive, setDropRightActive] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const indexTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const scrollMemoryRef = useRef<Map<string, number>>(new Map());
  const programmaticSwipeUntil = useRef(0);
  const swipeSettleTimer = useRef<number | undefined>(undefined);
  const hubHydratedRef = useRef(false);
  const hubUpdatedRef = useRef<string | undefined>(undefined);
  const hubRevisionRef = useRef<number>(0);
  const skipNextHubSaveRef = useRef(false);
  const chipDragRef = useRef<{
    deskId: string;
    matId: string;
    isPrimary: boolean;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  const chipJustDraggedRef = useRef(false);
  const name = humans[0] ?? t("Me");

  const blockArrival = useRef(false);
  const openedProject = useRef(false);
  blockArrival.current =
    topicDialog || topicManageOpen || activityOpen || overviewOpen || cmdOpen || trayOpen || settingsOpen || deskMenuOpen;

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
        setRightSheets(prev =>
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
      setRevision(v => v + 1);
      void readSnap.snapshot.then(value => {
        if (!session.signal.aborted && live.isCurrent(readSnap)) setSnapshot(value);
      });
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
      void session.client
        .search("", { limit: 4 })
        .then(res => {
          if (!session.signal.aborted) {
            setRecentNotes(res.hits.map(h => ({ kind: "note", id: h.note.id ?? h.note.path, title: h.note.title })));
          }
        })
        .catch(() => {});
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
      window.clearTimeout(swipeSettleTimer.current);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      vv?.removeEventListener("resize", onResize);
    };
  }, [refresh]);

  useEffect(() => {
    document.title = t("{0} · Lumio", t("Paper desk"));
  }, []);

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
  const activeRightSheet = rightSheets[activeDesk.id];
  const activeMaterials = useMemo(
    () => buildDeskMaterials(activeDesk.id, activeDesk.primaryDocs, activeRightSheet),
    [activeDesk.id, activeDesk.primaryDocs, activeRightSheet],
  );
  const activeSplit = splitByDesk[activeDesk.id];
  const layout = useMemo(
    () => resolveDeskLayout(activeMaterials, vw, focusedByDesk[activeDesk.id], activeSplit),
    [activeMaterials, vw, focusedByDesk, activeDesk.id, activeSplit],
  );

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

  // Lightweight live brief for the active desk so top-left activity badge updates silently without flicker or layout shift.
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
  const [briefDepsVersion, setBriefDepsVersion] = useState(0);
  const lastBriefDeps = useRef(briefDeps);
  useEffect(() => {
    if (lastBriefDeps.current === briefDeps) return;
    lastBriefDeps.current = briefDeps;
    setBriefDepsVersion(v => v + 1);
  }, [briefDeps]);
  const briefRes = useResource(
    `pd:brief:${activeDesk.id}`,
    revision + briefReload + briefDepsVersion,
    () => session.client.deskBrief(activeDesk.id),
    true,
  );
  const brief = briefRes.data;

  const feed = readingFeed(session.client);
  const readingRows = useSyncExternalStore(feed.subscribe, feed.snapshot);
  const deskReadingCount = useMemo(() => {
    const docIds = activeDesk.primaryDocs.map(p => p.id);
    return readingRows.filter(
      r => readingActive(r) && (r.desk === activeDesk.id || r.sources.some(s => docIds.includes(s))),
    ).length;
  }, [readingRows, activeDesk.id, activeDesk.primaryDocs]);

  const deskRunningCount = useMemo(() => {
    if (activeDesk.topic) {
      return runningTopicTasks(brief?.signals ?? [], taskById, jobs).length + deskReadingCount;
    }
    if (activeDesk.project) {
      const liveJobs = jobs.filter(
        j =>
          (j.status === "running" || j.status === "queued") &&
          (j.project ?? taskById.get(j.spec.source?.task ?? "")?.project) === activeDesk.project!.id,
      ).length;
      return liveJobs + deskReadingCount;
    }
    return deskReadingCount;
  }, [activeDesk, brief, taskById, jobs, deskReadingCount]);

  const runsUnavailable = activeJobs.error !== undefined || snapshot?.tasks.status === "rejected";
  const runsLoading = activeJobs.loading || !snapshot;
  const deskHasIssue = useMemo(() => {
    if (runsUnavailable || briefRes.error !== undefined) return true;
    if (activeDesk.project) {
      return tasks.some(
        item => item.project === activeDesk.project!.id && item.outcome === "open" && turnGroup(item) === "needs",
      );
    }
    if (activeDesk.topic) {
      const signalTasks = new Set([
        ...(brief?.signals ?? []).map(s => s.task),
        ...activeDesk.topic.watching,
      ]);
      return tasks.some(item => signalTasks.has(item.id) && item.outcome === "open" && turnGroup(item) === "needs");
    }
    return false;
  }, [runsUnavailable, briefRes.error, activeDesk, brief, tasks]);

  async function changeTopic(action: TopicCommand["action"]) {
    if (dirty.size && (action.op === "open" || action.op === "close" || action.op === "archive" || action.op === "home")) {
      throw Error("请先保存正在编辑的内容");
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
        focusMaterial(action.id, homeKey);
      }
      setTopicDialog(false);
    } catch (error) {
      refresh();
      throw error;
    }
  }

  // Touch-swipe synchronization & rotation restore
  const scrollTouchStageTo = useCallback(
    (matId: string, smooth: boolean) => {
      const stage = stageRef.current;
      if (!stage || layout.mode !== "touch-swipe") return;
      const idx = activeMaterials.findIndex(m => m.id === matId);
      if (idx < 0) return;
      const targetLeft = idx * (stage.clientWidth || vw);
      programmaticSwipeUntil.current = performance.now() + (smooth ? 420 : 120);
      stage.scrollTo({ left: targetLeft, behavior: smooth ? "smooth" : "instant" });
    },
    [layout.mode, activeMaterials, vw],
  );

  const swipeLayoutKey = JSON.stringify([activeDesk.id, layout.mode, vw, activeMaterials.map(m => m.id)]);
  const lastSwipeKey = useRef("");
  const pendingSwipeTarget = useRef<{ deskId: string; matId: string; smooth: boolean } | undefined>(undefined);

  useLayoutEffect(() => {
    if (layout.mode !== "touch-swipe") {
      lastSwipeKey.current = "";
      return;
    }
    const pendingTarget = pendingSwipeTarget.current?.deskId === activeDesk.id ? pendingSwipeTarget.current : undefined;
    if (!pendingTarget && lastSwipeKey.current === swipeLayoutKey) return;
    if (pendingTarget) pendingSwipeTarget.current = undefined;
    lastSwipeKey.current = swipeLayoutKey;
    const targetId = pendingTarget?.matId ?? layout.focusedId;
    if (targetId) scrollTouchStageTo(targetId, pendingTarget?.smooth ?? false);
  }, [swipeLayoutKey, layout.mode, layout.focusedId, activeDesk.id, scrollTouchStageTo]);

  useLayoutEffect(() => {
    if (layout.focusedId) {
      indexTabRefs.current[layout.focusedId]?.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }, [layout.focusedId, layout.showIndex, vw]);

  const focusMaterial = useCallback((deskId: string, matId: string) => {
    const current = focusedByDesk[deskId];
    setFocusedByDesk(prev => prev[deskId] === matId ? prev : { ...prev, [deskId]: matId });
    setSplitByDesk(prev => {
      const split = prev[deskId];
      if (!split) return prev;
      const next = replaceFocusedSide(split, current, matId);
      return next === split ? prev : { ...prev, [deskId]: next };
    });
  }, [focusedByDesk]);

  useEffect(() => () => window.clearTimeout(swipeSettleTimer.current), [swipeLayoutKey]);

  const handleTouchSwipeScroll = useCallback(
    (stage: HTMLDivElement) => {
      if (layout.mode !== "touch-swipe" || performance.now() < programmaticSwipeUntil.current) return;
      window.clearTimeout(swipeSettleTimer.current);
      swipeSettleTimer.current = window.setTimeout(() => {
        if (performance.now() < programmaticSwipeUntil.current) return;
        const width = stage.clientWidth || vw;
        const idx = Math.max(0, Math.min(activeMaterials.length - 1, Math.round(stage.scrollLeft / Math.max(1, width))));
        const nextMat = activeMaterials[idx];
        if (!nextMat || nextMat.id === layout.focusedId) return;
        focusMaterial(activeDesk.id, nextMat.id);
      }, 120);
    },
    [layout.mode, layout.focusedId, activeMaterials, activeDesk.id, vw, focusMaterial],
  );

  // Core Material & Split Actions
  const updatePaperTitle = useCallback((deskId: string, paper: PaperRef, nextTitle: string) => {
    setDeskPapers(prev => {
      const list = prev[deskId];
      if (!list) return prev;
      const key = paperKey(paper);
      if (!list.some(item => paperKey(item) === key && item.title !== nextTitle)) return prev;
      return { ...prev, [deskId]: list.map(item => (paperKey(item) === key ? { ...item, title: nextTitle } : item)) };
    });
  }, []);

  const selectMaterial = useCallback(
    (deskId: string, matId: string, smooth = true) => {
      focusMaterial(deskId, matId);
      if (deskId === activeDesk.id && layout.mode === "touch-swipe") {
        pendingSwipeTarget.current = { deskId, matId, smooth };
      }
    },
    [activeDesk.id, layout.mode, focusMaterial],
  );

  const putMaterialOnRight = useCallback(
    (deskId: string, targetId: string) => {
      const desk = desks.find(d => d.id === deskId);
      const mats =
        deskId === activeDesk.id
          ? activeMaterials
          : buildDeskMaterials(deskId, desk?.primaryDocs ?? [], rightSheets[deskId]);
      if (mats.length < 2) {
        setFocusedByDesk(prev => ({ ...prev, [deskId]: targetId }));
        return;
      }
      const curSplit = splitByDesk[deskId];
      const curFocus = focusedByDesk[deskId];
      const leftCandidate =
        (curSplit?.leftId && curSplit.leftId !== targetId && mats.some(m => m.id === curSplit.leftId)
          ? curSplit.leftId
          : undefined) ??
        (curFocus && curFocus !== targetId && mats.some(m => m.id === curFocus) ? curFocus : undefined) ??
        mats.find(m => m.id !== targetId)?.id;
      if (!leftCandidate) return;
      setSplitByDesk(prev => ({ ...prev, [deskId]: { leftId: leftCandidate, rightId: targetId, locked: true } }));
      setFocusedByDesk(prev => ({ ...prev, [deskId]: targetId }));
    },
    [desks, activeDesk.id, activeMaterials, rightSheets, splitByDesk, focusedByDesk],
  );

  const swapPanes = useCallback((deskId: string) => {
    setSplitByDesk(prev => {
      const cur = prev[deskId];
      if (!cur) return prev;
      return { ...prev, [deskId]: { leftId: cur.rightId, rightId: cur.leftId, locked: true } };
    });
    setSplitRatio(prev => {
      const next = Number((1 - prev).toFixed(4));
      drafts().write("desk.splitRatio", next);
      return next;
    });
  }, []);

  const returnToSingle = useCallback((deskId: string, keepId?: string) => {
    setSplitByDesk(prev => ({ ...prev, [deskId]: undefined }));
    if (keepId) setFocusedByDesk(prev => ({ ...prev, [deskId]: keepId }));
  }, []);

  const addPrimary = useCallback(
    (deskId: string, paper: PaperRef, options?: { focus?: boolean; onRight?: boolean }) => {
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
      const shouldFocus = options?.focus !== false;
      if (options?.onRight) {
        const curLeft = focusedByDesk[deskId] ?? (base[0] ? paperKey(base[0]) : undefined);
        if (curLeft && curLeft !== key) {
          setSplitByDesk(prev => ({ ...prev, [deskId]: { leftId: curLeft, rightId: key, locked: true } }));
        }
      }
      if (shouldFocus) {
        focusMaterial(deskId, key);
        if (deskId === activeDesk.id && singlePane) {
          pendingSwipeTarget.current = { deskId, matId: key, smooth: true };
        }
      }
    },
    [desks, deskPapers, activeDesk.id, focusMaterial, focusedByDesk, singlePane],
  );

  const putAwayPrimary = useCallback(
    (deskId: string, paper: PaperRef) => {
      const key = paperKey(paper);
      const desk = desks.find(d => d.id === deskId);
      const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const removedIdx = base.findIndex(item => paperKey(item) === key);
      const remaining = base.filter(item => paperKey(item) !== key);
      const neighbor = remaining[Math.max(0, removedIdx - 1)] ?? remaining[0];
      const pair = splitByDesk[deskId];
      const survivor = pair?.leftId === key ? pair.rightId : pair?.rightId === key ? pair.leftId : undefined;
      const fallbackId = survivor ?? (neighbor ? paperKey(neighbor) : rightSheets[deskId] ? "reference" : undefined);

      setDeskPapers(prev => {
        const cur = prev[deskId] ?? base;
        return { ...prev, [deskId]: cur.filter(item => paperKey(item) !== key) };
      });
      setSplitByDesk(prev => {
        const cur = prev[deskId];
        if (!cur) return prev;
        if (cur.leftId !== key && cur.rightId !== key) return prev;
        const survivor = cur.leftId === key ? cur.rightId : cur.leftId;
        const replacement = remaining.find(item => paperKey(item) !== survivor);
        if (!replacement) return { ...prev, [deskId]: undefined };
        return {
          ...prev,
          [deskId]:
            cur.leftId === key
              ? { ...cur, leftId: paperKey(replacement) }
              : { ...cur, rightId: paperKey(replacement) },
        };
      });
      setFocusedByDesk(prev => {
        if (prev[deskId] !== key) return prev;
        if (fallbackId) return { ...prev, [deskId]: fallbackId };
        const next = { ...prev };
        delete next[deskId];
        return next;
      });
      scrollMemoryRef.current.delete(`${deskId}:${key}`);
      setCue(`已将《${paper.title ?? paper.id}》收离桌面（文件仍安全保存在知识库中，随时按 ⌘K 拿回）。`);
    },
    [desks, deskPapers, rightSheets, splitByDesk],
  );

  const openRightSheet = useCallback(
    (deskId: string, payload: RightSheetPayload, options?: { focus?: boolean; lock?: boolean }) => {
      const focusRef = options?.focus !== false;
      const desk = desks.find(d => d.id === deskId);
      const primaryDocs = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const curSplit = splitByDesk[deskId];
      const curFocus = focusedByDesk[deskId];

      const leftCandidate =
        (curFocus && curFocus !== "reference" ? curFocus : undefined) ??
        (curSplit?.leftId && curSplit.leftId !== "reference" ? curSplit.leftId : undefined) ??
        (primaryDocs[0] ? paperKey(primaryDocs[0]) : undefined);

      if (!focusRef && curFocus === "reference") return;
      scrollMemoryRef.current.delete(`${deskId}:ref`);
      setRightSheets(prev => ({ ...prev, [deskId]: payload }));
      if (leftCandidate && (focusRef || !curSplit?.locked)) {
        setSplitByDesk(prev => ({
          ...prev,
          [deskId]: {
            leftId: leftCandidate,
            rightId: "reference",
            locked: options?.lock ?? false,
          },
        }));
      }
      if (focusRef) {
        setFocusedByDesk(prev => ({ ...prev, [deskId]: "reference" }));
        if (deskId === activeDesk.id && singlePane) {
          pendingSwipeTarget.current = { deskId, matId: "reference", smooth: true };
        }
      }
    },
    [desks, deskPapers, splitByDesk, focusedByDesk, activeDesk.id, singlePane],
  );

  const closeRightSheet = useCallback(
    (deskId: string) => {
      const curSplit = splitByDesk[deskId];
      const desk = desks.find(d => d.id === deskId);
      const primaryDocs = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const fallbackId =
        (curSplit?.leftId && curSplit.leftId !== "reference" ? curSplit.leftId : undefined) ??
        (curSplit?.rightId && curSplit.rightId !== "reference" ? curSplit.rightId : undefined) ??
        (primaryDocs[0] ? paperKey(primaryDocs[0]) : undefined);

      setRightSheets(prev => ({ ...prev, [deskId]: undefined }));
      setSplitByDesk(prev => {
        const cur = prev[deskId];
        if (!cur || (cur.leftId !== "reference" && cur.rightId !== "reference")) return prev;
        return { ...prev, [deskId]: undefined };
      });
      setFocusedByDesk(prev => {
        if (prev[deskId] !== "reference") return prev;
        if (fallbackId) return { ...prev, [deskId]: fallbackId };
        const next = { ...prev };
        delete next[deskId];
        return next;
      });
      scrollMemoryRef.current.delete(`${deskId}:ref`);
    },
    [splitByDesk, desks, deskPapers],
  );

  const promoteRightSheet = useCallback(
    (deskId: string) => {
      const sheet = rightSheets[deskId];
      if (!sheet || sheet.kind !== "ref") return;
      const desk = desks.find(d => d.id === deskId);
      const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const res = addPrimaryPaper(base, sheet.paper);
      if (res.full) {
        setCue(`每张桌子最多放 ${MAX_PRIMARY_DOCS} 篇主文档，请先收离一篇后再转正。`);
        return;
      }
      const promotedKey = paperKey(sheet.paper);
      if (res.added) {
        setDeskPapers(prev => {
          const next = addPrimaryPaper(prev[deskId] ?? base, sheet.paper);
          return next.added ? { ...prev, [deskId]: next.list } : prev;
        });
      }
      // Preserve scrollTop seamlessly across the ref -> primary promotion
      const prevScroll = scrollMemoryRef.current.get(`${deskId}:ref`);
      if (prevScroll !== undefined) {
        scrollMemoryRef.current.set(`${deskId}:${promotedKey}`, prevScroll);
        scrollMemoryRef.current.delete(`${deskId}:ref`);
      }
      setRightSheets(prev => ({ ...prev, [deskId]: undefined }));
      setSplitByDesk(prev => {
        const cur = prev[deskId];
        if (!cur) return prev;
        if (cur.rightId === "reference" && cur.leftId !== promotedKey) {
          return { ...prev, [deskId]: { leftId: cur.leftId, rightId: promotedKey, locked: true } };
        }
        if (cur.leftId === "reference" && cur.rightId !== promotedKey) {
          return { ...prev, [deskId]: { leftId: promotedKey, rightId: cur.rightId, locked: true } };
        }
        return { ...prev, [deskId]: undefined };
      });
      setFocusedByDesk(prev => ({ ...prev, [deskId]: promotedKey }));
    },
    [rightSheets, desks, deskPapers],
  );

  function showJob(jobId: string, title: string) {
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

  // Keyboard shortcuts: ⌘K, Esc, Option+Up/Down, Alt+W, [ / ]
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
      if (event.altKey && event.key === "ArrowDown") {
        event.preventDefault();
        const next = desks[(activeDeskIdx + 1) % desks.length];
        if (next) setActiveDeskId(next.id);
      }
      if (event.altKey && event.key === "ArrowUp") {
        event.preventDefault();
        const prev = desks[(activeDeskIdx - 1 + desks.length) % desks.length];
        if (prev) setActiveDeskId(prev.id);
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && (event.code === "KeyW" || event.key.toLowerCase() === "w")) {
        event.preventDefault();
        if (layout.focusedId === "reference" && rightSheets[activeDesk.id]) {
          closeRightSheet(activeDesk.id);
        } else {
          const focusedMat = activeMaterials.find(m => m.id === layout.focusedId);
          if (focusedMat?.kind === "primary") {
            putAwayPrimary(activeDesk.id, focusedMat.paper);
          } else if (rightSheets[activeDesk.id]) {
            closeRightSheet(activeDesk.id);
          }
        }
      }
      if (!event.altKey && !event.metaKey && !event.ctrlKey && (event.key === "[" || event.key === "]")) {
        if (activeMaterials.length < 2) return;
        event.preventDefault();
        const dir: -1 | 1 = event.key === "]" ? 1 : -1;
        if (layout.mode === "split") {
          const otherId = layout.activeSide === "right" ? layout.leftId : layout.rightId;
          const nextId = nextMaterialId(activeMaterials, layout.focusedId, dir, otherId);
          if (nextId) {
            selectMaterial(activeDesk.id, nextId, true);
          } else if (otherId) {
            // Only 2 materials on screen: [ focuses left, ] focuses right
            setFocusedByDesk(prev => ({
              ...prev,
              [activeDesk.id]: dir === 1 ? layout.rightId! : layout.leftId!,
            }));
          }
        } else {
          const nextId = nextMaterialId(activeMaterials, layout.focusedId, dir);
          if (nextId) selectMaterial(activeDesk.id, nextId, true);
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
    layout,
    rightSheets,
    closeRightSheet,
    putAwayPrimary,
    selectMaterial,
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
  const cornerCount = (snapshot ? needsYouCount(snapshot) : 0) + notices.length;
  const globalRunningCount = useMemo(
    () => jobs.filter(j => j.status === "running" || j.status === "queued").length,
    [jobs],
  );

  // Equal-weight left/right focus for WhisperBar!
  // Clicking the right temporary reference makes IT the assistant focus, and left becomes related material.
  const focusedMat = activeMaterials.find(m => m.id === layout.focusedId);
  const companionId =
    layout.mode === "split" ? (layout.activeSide === "right" ? layout.leftId : layout.rightId) : undefined;
  const companionMat = companionId ? activeMaterials.find(m => m.id === companionId) : undefined;
  const assistantFocus =
    materialResourceRef(focusedMat, activeDesk.project) ?? materialResourceRef(companionMat, activeDesk.project);
  const companionPaper = materialPaper(companionMat);
  const relatedPaper = companionPaper && companionPaper.id !== assistantFocus?.id ? companionPaper : undefined;

  const targetOptions: ComposerTargetOption[] = useMemo(() => {
    const opts: ComposerTargetOption[] = [];
    if (layout.mode === "split") {
      const leftMat = activeMaterials.find(m => m.id === layout.leftId);
      const rightMat = activeMaterials.find(m => m.id === layout.rightId);
      const leftPaper = materialPaper(leftMat);
      const rightPaper = materialPaper(rightMat);
      if (leftMat) {
        const leftFocus = materialResourceRef(leftMat, activeDesk.project);
        opts.push({
          id: leftMat.id,
          label: materialLabel(leftMat),
          side: "left",
          isReference: leftMat.kind === "reference",
          focus: leftFocus,
          related: rightPaper && rightPaper.id !== leftFocus?.id ? rightPaper : undefined,
        });
      }
      if (rightMat) {
        const rightFocus = materialResourceRef(rightMat, activeDesk.project);
        opts.push({
          id: rightMat.id,
          label: materialLabel(rightMat),
          side: "right",
          isReference: rightMat.kind === "reference",
          focus: rightFocus,
          related: leftPaper && leftPaper.id !== rightFocus?.id ? leftPaper : undefined,
        });
      }
    } else if (focusedMat) {
      opts.push({
        id: focusedMat.id,
        label: materialLabel(focusedMat),
        isReference: focusedMat.kind === "reference",
        focus: materialResourceRef(focusedMat, activeDesk.project),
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
  }, [layout, activeMaterials, focusedMat, activeDesk]);

  const activePrimaryPaper =
    focusedMat?.kind === "primary"
      ? focusedMat.paper
      : companionMat?.kind === "primary"
        ? companionMat.paper
        : activeDesk.primaryDocs[0];

  useEffect(() => {
    setSelection(prev => (prev?.docId === assistantFocus?.id ? prev : undefined));
    setViewportExcerpt(prev => (prev?.docId === assistantFocus?.id ? prev : undefined));
  }, [activeDesk.id, assistantFocus?.id]);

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

  // Split widths for draggable gutter
  const splitWidths = useMemo(() => computeSplitWidths(vw, splitRatio), [vw, splitRatio]);
  const stageStyle =
    layout.mode === "split"
      ? ({
          gridTemplateColumns: `${splitWidths.left}px ${GUTTER_WIDTH}px ${splitWidths.right}px`,
        } as React.CSSProperties)
      : undefined;

  const canSplitNow = vw >= EXPLICIT_SPLIT_MIN_WIDTH && activeMaterials.length >= 2;

  function buildPaneControls(mat: DeskMaterial): PaneLayoutControls | undefined {
    if (layout.mode === "split") {
      return {
        canSwap: true,
        onSwap: () => swapPanes(activeDesk.id),
        canSingle: true,
        onSingle: () => returnToSingle(activeDesk.id, mat.id),
      };
    }
    if (layout.mode === "single" && canSplitNow) {
      const other = activeMaterials.find(m => m.id !== mat.id);
      if (other) {
        return {
          canSplit: true,
          onSplit: () => putMaterialOnRight(activeDesk.id, other.id),
        };
      }
    }
    return undefined;
  }

  function renderMaterialBody(mat: DeskMaterial, isFocused: boolean, isVisible: boolean) {
    const paneControls = buildPaneControls(mat);
    if (mat.kind === "reference") {
      const payload = mat.payload;
      return (
        <RightSheetBody
          payload={payload}
          isFocused={isFocused}
          isVisible={isVisible}
          scrollKey={mat.key}
          scrollMemory={scrollMemoryRef.current}
          paneControls={paneControls}
          onResolveReference={paper => {
            if (payload.kind !== "ref") return;
            setRightSheets(prev => (prev[activeDesk.id] === payload ? { ...prev, [activeDesk.id]: { ...payload, paper } } : prev));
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
          revision={revision}
          onPullRef={(paper, src) => openRightSheet(activeDesk.id, { kind: "ref", paper, sourceTitle: src })}
          onPromote={() => promoteRightSheet(activeDesk.id)}
          onClose={() => closeRightSheet(activeDesk.id)}
          onRefresh={() => refresh()}
          onSpeak={setCue}
        />
      );
    }

    const paper = mat.paper;
    if (paper.kind === "home" && activeDesk.project) {
      return (
        <HomeSheet
          project={activeDesk.project}
          tasks={tasks}
          session={session}
          isVisible={isVisible}
          scrollKey={mat.key}
          scrollMemory={scrollMemoryRef.current}
          paneControls={paneControls}
          canPutAway
          onPullRef={(refPaper, src) => openRightSheet(activeDesk.id, { kind: "ref", paper: refPaper, sourceTitle: src })}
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
          session={session}
          revision={revision}
          isFocused={isFocused}
          isVisible={isVisible}
          scrollKey={mat.key}
          scrollMemory={scrollMemoryRef.current}
          paneControls={paneControls}
          canPutAway
          onTitleResolved={title => updatePaperTitle(activeDesk.id, paper, title)}
          onPullRef={(refPaper, src) => openRightSheet(activeDesk.id, { kind: "ref", paper: refPaper, sourceTitle: src })}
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
          onDirty={value => setDirtyKey(`pd:${mat.id}`, value)}
          onRefresh={() => refresh()}
          onSpeak={setCue}
        />
      );
    }
    return (
      <TaskSheet
        id={paper.id}
        session={session}
        revision={revision}
        isVisible={isVisible}
        scrollKey={mat.key}
        scrollMemory={scrollMemoryRef.current}
        paneControls={paneControls}
        canPutAway
        onTitleResolved={title => updatePaperTitle(activeDesk.id, paper, title)}
        onPullRef={(refPaper, src) => openRightSheet(activeDesk.id, { kind: "ref", paper: refPaper, sourceTitle: src })}
        onPutAway={() => putAwayPrimary(activeDesk.id, paper)}
        onRefresh={() => refresh(["tasks", "attention", "notices"])}
        onSpeak={setCue}
      />
    );
  }

  return (
    <div
      className={`pd-root pd-workbench h-full w-full overflow-hidden ${draggingSplit ? "is-resizing-split" : ""}`}
      data-discussion={chatOpen ? (inset ? "dock" : "overlay") : undefined}
      data-single-pane={singlePane ? "true" : undefined}
      style={
        {
          "--discussion-inset": inset + "px",
          "--discussion-width": rail.width + "px",
          "--current-desk-color": deskColor(activeDesk.id),
        } as React.CSSProperties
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

      {/* Global Top Bar */}
      <header className="pd-topbar pd-top-center">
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
              <Activity size={14} strokeWidth={1.6} />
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
            onClick={() => {
              setTrayOpen(v => !v);
              setDeskMenuOpen(false);
              setActivityOpen(false);
              setSettingsOpen(false);
            }}
            className={`pd-hud-pill ${trayOpen ? "is-active" : ""}`}
          >
            <span className="relative inline-flex items-center">
              <Inbox size={15} strokeWidth={1.6} />
              {(cornerCount > 0 || globalRunningCount > 0) && (
                <span
                  className={`absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full ${
                    globalRunningCount > 0 && decisions.length === 0 ? "animate-pulse" : ""
                  }`}
                  style={{
                    background:
                      decisions.length > 0
                        ? "var(--pd-crimson)"
                        : globalRunningCount > 0
                          ? "var(--pd-sage)"
                          : "var(--pd-ochre)",
                  }}
                />
              )}
            </span>
            <span className="pd-hud-label-sm">桌角</span>
            {cornerCount > 0 ? (
              <span className={`pd-hud-count pd-hud-detail ${decisions.length > 0 ? "is-crimson" : ""}`}>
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

      {/* Main Spine-Free Reading Viewport */}
      <main
        ref={viewportRef}
        className={`pd-viewport ${overviewOpen ? "in-overview" : ""}`}
        data-layout={layout.mode}
      >
        <section
          key={activeDesk.id}
          className="pd-desk-row"
          data-single-pane={singlePane ? "true" : undefined}
          data-has-index={layout.showIndex ? "true" : undefined}
        >
          {/* Slender Horizontal Material Index — ONLY shown when offscreen materials exist */}
          {layout.showIndex && (
            <nav className="pd-material-index" aria-label="本桌材料索引">
              <div className="pd-material-index-track">
                {activeMaterials.map(mat => {
                  const isLeft = layout.mode === "split" && layout.leftId === mat.id;
                  const isRight = layout.mode === "split" && layout.rightId === mat.id;
                  const isFocused = layout.focusedId === mat.id;
                  const isOnScreen = isLeft || isRight || (layout.mode !== "split" && isFocused);
                  const isRef = mat.kind === "reference";
                  const refKind =
                    isRef
                      ? mat.payload.kind === "approval"
                        ? "kind-approval"
                        : mat.payload.kind === "job"
                          ? "kind-job"
                          : "kind-ref"
                      : "";
                  const label = materialLabel(mat);
                  const canPutRight = canSplitNow && !isRight && !(layout.mode === "single" && activeMaterials.length < 2);
                  return (
                    <div
                      key={mat.key}
                      className={`pd-index-chip-wrap ${draggingChipId === mat.id ? "is-dragging" : ""} ${
                        isOnScreen ? "is-onscreen" : ""
                      } ${isFocused ? "is-focused" : ""} ${refKind}`}
                    >
                      <button
                        ref={el => {
                          indexTabRefs.current[mat.id] = el;
                        }}
                        type="button"
                        aria-current={isFocused ? "true" : undefined}
                        title={
                          mat.kind === "primary"
                            ? `${label}（点击切换当前栏 · 拖动可重排或放到右侧并排）`
                            : `${label}（点击查看 · 拖到右半区可并排）`
                        }
                        className="pd-index-chip"
                        onClick={() => {
                          if (chipJustDraggedRef.current) {
                            chipJustDraggedRef.current = false;
                            return;
                          }
                          selectMaterial(activeDesk.id, mat.id, true);
                        }}
                        onPointerDown={e => {
                          if (e.button !== 0 && e.pointerType === "mouse") return;
                          if (layout.mode === "touch-swipe") return;
                          chipJustDraggedRef.current = false;
                          e.currentTarget.setPointerCapture(e.pointerId);
                          chipDragRef.current = {
                            deskId: activeDesk.id,
                            matId: mat.id,
                            isPrimary: mat.kind === "primary",
                            startX: e.clientX,
                            startY: e.clientY,
                            moved: false,
                          };
                        }}
                        onPointerMove={e => {
                          const drag = chipDragRef.current;
                          if (!drag || drag.deskId !== activeDesk.id || drag.matId !== mat.id) return;
                          const dx = e.clientX - drag.startX;
                          const dy = e.clientY - drag.startY;
                          if (!drag.moved && Math.hypot(dx, dy) < 10) return;
                          drag.moved = true;
                          setDraggingChipId(mat.id);

                          const vpRect = viewportRef.current?.getBoundingClientRect();
                          const overRightDrop =
                            canSplitNow &&
                            vpRect !== undefined &&
                            e.clientY > vpRect.top + 48 &&
                            e.clientX >= vpRect.left + vpRect.width * 0.5;
                          setDropRightActive(overRightDrop);
                        }}
                        onPointerUp={e => {
                          const drag = chipDragRef.current;
                          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                            e.currentTarget.releasePointerCapture(e.pointerId);
                          }
                          if (drag?.moved) {
                            chipJustDraggedRef.current = true;
                            const vpRect = viewportRef.current?.getBoundingClientRect();
                            const overRightDrop =
                              canSplitNow &&
                              vpRect !== undefined &&
                              e.clientY > vpRect.top + 48 &&
                              e.clientX >= vpRect.left + vpRect.width * 0.5;
                            if (overRightDrop) {
                              putMaterialOnRight(activeDesk.id, mat.id);
                            } else if (drag.isPrimary) {
                              // Drop on an actual tab. Counting pixels here would skip tabs on slow drags.
                              const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest(".pd-index-chip-wrap");
                              const from = activeDesk.primaryDocs.findIndex(p => paperKey(p) === mat.id);
                              const to = hit ? activeDesk.primaryDocs.findIndex(p =>
                                hit.contains(indexTabRefs.current[paperKey(p)] ?? null)) : -1;
                              if (from >= 0 && to >= 0 && from !== to) {
                                // An implicitly focused first sheet must not change when its index moves.
                                if (layout.focusedId) focusMaterial(activeDesk.id, layout.focusedId);
                                setDeskPapers(prev => ({
                                  ...prev,
                                  [activeDesk.id]: reorderPrimaryPapers(activeDesk.primaryDocs, from, to),
                                }));
                              }
                            }
                          }
                          chipDragRef.current = null;
                          setDraggingChipId(undefined);
                          setDropRightActive(false);
                        }}
                        onPointerCancel={() => {
                          chipDragRef.current = null;
                          setDraggingChipId(undefined);
                          setDropRightActive(false);
                        }}
                      >
                        {isLeft && <span className={`pd-index-badge ${isFocused ? "is-active" : ""}`}>左</span>}
                        {isRight && <span className={`pd-index-badge ${isFocused ? "is-active" : ""}`}>右</span>}
                        {!isLeft && !isRight && isRef && (
                          <span className={`pd-index-badge ${refKind}`}>
                            {mat.payload.kind === "approval" ? "审" : mat.payload.kind === "job" ? "产" : "参"}
                          </span>
                        )}
                        <span className="pd-index-label">{label}</span>
                      </button>

                      {canPutRight && (
                        <button
                          type="button"
                          aria-label={`将《${label}》放到右侧并排`}
                          title="放到右侧并排查看"
                          onClick={e => {
                            e.stopPropagation();
                            putMaterialOnRight(activeDesk.id, mat.id);
                          }}
                          className="pd-index-split-btn"
                        >
                          <Columns2 size={12} strokeWidth={1.6} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </nav>
          )}

          {/* Empty Desk State */}
          {layout.mode === "empty" ? (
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
                  {openHomeForDesk && (
                    <button type="button" onClick={openHomeForDesk} className="pd-btn">
                      {activeDesk.topic ? <FileText size={14} strokeWidth={1.6} /> : <Home size={14} strokeWidth={1.6} />}
                      <span>{activeDesk.topic ? "打开首页" : "打开项目主页"}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            /* Unified Reading Stage (single / split / touch-swipe) — preserves all sheets mounted */
            <div
              ref={stageRef}
              className="pd-stage"
              data-layout={layout.mode}
              style={stageStyle}
              onPointerDownCapture={() => {
                programmaticSwipeUntil.current = 0;
                window.clearTimeout(swipeSettleTimer.current);
              }}
              onScroll={e => handleTouchSwipeScroll(e.currentTarget)}
            >
              {activeMaterials.map(mat => {
                const isLeft = layout.mode === "split" && layout.leftId === mat.id;
                const isRight = layout.mode === "split" && layout.rightId === mat.id;
                const isFocused = layout.focusedId === mat.id;
                const isVisible =
                  layout.mode === "touch-swipe"
                    ? true
                    : layout.mode === "split"
                      ? isLeft || isRight
                      : layout.leftId === mat.id;
                const paneSide =
                  layout.mode === "touch-swipe"
                    ? "swipe"
                    : layout.mode === "split"
                      ? isLeft
                        ? "left"
                        : isRight
                          ? "right"
                          : "offscreen"
                      : isVisible
                        ? "single"
                        : "offscreen";
                const refKindCls =
                  mat.kind === "reference"
                    ? mat.payload.kind === "approval"
                      ? "reference kind-approval"
                      : mat.payload.kind === "job"
                        ? "reference kind-job"
                        : "reference"
                    : "";
                const gridStyle: React.CSSProperties | undefined =
                  layout.mode === "split"
                    ? isLeft
                      ? { gridColumn: 1, gridRow: 1 }
                      : isRight
                        ? { gridColumn: 3, gridRow: 1 }
                        : undefined
                    : layout.mode === "single" && isVisible
                      ? { gridColumn: "1 / -1", gridRow: 1 }
                      : undefined;

                return (
                  <article
                    key={mat.key}
                    hidden={!isVisible}
                    aria-hidden={!isVisible || undefined}
                    data-pane-side={paneSide}
                    data-pd-pane-active={isFocused && isVisible ? "true" : undefined}
                    onPointerDownCapture={() => {
                      if (focusedByDesk[activeDesk.id] !== mat.id) {
                        setFocusedByDesk(prev => ({ ...prev, [activeDesk.id]: mat.id }));
                      }
                    }}
                    className={`pd-pane ${refKindCls} ${isFocused ? "active" : ""}`}
                    style={gridStyle}
                  >
                    {renderMaterialBody(mat, isFocused, isVisible)}
                  </article>
                );
              })}

              {/* Draggable Center Gutter in Split Mode (generous range for PDFs) */}
              {layout.mode === "split" && (
                <div
                  className="pd-split-gutter"
                  role="separator"
                  tabIndex={0}
                  aria-label="拖动调整左右两栏宽度"
                  aria-orientation="vertical"
                  aria-valuenow={Math.round(clampSplitRatio(splitRatio, vw) * 100)}
                  aria-valuemin={26}
                  aria-valuemax={74}
                  title="拖动调整两栏宽度 · 双击均分"
                  style={{ gridColumn: 2, gridRow: 1 }}
                  onDoubleClick={() => {
                    setSplitRatio(0.5);
                    drafts().write("desk.splitRatio", 0.5);
                  }}
                  onPointerDown={e => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    e.preventDefault();
                    setDraggingSplit(true);
                  }}
                  onPointerMove={e => {
                    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                    const rect = stageRef.current?.getBoundingClientRect();
                    if (!rect || rect.width <= 0) return;
                    const nextRatio = clampSplitRatio((e.clientX - rect.left) / rect.width, rect.width);
                    splitRatioRef.current = nextRatio;
                    setSplitRatio(nextRatio);
                  }}
                  onPointerUp={e => {
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                    setDraggingSplit(false);
                    drafts().write("desk.splitRatio", clampSplitRatio(splitRatioRef.current, vw));
                  }}
                  onPointerCancel={() => setDraggingSplit(false)}
                  onKeyDown={e => {
                    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                      e.preventDefault();
                      const delta = e.key === "ArrowLeft" ? -0.04 : 0.04;
                      const next = clampSplitRatio(splitRatio + delta, vw);
                      setSplitRatio(next);
                      drafts().write("desk.splitRatio", next);
                    } else if (e.key === "Home" || e.key === "0") {
                      e.preventDefault();
                      setSplitRatio(0.5);
                      drafts().write("desk.splitRatio", 0.5);
                    }
                  }}
                />
              )}

              {/* Visual Drop Hint when dragging an index item into the right half to side-by-side */}
              {dropRightActive && (
                <div className="pd-drop-right-hint" aria-hidden="true">
                  <span>松开以放到右侧并排查看</span>
                </div>
              )}
            </div>
          )}
        </section>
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
          setActiveDeskId(deskId);
        }}
        onOpenHome={openHomeForDesk}
        onOpenTopicManage={activeDesk.topic ? () => setTopicManageOpen(true) : undefined}
        onChangeTopic={changeTopic}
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
        onSelectDesk={(deskIdx, targetPaper) => {
          const targetDesk = desks[deskIdx];
          setOverviewOpen(false);
          if (!targetDesk) return;
          setActiveDeskId(targetDesk.id);
          if (targetPaper) {
            const key = paperKey(targetPaper);
            setFocusedByDesk(prev => ({ ...prev, [targetDesk.id]: key }));
            if (singlePane) {
              pendingSwipeTarget.current = { deskId: targetDesk.id, matId: key, smooth: false };
            }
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

      {/* Discussion Rail */}
      {chatOpen && (
        <Discussion
          session={session}
          conversation={conversationId}
          version={chatVersion + research.revision}
          research={research.updates}
          live={liveChat}
          desk={activeDesk}
          desks={desks}
          reference={activeRightSheet?.kind === "ref" ? activeRightSheet.paper : undefined}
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
            document.querySelector<HTMLInputElement>(".pd-whisper-input")?.focus();
          }}
          followJob={id => {
            setJobTarget(id);
            document.querySelector<HTMLInputElement>(".pd-whisper-input")?.focus();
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

      {/* Single Bottom-Centered Composer */}
      <WhisperBar
        openDocument={id => addPrimary(activeDesk.id, { kind: "note", id })}
        session={session}
        deskRevision={() => hubRevisionRef.current}
        focus={assistantFocus}
        deskId={activeDesk.id}
        reference={relatedPaper}
        targetOptions={targetOptions}
        onFocusTarget={id => selectMaterial(activeDesk.id, id, true)}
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
        jobTarget={jobTarget}
        clearJob={() => setJobTarget(undefined)}
        autoExpand={(!activeRightSheet || activeRightSheet.kind === "ref") && !blockArrival.current && !dirty.size}
        onCue={setCue}
        onClearCue={() => setCue("")}
        onConversationReady={setConversationId}
        onLiveChange={setLiveChat}
        onChatUpdated={() => {
          setChatVersion(v => v + 1);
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
            // Do not steal user's reading focus when the assistant places a reference alongside
            openRightSheet(
              destDeskId,
              { kind: "ref", paper, sourceTitle: note ?? "助手递来的参考" },
              { focus: false, lock: false },
            );
          }
        }}
        onRefresh={() => refresh()}
      />
    </div>
  );
}
