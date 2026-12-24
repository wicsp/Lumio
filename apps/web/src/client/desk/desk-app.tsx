import { useResource } from "./resources.ts";
import { CurrentDesk, deskColor } from "./current-desk.tsx";
import {Discussion} from "./discussion.tsx";
import {pendingReplies,pendingSpeech,speechKey,discussionMaxWidth,discussionWidth,type DiscussionView,type LiveAnswer,type ReplyChoice} from "./discussion-model.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArchivedTopics, TopicCard, TopicDialog } from "./topic-panel.tsx";
import type { DeskState, DeskTopic, TopicCommand, Notice, ResourceRef } from "@lumio/schema";
import { Inbox, Layers, LayoutGrid, Plus, Search, Settings } from "lucide-react";
import type { Session } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { drafts } from "../drafts.ts";
import type { SetInterface } from "../frontend.ts";
import { t } from "../i18n.ts";
import { LiveData, settled, type LiveSnapshot, type LiveSource } from "../live-data.ts";
import { onTheme, resolvedTheme } from "../theme.ts";
import { needsYouCount, pendingNotices, visibleDecisions } from "../workbench-data.ts";
import { ContextInspectorModal } from "./context-inspector-modal.tsx";
import { HomeSheet } from "./home-sheet.tsx";
import type { SnappedSelection, ViewportExcerpt } from "./fuzzy-selection.ts";
import { studying, useResearch } from "./research.tsx";
import { NoteSheet } from "./note-sheet.tsx";
import { BringToDeskModal, CornerTrayPopover, DeskOverview, DeskQuickSettings, DeskSwitcherPopover } from "./overlays.tsx";
import { RightSheetBody } from "./right-sheet.tsx";
import {
  addPrimaryPaper,
  buildDeskSlots,
  computePaneWidths,
  computeTargetScrollLeft,
  currentDeskSlot,
  isSinglePane,
  loadPersistedDesks,
  MAX_PRIMARY_DOCS,
  paperKey,
  reorderPrimaryPapers,
  resolveScrolledSlotId,
  resolveTargetSlotIndex,
  savePersistedDesks,
  SPINE_WIDTH,
  type DeskDecision,
  type DeskModel,
  type PaneRole,
  type PaperRef,
  type RightSheetPayload,
} from "./state.ts";
import { SummarySheet } from "./summary-sheet.tsx";
import { TaskSheet } from "./task-sheet.tsx";
import { WhisperBar } from "./whisper-bar.tsx";

const ANIM_MS = 320;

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
  const [chatOpen,setChatOpen]=useState(false);
  const readViewportWidth = () => Math.max(320, Math.round(document.documentElement.clientWidth || window.innerWidth));
  const [screen,setScreen]=useState(readViewportWidth);
  const [preferred,setPreferred]=useState(()=>drafts().read<number>("discussion.width")??410);
  const [view,setView]=useState<DiscussionView>("all");
  const [target,setTarget]=useState<ReplyChoice|undefined>(()=>drafts().read<ReplyChoice>("discussion.target"));
  const [jobTarget,setJobTarget]=useState<string>();
  const [unread,setUnread]=useState<Set<string>>(()=>new Set());
  const arrived=useCallback((id:string)=>setUnread(prev=>prev.has(id)?prev:new Set([...prev,id])),[]);
  const read=useCallback((id:string)=>setUnread(prev=>{if(!prev.has(id))return prev;const next=new Set(prev);next.delete(id);return next}),[]);
  const rail=discussionWidth(screen,Number.isFinite(preferred)?preferred:410);
  const inset=chatOpen?rail.inset:0;
  const vw=Math.max(320,screen-inset);
  const singlePane=isSinglePane(vw);
  const [openAt,setOpenAt]=useState<string>();
  const closeDiscussion=()=>{setChatOpen(false);setOpenAt(undefined);setCue("")};
  useEffect(()=>{ if(target)drafts().write("discussion.target",target);else drafts().remove("discussion.target") },[target]);


  const hubKey = typeof location !== "undefined" ? location.origin : "local";
  const persisted = useMemo(() => loadPersistedDesks(hubKey), [hubKey]);
  const [topics, setTopics] = useState<DeskTopic[]>([]);
  const [topicDialog, setTopicDialog] = useState(false);
  const [modern, setModern] = useState(false);
  const [deskPapers, setDeskPapers] = useState<Record<string, PaperRef[]>>(() => persisted.desks);
  const [activeDeskId, setActiveDeskId] = useState<string>(() => persisted.activeDeskId ?? "");
  const [rightSheets, setRightSheets] = useState<Record<string, RightSheetPayload | undefined>>({});
  const [exitingKeys, setExitingKeys] = useState<Set<string>>(() => new Set());
  const [activePrimaryByDesk, setActivePrimaryByDesk] = useState<Record<string, string>>({});
  const [activeSlotByDesk, setActiveSlotByDesk] = useState<Record<string, string>>({});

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
  const workVersion = JSON.stringify([chatVersion, jobs.filter(j=>j.spec.source?.task).map(j=>[j.spec.id,j.status])]);
  const research=useResearch(session,conversationId,workVersion,liveChat?.input.request_id,arrived);
  const seenKey = "discussion.work." + conversationId;
  const [seenJobs, setSeenJobs] = useState<string[]>([]);
  useEffect(() => { setSeenJobs(drafts().read<string[]>(seenKey) ?? []); }, [seenKey]);
  const pending = research.utterances ? [] : pendingReplies(research.work, seenJobs);
  const speech = pendingSpeech(research.utterances, seenJobs);
  const unseen = new Set([...unread, ...speech.map(speechKey)]);
  const dismissJob = useCallback((job:string) => {
    const prior = drafts().read<string[]>(seenKey) ?? [];
    if (prior.includes(job)) return;
    const next = [job, ...prior].slice(0,80);
    drafts().write(seenKey,next);
    setSeenJobs(next);
  }, [seenKey]);
  function showJob(jobId:string,title:string) {
    dismissJob(jobId);
    const afterId=activePrimaryKey??"summary";
    if(!rail.inset)closeDiscussion();
    openRightSheet(activeDesk.id,afterId,{kind:"job",jobId,title,afterPrimaryId:afterId});
  }
  const [scrubbingWs, setScrubbingWs] = useState(false);
  const [scrubY, setScrubY] = useState<number>();
  const [draggingSpineKey, setDraggingSpineKey] = useState<string>();
  const [selection, setSelection] = useState<SnappedSelection>();
  const [viewportExcerpt, setViewportExcerpt] = useState<ViewportExcerpt>();

  const stripRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const sheetTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const programmaticUntil = useRef(0);
  const scrollSettleTimer = useRef<number | undefined>(undefined);
  const hubHydratedRef = useRef(false);
  const hubUpdatedRef = useRef<string | undefined>(undefined);
  const hubRevisionRef = useRef<number>(0);
  const skipNextHubSaveRef = useRef(false);
  const wsNavRef = useRef<HTMLElement | null>(null);
  const wsScrubRectRef = useRef<DOMRect | null>(null);
  const spineDragRef = useRef<{ deskId: string; paperKey: string; startX: number; moved: boolean } | null>(null);
  const spineJustDraggedRef = useRef(false);
  const name = humans[0] ?? t("Me");

  const blockArrival = useRef(false);
  const openedProject = useRef(false);
  blockArrival.current = topicDialog || overviewOpen || cmdOpen || trayOpen || settingsOpen || deskMenuOpen;
  const receive = useCallback((remote: DeskState, follow: boolean) => {
    if (session.signal.aborted || remote.revision < hubRevisionRef.current) return;
    if (remote.revision > hubRevisionRef.current) {
      hubRevisionRef.current = remote.revision;
      hubUpdatedRef.current = remote.updated;
      skipNextHubSaveRef.current = true;
      setTopics(remote.topics ?? []);
      setDeskPapers(remote.desks);
      const open = new Set(remote.topics?.filter(topic => !topic.archived).map(t => t.id));
      setActiveDeskId(old => old.startsWith("desk_") && !open.has(old) ? "free" : old);
      setRightSheets(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !id.startsWith("desk_") || open.has(id))));
    }
    if (follow && remote.active_desk && !dirty.size) setActiveDeskId(remote.active_desk);
  }, [session, dirty]);
  const refresh = useCallback(
    (sources?: readonly LiveSource[]) => {
      if (sources) live.invalidate(sources);
      const read = live.read(sources ? 0 : 1500);
      setRevision(v => v + 1);
      void read.snapshot.then(value => {
        if (!session.signal.aborted && live.isCurrent(read)) setSnapshot(value);
      });
      void session.client.deskState().then(remote => {
        if (session.signal.aborted) return;
        const firstSync = !hubHydratedRef.current;
        hubHydratedRef.current = true;
        setModern(session.client.supportsTopics());
        if (remote.revision > hubRevisionRef.current) {
          const legacyLanding = firstSync && !openedProject.current && session.client.supportsTopics() &&
            remote.active_desk?.startsWith("prj_");
          receive(remote, firstSync && !openedProject.current && !legacyLanding);
          if (legacyLanding) setActiveDeskId("free");
        } else if (firstSync && remote.revision === 0 && Object.keys(deskPapers).length > 0) {
          void session.client.saveDeskState({
            ...(activeDeskId ? { active_desk: activeDeskId } : {}),
            desks: deskPapers,
            expected_revision: 0,
          }).then(saved => {
            hubRevisionRef.current = saved.revision;
            if (saved.updated) hubUpdatedRef.current = saved.updated;
          }).catch(() => {});
        }
      }).catch(() => {
        hubHydratedRef.current = true;
      });
      void session.client.search("", { limit: 4 }).then(res => {
        if (!session.signal.aborted) {
          setRecentNotes(res.hits.map(h => ({ kind: "note", id: h.note.id ?? h.note.path, title: h.note.title })));
        }
      }).catch(() => {});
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
      window.clearTimeout(scrollSettleTimer.current);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      vv?.removeEventListener("resize", onResize);
    };
  }, [refresh]);

  useEffect(() => {
    document.title = t("{0} · Lumio", t("Paper desk"));
  }, []);

  // Old projects remain accessible without populating the desk switcher.
  const desks: DeskModel[] = useMemo(() => {
    const list: DeskModel[] = topics.filter(topic => !topic.archived).map(topic => ({
      id:topic.id, topic, name:topic.title, primaryDocs:deskPapers[topic.id] ?? [],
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

  const runningJobCount = useMemo(
    () => jobs.filter(j => j.status === "running" || j.status === "queued").length,
    [jobs],
  );

  const activeDeskIdx = Math.max(0, desks.findIndex(d => d.id === (activeDeskId || (modern ? "free" : desks[0]?.id))));
  const activeDesk = desks[activeDeskIdx] ?? desks[0]!;
  const activeRightSheet = rightSheets[activeDesk.id];
  const activeSlots = useMemo(
    () => buildDeskSlots(activeDesk.id, activeDesk.primaryDocs, activeRightSheet),
    [activeDesk.id, activeDesk.primaryDocs, activeRightSheet],
  );
  const activeRoles = useMemo<PaneRole[]>(() => activeSlots.map(s => s.kind), [activeSlots]);
  const activeSlotId = currentDeskSlot(activeSlots, activeSlotByDesk[activeDesk.id], activePrimaryByDesk[activeDesk.id]);
  const layoutKey = JSON.stringify([activeDesk.id, vw, activeSlots.map(slot => slot.id)]);

  const saving = useRef<Promise<void> | undefined>(undefined);
  const pendingLayout = useRef<(() => Promise<void>) | undefined>(undefined);
  useEffect(() => {
    savePersistedDesks(hubKey, { version: 1, activeDeskId: activeDesk.id, desks: deskPapers });
    if (!hubHydratedRef.current || (activeDeskId.startsWith("prj_") && activeDeskId!==activeDesk.id)) return;
    if (skipNextHubSaveRef.current) {
      skipNextHubSaveRef.current = false;
      return;
    }
    const flush = async () => {
      if (saving.current) await saving.current;
      if (pendingLayout.current !== flush) return;
      pendingLayout.current = undefined;
      const write = session.client.saveDeskState({
        active_desk: activeDesk.id, desks: deskPapers, expected_revision: hubRevisionRef.current,
      }).then(saved => {
        if (saved.revision <= hubRevisionRef.current) return;
        hubRevisionRef.current = saved.revision;
        hubUpdatedRef.current = saved.updated;
      }).catch(async () => { receive(await session.client.deskState(), false); });
      saving.current = write;
      try { await write; } finally { saving.current = undefined; }
    };
    pendingLayout.current = flush;
    const timer = window.setTimeout(() => { void flush().catch(() => setCue("布局尚未同步")); }, 500);
    return () => {
      window.clearTimeout(timer);
      if (pendingLayout.current === flush) pendingLayout.current = undefined;
    };
  }, [hubKey, activeDesk.id, deskPapers, session, receive]);

  async function changeTopic(action: TopicCommand["action"]) {
    if (dirty.size && (action.op === "open" || action.op === "close" || action.op === "archive" || action.op === "home"))
      throw Error("请先保存正在编辑的内容");
    await pendingLayout.current?.();
    await saving.current;
    try {
      const state = await session.client.topicCommand({
        request_id: newRequestId("topic"), expected_revision:hubRevisionRef.current, action,
      });
      receive(state, action.op === "open" || action.op === "close" || action.op === "archive");
      if (action.op === "home") {
        const homeKey = paperKey({ kind: "note", id: action.home });
        setActivePrimaryByDesk(prev => ({ ...prev, [action.id]: homeKey }));
        setActiveSlotByDesk(prev => ({ ...prev, [action.id]: homeKey }));
        setRightSheets(prev => ({ ...prev, [action.id]: undefined }));
        pendingScroll.current = { deskId: action.id, slotId: homeKey, smooth: false };
      }
      setTopicDialog(false);
    } catch (error) {
      refresh();
      throw error;
    }
  }

  // Helper to scroll a desk strip cleanly to a pane index
  const scrollDeskToIndex = useCallback((deskId: string, roles: readonly PaneRole[], targetIdx: number, smooth = true) => {
    const strip = stripRefs.current[deskId];
    if (!strip) return;
    const width = strip.clientWidth || vw;
    const widths = computePaneWidths(roles, width);
    const targetLeft = computeTargetScrollLeft(widths, targetIdx, width);
    programmaticUntil.current = performance.now() + (smooth ? 480 : 120);
    strip.scrollTo({ left: targetLeft, behavior: smooth ? "smooth" : "instant" });
  }, [vw]);

  const focusSlot = useCallback((deskId: string, slotId: string, roles: readonly PaneRole[], targetIdx: number, isPrimary: boolean, smooth = true) => {
    setActiveSlotByDesk(prev => (prev[deskId] === slotId ? prev : { ...prev, [deskId]: slotId }));
    if (isPrimary) {
      setActivePrimaryByDesk(prev => (prev[deskId] === slotId ? prev : { ...prev, [deskId]: slotId }));
    }
    scrollDeskToIndex(deskId, roles, targetIdx, smooth);
  }, [scrollDeskToIndex]);

  // Restore exact reading position on desk switch, rotation, Split View resize,
  // discussion dock/undock, initial hydration, and programmatic focus changes.
  const lastLayout = useRef("");
  const pendingScroll = useRef<{ deskId: string; slotId: string; smooth: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    if (!stripRefs.current[activeDesk.id]) return;
    const pending = pendingScroll.current?.deskId === activeDesk.id ? pendingScroll.current : undefined;
    if (!pending && lastLayout.current === layoutKey) return;
    if (pending) pendingScroll.current = undefined;
    lastLayout.current = layoutKey;
    const index = resolveTargetSlotIndex(activeSlots, pending?.slotId ?? activeSlotId, vw, activePrimaryByDesk[activeDesk.id]);
    scrollDeskToIndex(activeDesk.id, activeRoles, index, pending?.smooth ?? false);
  }, [layoutKey, activeDesk.id, activeSlots, activeRoles, activeSlotId, activePrimaryByDesk, vw, scrollDeskToIndex]);

  // Rotation can hide the current tab even when both orientations use one pane.
  useLayoutEffect(() => {
    sheetTabRefs.current[activeSlotId]?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [layoutKey, activeSlotId]);

  const takeOverScroll = () => {
    programmaticUntil.current = 0;
    window.clearTimeout(scrollSettleTimer.current);
  };
  useEffect(() => () => window.clearTimeout(scrollSettleTimer.current), [layoutKey]);

  const handleStripScroll = useCallback((deskId: string, strip: HTMLDivElement) => {
    if (performance.now() < programmaticUntil.current) return;
    window.clearTimeout(scrollSettleTimer.current);
    scrollSettleTimer.current = window.setTimeout(() => {
      if (performance.now() < programmaticUntil.current) return;
      const width = strip.clientWidth || vw;
      const widths = computePaneWidths(activeRoles, width);
      const currentSlot = activeSlotId;
      const nextSlot = resolveScrolledSlotId(activeSlots, widths, strip.scrollLeft, width, currentSlot);
      if (!nextSlot || nextSlot === currentSlot) return;
      setActiveSlotByDesk(prev => (prev[deskId] === nextSlot ? prev : { ...prev, [deskId]: nextSlot }));
      const matched = activeSlots.find(s => s.id === nextSlot);
      if (matched?.kind === "primary") {
        setActivePrimaryByDesk(prev => (prev[deskId] === nextSlot ? prev : { ...prev, [deskId]: nextSlot }));
      }
    }, 120);
  }, [vw, activeRoles, activeSlots, activeSlotId]);

  const updatePaperTitle = useCallback((deskId: string, paper: PaperRef, nextTitle: string) => {
    setDeskPapers(prev => {
      const list = prev[deskId];
      if (!list) return prev;
      const key = paperKey(paper);
      if (!list.some(item => paperKey(item) === key && item.title !== nextTitle)) return prev;
      return { ...prev, [deskId]: list.map(item => (paperKey(item) === key ? { ...item, title: nextTitle } : item)) };
    });
  }, []);

  const addPrimary = useCallback((deskId: string, paper: PaperRef) => {
    const desk = desks.find(d => d.id === deskId);
    const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
    const res = addPrimaryPaper(base, paper);
    if (res.full) {
      setCue(`每张桌子最多放 ${MAX_PRIMARY_DOCS} 篇主文档，请先点某篇纸张右上角的「收离桌面」腾出位置。`);
      return;
    }
    setDeskPapers(prev => {
      const next = addPrimaryPaper(prev[deskId] ?? base, paper);
      return next.added ? { ...prev, [deskId]: next.list } : prev;
    });
    const key = paperKey(paper);
    pendingScroll.current = { deskId, slotId: key, smooth: true };
    setActivePrimaryByDesk(prev => ({ ...prev, [deskId]: key }));
    setActiveSlotByDesk(prev => ({ ...prev, [deskId]: key }));
  }, [desks, deskPapers]);

  const putAwayPrimary = useCallback((deskId: string, paper: PaperRef) => {
    const key = paperKey(paper);
    const exitId = `${deskId}:${key}`;
    setExitingKeys(prev => new Set(prev).add(exitId));
    setTimeout(() => {
      const desk = desks.find(d => d.id === deskId);
      const base = deskPapers[deskId] ?? desk?.primaryDocs ?? [];
      const removedIdx = base.findIndex(item => paperKey(item) === key);
      const remaining = base.filter(item => paperKey(item) !== key);
      const neighbor = remaining[Math.max(0, removedIdx - 1)] ?? remaining[0];
      const fallbackSlot = neighbor ? paperKey(neighbor) : "summary";
      setDeskPapers(prev => {
        const cur = prev[deskId] ?? base;
        return { ...prev, [deskId]: cur.filter(item => paperKey(item) !== key) };
      });
      setRightSheets(prev => (prev[deskId]?.afterPrimaryId === key ? { ...prev, [deskId]: undefined } : prev));
      setActiveSlotByDesk(prev => (prev[deskId] === key ? { ...prev, [deskId]: fallbackSlot } : prev));
      setActivePrimaryByDesk(prev => {
        if (prev[deskId] !== key) return prev;
        if (neighbor) return { ...prev, [deskId]: paperKey(neighbor) };
        const next = { ...prev };
        delete next[deskId];
        return next;
      });
      setExitingKeys(prev => {
        const next = new Set(prev);
        next.delete(exitId);
        return next;
      });
      setCue(`已将《${paper.title ?? paper.id}》收离桌面（文件仍安全保存在知识库中，随时按 ⌘K 拿回）。`);
    }, ANIM_MS);
  }, [desks, deskPapers]);

  const openRightSheet = useCallback((deskId: string, afterPrimaryId: string, payload: RightSheetPayload) => {
    setRightSheets(prev => ({ ...prev, [deskId]: payload }));
    if (afterPrimaryId !== "summary") {
      setActivePrimaryByDesk(prev => ({ ...prev, [deskId]: afterPrimaryId }));
    }
    setActiveSlotByDesk(prev => ({ ...prev, [deskId]: "reference" }));
    pendingScroll.current = { deskId, slotId: "reference", smooth: true };
  }, []);

  const closeRightSheet = useCallback((deskId: string) => {
    const exitId = `${deskId}:ref`;
    const fallbackSlot = rightSheets[deskId]?.afterPrimaryId ?? "summary";
    setExitingKeys(prev => new Set(prev).add(exitId));
    setTimeout(() => {
      setRightSheets(prev => ({ ...prev, [deskId]: undefined }));
      setActiveSlotByDesk(prev => (prev[deskId] === "reference" ? { ...prev, [deskId]: fallbackSlot } : prev));
      setExitingKeys(prev => {
        const next = new Set(prev);
        next.delete(exitId);
        return next;
      });
    }, ANIM_MS);
  }, [rightSheets]);

  const promoteRightSheet = useCallback((deskId: string) => {
    const sheet = rightSheets[deskId];
    if (!sheet || sheet.kind !== "ref") return;
    closeRightSheet(deskId);
    addPrimary(deskId, sheet.paper);
  }, [rightSheets, closeRightSheet, addPrimary]);

  // Keyboard shortcuts: ⌘K, Esc (Overview), Option+Up/Down (physical vertical desk slide)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCmdOpen(v => !v);
        setDeskMenuOpen(false);
        setTrayOpen(false);
        setSettingsOpen(false);
        return;
      }
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable));
      if (event.key === "Escape") {
        if (cmdOpen) { setCmdOpen(false); return; }
        if (deskMenuOpen) { setDeskMenuOpen(false); return; }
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
      // Alt+W (Option+W on macOS uses event.code === "KeyW"): close right sheet first, else put away active primary paper
      if (event.altKey && !event.metaKey && !event.ctrlKey && (event.code === "KeyW" || event.key.toLowerCase() === "w")) {
        event.preventDefault();
        if (rightSheets[activeDesk.id]) {
          closeRightSheet(activeDesk.id);
        } else {
          const curKey = activePrimaryByDesk[activeDesk.id] ?? (activeDesk.primaryDocs[0] ? paperKey(activeDesk.primaryDocs[0]) : undefined);
          const curPaper = activeDesk.primaryDocs.find(d => paperKey(d) === curKey) ?? activeDesk.primaryDocs[0];
          if (curPaper) putAwayPrimary(activeDesk.id, curPaper);
        }
      }
      // [ and ] switch focus left/right across open primary papers
      if (!event.altKey && !event.metaKey && !event.ctrlKey && (event.key === "[" || event.key === "]")) {
        const docs = activeDesk.primaryDocs;
        if (docs.length > 0) {
          event.preventDefault();
          const curKey = activePrimaryByDesk[activeDesk.id] ?? paperKey(docs[0]!);
          const curIdx = Math.max(0, docs.findIndex(d => paperKey(d) === curKey));
          const nextIdx = event.key === "]" ? Math.min(docs.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
          const nextPaper = docs[nextIdx];
          if (nextPaper) {
            const nextKey = paperKey(nextPaper);
            const slotIdx = activeSlots.findIndex(s => s.id === nextKey);
            if (slotIdx >= 0) focusSlot(activeDesk.id, nextKey, activeRoles, slotIdx, true, true);
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chatOpen, inspectorOpen, cmdOpen, deskMenuOpen, trayOpen, settingsOpen, overviewOpen, desks, activeDeskIdx, activeDesk, activeSlots, activeRoles, activePrimaryByDesk, rightSheets, closeRightSheet, putAwayPrimary, focusSlot]);

  // Real live decisions & unread notices for the Corner Tray
  const tasks = (snapshot && settled(snapshot.tasks)) || [];
  const visible = snapshot && visibleDecisions(snapshot, tasks);
  const decisions: DeskDecision[] = [
    ...(visible?.approvals ?? []).map(item => ({ type: "proposal", item }) satisfies DeskDecision),
    ...(visible?.rounds ?? []).map(item => ({
      type: "round",
      item,
      taskTitle: tasks.find(task => task.id === item.task)?.title,
    }) satisfies DeskDecision),
    ...(visible?.liveRequests ?? []).map(item => ({
      type: "live",
      item,
      taskTitle: tasks.find(task => task.id === item.task)?.title,
    }) satisfies DeskDecision),
  ];
  const notices = pendingNotices((snapshot && settled(snapshot.notices)) || []);
  const cornerCount = (snapshot ? needsYouCount(snapshot) : 0) + notices.length;

  // Live focus for the Whisper Bar Assistant
  const activePrimaryPaper = activeDesk.primaryDocs.find(d => paperKey(d) === activePrimaryByDesk[activeDesk.id]) ?? activeDesk.primaryDocs[0];
  const activePrimaryKey = activePrimaryPaper && paperKey(activePrimaryPaper);
  const assistantFocus: ResourceRef | undefined = activePrimaryPaper
    ? {
        module: activePrimaryPaper.kind === "note" ? "knowledge" : "work",
        id: activePrimaryPaper.id,
        label: activePrimaryPaper.title ?? activePrimaryPaper.id,
      }
    : activeDesk.project
      ? { module: "work", id: activeDesk.project.id, label: activeDesk.project.title }
      : undefined;

  const right = rightSheets[activeDesk.id];
  const reference = right?.kind === "ref" ? right.paper : undefined;
  useEffect(() => {
    setSelection(prev => prev?.docId === assistantFocus?.id ? prev : undefined);
    setViewportExcerpt(prev => prev?.docId === assistantFocus?.id ? prev : undefined);
  }, [activeDesk.id, assistantFocus?.id]);

  const setDirtyKey = useCallback((key: string, value: boolean) => {
    if (value) dirty.add(key); else dirty.delete(key);
  }, [dirty]);

  function handleOpenNotice(notice: Notice) {
    void session.client.readNotices(newRequestId("notice"), [notice.id]).then(() => refresh(["notices"])).catch(() => {});
    const sub = notice.subject;
    if (sub?.module === "knowledge" && sub.id) {
      const afterId = activePrimaryKey ?? "summary";
      openRightSheet(activeDesk.id, afterId, { kind: "ref", paper: { kind: "note", id: sub.id }, sourceTitle: "桌角提醒", afterPrimaryId: afterId });
    } else if (sub?.module === "work" && sub.id?.startsWith("task_")) {
      const afterId = activePrimaryKey ?? "summary";
      openRightSheet(activeDesk.id, afterId, { kind: "ref", paper: { kind: "task", id: sub.id }, sourceTitle: "桌角提醒", afterPrimaryId: afterId });
    }
  }

  function handleSignOut() {
    if (dirty.size && !window.confirm(t("Sign out?"))) return;
    drafts().clear();
    signOut();
  }

  function selectDeskByClientY(clientY: number) {
    const nav = wsNavRef.current;
    if (!nav || desks.length === 0) return;
    const rect = wsScrubRectRef.current ?? nav.getBoundingClientRect();
    if (rect.height <= 0) return;
    const rootTop = nav.closest(".pd-root")?.getBoundingClientRect().top ?? 0;
    const clampedY = Math.max(rect.top, Math.min(rect.bottom, clientY));
    setScrubY(Math.max(48, clampedY - rootTop));
    const ratio = Math.max(0, Math.min(0.9999, (clampedY - rect.top) / rect.height));
    const idx = Math.min(desks.length - 1, Math.max(0, Math.floor(ratio * desks.length)));
    const target = desks[idx];
    if (target) {
      setOverviewOpen(false);
      setDeskMenuOpen(false);
      setActiveDeskId(target.id);
    }
  }

  return (
    <div
      className="pd-root pd-workbench h-full w-full overflow-hidden"
      data-discussion={chatOpen?(inset?"dock":"overlay"):undefined}
      data-single-pane={singlePane?"true":undefined}
      style={{
        "--discussion-inset": inset + "px",
        "--discussion-width": rail.width + "px",
        "--current-desk-color": deskColor(activeDesk.id),
      } as React.CSSProperties}
      onClick={e => {
        if (!selection || e.detail > 1) return;
        const el = e.target as HTMLElement | null;
        if (el?.closest(".pd-whisper-wrap")) return;
        const text = window.getSelection()?.toString().trim() ?? "";
        if (!text) setSelection(undefined);
      }}
    >
      {/* Left Floating Vertical Workspace Switcher (wide desks with 2+ desks; touch/narrow uses HUD switcher) */}
      {desks.length > 1 && (
        <nav
          ref={wsNavRef}
          className={`pd-float-ws ${scrubbingWs ? "scrubbing" : ""}`}
          aria-label="纵向工作桌"
          onPointerDown={e => {
            wsScrubRectRef.current = e.currentTarget.getBoundingClientRect();
            e.currentTarget.setPointerCapture(e.pointerId);
            setScrubbingWs(true);
            selectDeskByClientY(e.clientY);
          }}
          onPointerMove={e => {
            if (!scrubbingWs) return;
            selectDeskByClientY(e.clientY);
          }}
          onPointerUp={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            wsScrubRectRef.current = null;
            setScrubbingWs(false);
            setScrubY(undefined);
          }}
          onPointerCancel={() => {
            wsScrubRectRef.current = null;
            setScrubbingWs(false);
            setScrubY(undefined);
          }}
        >
          {desks.map((desk, idx) => (
            <button
              key={desk.id}
              type="button"
              data-label={`${String(idx + 1).padStart(2, "0")} · ${desk.name}`}
              aria-label={desk.name}
              aria-current={idx === activeDeskIdx ? "true" : undefined}
              onClick={() => {
                setOverviewOpen(false);
                setDeskMenuOpen(false);
                setActiveDeskId(desk.id);
              }}
              className={`pd-ws-hit ${idx === activeDeskIdx ? "active" : ""}`}
            >
              <span className="pd-ws-dot" />
            </button>
          ))}
        </nav>
      )}
      {scrubbingWs && scrubY !== undefined && (
        <div className="pd-ws-scrub-tag" style={{ top: `${scrubY}px` }}>
          {String(activeDeskIdx + 1).padStart(2, "0")} · {activeDesk.name}
        </div>
      )}

      {/* Architectural Top Studio Bar */}
      {topicDialog && <TopicDialog current={activePrimaryPaper} projects={projects} tasks={tasks} session={session}
        change={changeTopic} dismiss={() => setTopicDialog(false)} legacy={id => { setTopicDialog(false); setActiveDeskId(id); }} />}
      <header className="pd-topbar pd-top-center">
        <div className="pd-topbar-left">
          <img src="/assets/icon.svg" alt="" aria-hidden="true" className="pd-brand-dot" />
          <CurrentDesk
            desk={activeDesk}
            expanded={deskMenuOpen}
            showMenuHint={desks.length > 1 || modern}
            onClick={() => {
              setDeskMenuOpen(v => !v);
              setTrayOpen(false);
              setSettingsOpen(false);
            }}
          />
          {modern && (
            <button
              type="button"
              className="pd-hud-pill pd-hud-secondary"
              onClick={() => { setDeskMenuOpen(false); setTopicDialog(true); }}
            >
              <Plus size={14} strokeWidth={1.6} />
              <span>主题</span>
            </button>
          )}
        </div>

        <div className="pd-topbar-center">
          <button
            type="button"
            onClick={() => { setCmdOpen(true); setDeskMenuOpen(false); setTrayOpen(false); setSettingsOpen(false); }}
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
            onClick={() => { setCmdOpen(true); setDeskMenuOpen(false); setTrayOpen(false); setSettingsOpen(false); }}
            className="pd-hud-pill pd-hud-search-compact"
          >
            <Search size={15} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            title={overviewOpen ? "返回桌面 (Esc)" : "鸟瞰全部书桌 (Esc)"}
            onClick={() => { setOverviewOpen(v => !v); setDeskMenuOpen(false); setTrayOpen(false); setSettingsOpen(false); }}
            className={`pd-hud-pill pd-hud-overview ${overviewOpen ? "is-active" : "pd-hud-secondary"}`}
          >
            <LayoutGrid size={15} strokeWidth={1.6} />
            <span>{overviewOpen ? "返回桌面" : "鸟瞰"}</span>
          </button>
          <button
            type="button"
            aria-expanded={trayOpen}
            onClick={() => { setTrayOpen(v => !v); setDeskMenuOpen(false); setSettingsOpen(false); }}
            className={`pd-hud-pill ${trayOpen ? "is-active" : ""}`}
          >
            <span className="relative inline-flex items-center">
              <Inbox size={15} strokeWidth={1.6} />
              {(cornerCount > 0 || runningJobCount > 0) && (
                <span
                  className={`absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full ${runningJobCount > 0 && decisions.length === 0 ? "animate-pulse" : ""}`}
                  style={{
                    background:
                      decisions.length > 0
                        ? "var(--pd-crimson)"
                        : runningJobCount > 0
                          ? "var(--pd-sage)"
                          : "var(--pd-ochre)",
                  }}
                />
              )}
            </span>
            <span className="pd-hud-label-sm">桌角</span>
            {cornerCount > 0 ? (
              <span className={`pd-hud-count pd-hud-detail ${decisions.length > 0 ? "is-crimson" : ""}`}>{cornerCount}</span>
            ) : runningJobCount > 0 ? (
              <span className="pd-hud-count pd-hud-detail is-sage">{runningJobCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            aria-expanded={inspectorOpen}
            onClick={() => { setInspectorOpen(v => !v); setDeskMenuOpen(false); setTrayOpen(false); setSettingsOpen(false); }}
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
            onClick={() => { setSettingsOpen(v => !v); setDeskMenuOpen(false); setTrayOpen(false); }}
            className={`pd-hud-pill pd-hud-settings shrink-0 ${settingsOpen ? "is-active" : ""}`}
          >
            <Settings size={15} strokeWidth={1.6} />
          </button>
        </div>
      </header>

      {/* Physical Vertical Desk Stack */}
      <div className={`pd-viewport ${overviewOpen ? "in-overview" : ""}`}>
        <div
          className="pd-track"
          style={{ transform: `translateY(-${activeDeskIdx * 100}%)`, height: "100%" }}
        >
          {desks.map((desk, dIdx) => {
            // P1 perf fix: only mount full interactive sheets for the active desk; keep lightweight shell for offscreen desks!
            if (dIdx !== activeDeskIdx) {
              return (
                <section key={desk.id} className="pd-desk-row" aria-hidden="true">
                  <div className="pd-strip bg-[var(--pd-paper)]" />
                </section>
              );
            }
            const rightSheet = activeRightSheet;
            const slots = activeSlots;
            const roles = activeRoles;
            const widths = computePaneWidths(roles, vw);
            const total = slots.length;
            const showSheetRail = singlePane && total > 1;

            return (
              <section
                key={desk.id}
                className="pd-desk-row"
                data-single-pane={singlePane ? "true" : undefined}
                data-has-sheet-rail={showSheetRail ? "true" : undefined}
              >
                {showSheetRail && (
                  <div className="pd-sheet-rail" role="group" aria-label="本桌纸张">
                    {slots.map((slot, sIdx) => {
                      const isCurrent = activeSlotId === slot.id;
                      const tabNum =
                        slot.kind === "summary"
                          ? "00"
                          : slot.kind === "primary"
                            ? `0${slot.num}`
                            : slot.payload.kind === "approval"
                              ? "审"
                              : slot.payload.kind === "job"
                                ? "产"
                                : "参";
                      const tabLabel =
                        slot.kind === "summary"
                          ? "状态卡"
                          : slot.kind === "primary"
                            ? slot.paper.title ?? slot.paper.id
                            : slot.payload.kind === "approval"
                              ? "待决定"
                              : slot.payload.kind === "job"
                                ? slot.payload.title ?? "执行记录"
                                : slot.payload.paper.title ?? slot.payload.paper.id;
                      const refKind =
                        slot.kind === "reference"
                          ? slot.payload.kind === "approval"
                            ? "kind-approval"
                            : slot.payload.kind === "job"
                              ? "kind-job"
                              : "kind-ref"
                          : "";
                      return (
                        <button
                          key={slot.key}
                          ref={el => { sheetTabRefs.current[slot.id] = el; }}
                          type="button"
                          aria-pressed={isCurrent}
                          aria-current={isCurrent ? "true" : undefined}
                          onClick={() => focusSlot(desk.id, slot.id, roles, sIdx, slot.kind === "primary", true)}
                          className={`pd-sheet-tab ${refKind} ${isCurrent ? "active" : ""}`}
                        >
                          <span className="pd-sheet-tab-num">{tabNum}</span>
                          <span className="pd-sheet-tab-label">{tabLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                <div
                  className="pd-strip"
                  ref={el => { stripRefs.current[desk.id] = el; }}
                  onPointerDownCapture={takeOverScroll}
                  onWheelCapture={takeOverScroll}
                  onScroll={e => handleStripScroll(desk.id, e.currentTarget)}
                >
                  {slots.map((slot, sIdx) => {
                    const w = widths[sIdx] ?? 540;
                    const leftOffset = singlePane ? 0 : sIdx * SPINE_WIDTH;
                    const rightSpines = singlePane ? 0 : (total - 1 - sIdx) * SPINE_WIDTH;
                    const isExiting = exitingKeys.has(slot.key);
                    const style = {
                      "--slot-w": `${w}px`,
                      "--sticky-left": `${leftOffset}px`,
                      "--sticky-right": `${rightSpines - w + (singlePane ? 0 : SPINE_WIDTH)}px`,
                      "--z": String(sIdx + 1),
                    } as React.CSSProperties;

                    if (slot.kind === "summary") {
                      const isSummaryActive = activeSlotId === "summary";
                      return (
                        <article
                          key={slot.key}
                          onPointerDownCapture={() => {
                            if (activeSlotByDesk[desk.id] !== "summary") {
                              setActiveSlotByDesk(prev => ({ ...prev, [desk.id]: "summary" }));
                            }
                          }}
                          className={`pd-pane summary ${isSummaryActive ? "active" : ""}`}
                          style={style}
                        >
                          <button
                            type="button"
                            className="pd-spine"
                            onClick={() => focusSlot(desk.id, "summary", roles, sIdx, false, true)}
                          >
                            <span className="pd-spine-num">00</span>
                            <span className="pd-spine-title">{desk.name} · 状态卡</span>
                            <span className="pd-spine-dot" />
                          </button>
                          <div className="pd-pane-content">
                            {desk.topic ? <TopicCard conversation={conversationId} topic={desk.topic} papers={desk.primaryDocs} session={session}
                              jobs={jobs}
                              runsUnavailable={activeJobs.error !== undefined || snapshot?.tasks.status === "rejected"}
                              runsLoading={activeJobs.loading || !snapshot}
                              showRun={(jobId, title) => {
                                const afterId = activePrimaryKey ?? "summary";
                                openRightSheet(desk.id, afterId, {kind:"job", jobId, title, afterPrimaryId:afterId});
                              }}
                              tasks={tasks} change={changeTopic} refresh={() => refresh(["tasks", "notices"])}
                              open={paper => addPrimary(desk.id,paper)}
                              showTask={paper => {
                                const afterId = activePrimaryKey ?? "summary";
                                openRightSheet(desk.id,afterId,{kind:"ref",paper,sourceTitle:desk.name,afterPrimaryId:afterId});
                              }}
                              version={JSON.stringify([desk.topic,desk.primaryDocs, tasks.map(t => [t.id,t.revision]), jobs.map(j => [j.spec.id,j.status])])}
                            /> : modern && desk.id==="free" ? (
                              <div className="pd-front space-y-6">
                                <div className="space-y-2">
                                  <div className="text-[11.5px] font-medium tracking-wide text-[var(--pd-ink-3)] pd-mono">00 · 自由书桌</div>
                                  <h1 className="pd-sheet-title">自由书桌</h1>
                                  <p className="text-[13px] leading-relaxed text-[var(--pd-ink-3)]">直接阅读，或围绕一个问题打开主题。</p>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <button type="button" className="pd-btn pd-btn-primary pd-btn-sm" onClick={() => setTopicDialog(true)}>
                                    <Plus size={14} strokeWidth={1.6} />
                                    <span>新建主题</span>
                                  </button>
                                  <button type="button" className="pd-btn pd-btn-sm" onClick={() => setCmdOpen(true)}>
                                    <Search size={13} strokeWidth={1.6} />
                                    <span>拿上桌</span>
                                  </button>
                                </div>
                                {topics.some(t => !t.archived) && (
                                  <section className="pt-5 border-t border-[var(--pd-edge)]">
                                    <div className="pd-section-head">
                                      <h2 className="pd-section-label">打开的主题</h2>
                                      <span className="pd-mono text-[11px] text-[var(--pd-ink-4)]">
                                        {topics.filter(t => !t.archived).length}
                                      </span>
                                    </div>
                                    <div className="space-y-0.5">
                                      {topics.filter(t => !t.archived).map(topic => (
                                        <button key={topic.id} type="button" className="pd-sum-item" onClick={() => setActiveDeskId(topic.id)}>
                                          <span className="flex items-center gap-2.5 min-w-0">
                                            <span className="h-3.5 w-[3px] rounded-full shrink-0" style={{ background: deskColor(topic.id) }} />
                                            <span className="truncate font-medium">{topic.title}</span>
                                          </span>
                                          <span className="shrink-0 text-[11.5px] text-[var(--pd-ink-4)]">→</span>
                                        </button>
                                      ))}
                                    </div>
                                  </section>
                                )}
                                <ArchivedTopics topics={topics} change={changeTopic} />
                              </div>
                            ) : <SummarySheet
                              desk={desk}
                              deskIndex={dIdx}
                              tasks={tasks}
                              runningJobCount={jobs.filter(j => (j.status==="running"||j.status==="queued") &&
                                (j.project ?? tasks.find(t=>t.id===j.spec.source?.task)?.project ?? "free")===desk.id).length}
                              briefVersion={JSON.stringify([desk.project?.revision, desk.primaryDocs,
                                tasks.filter(task => (task.project ?? "free") === desk.id).map(task => [task.id, task.revision]),
                                jobs.map(job => [job.spec.id, job.status])])}
                              session={session}
                              onFocusPaper={paper => {
                                const key = paperKey(paper);
                                const targetIdx = slots.findIndex(s => s.kind === "primary" && s.id === key);
                                if (targetIdx >= 0) focusSlot(desk.id, key, roles, targetIdx, true, true);
                              }}
                              onOpenHome={
                                desk.project
                                  ? () => {
                                      const homeRef: PaperRef = { kind: "home", id: desk.project!.id, title: `${desk.name} · 主页` };
                                      const homeKey = paperKey(homeRef);
                                      const existingIdx = slots.findIndex(s => s.kind === "primary" && s.id === homeKey);
                                      if (existingIdx >= 0) {
                                        focusSlot(desk.id, homeKey, roles, existingIdx, true, true);
                                      } else {
                                        addPrimary(desk.id, homeRef);
                                      }
                                    }
                                  : undefined
                              }
                              onPullPaper={(paper, src) => {
                                const afterId = activePrimaryByDesk[desk.id] ?? (desk.primaryDocs[0] ? paperKey(desk.primaryDocs[0]) : "summary");
                                openRightSheet(desk.id, afterId, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: afterId });
                              }}
                              onOpenCmd={() => setCmdOpen(true)}
                              onRefresh={() => refresh(["tasks", "notices"])}
                              onSpeak={setCue}
                            />}
                          </div>
                        </article>
                      );
                    }

                    if (slot.kind === "reference") {
                      const payload = slot.payload;
                      const kindCls =
                        payload.kind === "approval"
                          ? "kind-approval"
                          : payload.kind === "job"
                              ? "kind-job"
                              : "";
                      const spineNum =
                        payload.kind === "approval"
                          ? "审"
                          : payload.kind === "job"
                              ? "产"
                              : "参";
                      const spineTitle =
                        payload.kind === "approval"
                          ? "待你决定"
                          : payload.kind === "job"
                              ? payload.title ?? "执行记录"
                              : payload.paper.title ?? payload.paper.id;
                      const isRefActive = activeSlotId === "reference";
                      return (
                        <article
                          key={slot.key}
                          onPointerDownCapture={() => {
                            if (activeSlotByDesk[desk.id] !== "reference") {
                              setActiveSlotByDesk(prev => ({ ...prev, [desk.id]: "reference" }));
                            }
                          }}
                          className={`pd-pane reference ${kindCls} ${isRefActive ? "active" : ""} ${isExiting ? "collapsed" : ""}`}
                          style={style}
                        >
                          <button
                            type="button"
                            className="pd-spine"
                            onClick={() => focusSlot(desk.id, "reference", roles, sIdx, false, true)}
                          >
                            <span className="pd-spine-num">{spineNum}</span>
                            <span className="pd-spine-title">{spineTitle}</span>
                            <span className="pd-spine-dot" />
                          </button>
                          <RightSheetBody
                            payload={payload}
                            onResolveReference={paper => {
                              if (payload.kind !== "ref") return;
                              setRightSheets(prev => prev[desk.id] === payload
                                ? { ...prev, [desk.id]: { ...payload, paper } } : prev);
                            }}
                            session={session}
                            revision={revision}
                            onPullRef={(paper, src) =>
                              openRightSheet(desk.id, payload.afterPrimaryId, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: payload.afterPrimaryId })
                            }
                            onPromote={() => promoteRightSheet(desk.id)}
                            onClose={() => closeRightSheet(desk.id)}
                            onRefresh={() => refresh()}
                            onSpeak={setCue}
                          />
                        </article>
                      );
                    }

                    const pKey = paperKey(slot.paper);
                    const isActive = activePrimaryKey === pKey;
                    const isFocused = activeSlotId === pKey;
                    const isDragging = draggingSpineKey === `${desk.id}:${pKey}`;
                    return (
                      <article
                        key={slot.key}
                        onPointerDownCapture={() => {
                          if (!isActive) setActivePrimaryByDesk(prev => ({ ...prev, [desk.id]: pKey }));
                          if (activeSlotByDesk[desk.id] !== pKey) setActiveSlotByDesk(prev => ({ ...prev, [desk.id]: pKey }));
                        }}
                        className={`pd-pane ${isFocused ? "active" : ""} ${isDragging ? "dragging-spine" : ""} ${isExiting ? "collapsed" : ""}`}
                        style={style}
                      >
                        <button
                          type="button"
                          className="pd-spine"
                          title="点击聚焦 · 左右拖动页脊调整纸张顺序"
                          onClick={() => {
                            if (spineJustDraggedRef.current) {
                              spineJustDraggedRef.current = false;
                              return;
                            }
                            focusSlot(desk.id, pKey, roles, sIdx, true, true);
                          }}
                          onPointerDown={e => {
                            if (e.button !== 0 && e.pointerType === "mouse") return;
                            spineJustDraggedRef.current = false;
                            e.currentTarget.setPointerCapture(e.pointerId);
                            spineDragRef.current = { deskId: desk.id, paperKey: pKey, startX: e.clientX, moved: false };
                          }}
                          onPointerMove={e => {
                            const drag = spineDragRef.current;
                            if (!drag || drag.deskId !== desk.id || drag.paperKey !== pKey) return;
                            const dx = e.clientX - drag.startX;
                            if (Math.abs(dx) < 26) return;
                            const dir = dx > 0 ? 1 : -1;
                            const currentList = deskPapers[desk.id] ?? desk.primaryDocs;
                            const fromIdx = currentList.findIndex(item => paperKey(item) === pKey);
                            const toIdx = fromIdx + dir;
                            if (fromIdx >= 0 && toIdx >= 0 && toIdx < currentList.length) {
                              drag.moved = true;
                              drag.startX = e.clientX;
                              setDraggingSpineKey(`${desk.id}:${pKey}`);
                              setDeskPapers(prev => ({
                                ...prev,
                                [desk.id]: reorderPrimaryPapers(prev[desk.id] ?? desk.primaryDocs, fromIdx, toIdx),
                              }));
                            }
                          }}
                          onPointerUp={e => {
                            const drag = spineDragRef.current;
                            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                              e.currentTarget.releasePointerCapture(e.pointerId);
                            }
                            spineDragRef.current = null;
                            setDraggingSpineKey(undefined);
                            if (drag?.moved) {
                              spineJustDraggedRef.current = true;
                            }
                          }}
                          onPointerCancel={() => {
                            spineDragRef.current = null;
                            setDraggingSpineKey(undefined);
                          }}
                        >
                          <span className="pd-spine-num">0{slot.num}</span>
                          <span className="pd-spine-title">{slot.paper.title ?? slot.paper.id}</span>
                          <span className="pd-spine-dot" />
                        </button>
                        {slot.paper.kind === "home" && desk.project ? (
                          <HomeSheet
                            project={desk.project}
                            tasks={tasks}
                            session={session}
                            canPutAway
                            onPullRef={(paper, src) =>
                              openRightSheet(desk.id, pKey, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: pKey })
                            }
                            onOpenCmd={() => setCmdOpen(true)}
                            onPutAway={() => putAwayPrimary(desk.id, slot.paper)}
                            onRefresh={() => refresh(["tasks", "attention", "notices"])}
                            onSpeak={setCue}
                          />
                        ) : slot.paper.kind === "note" ? (
                          <NoteSheet
                            id={slot.paper.id}
                            session={session}
                            revision={revision}
                            canPutAway
                            onTitleResolved={title => updatePaperTitle(desk.id, slot.paper, title)}
                            onPullRef={(paper, src) =>
                              openRightSheet(desk.id, pKey, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: pKey })
                            }
                            onSelectContext={setSelection}
                            onViewportContext={vp => {
                              if (isActive || !activePrimaryKey) {
                                setViewportExcerpt(prev => prev?.docId === vp.docId && prev.excerpt === vp.excerpt ? prev : vp);
                              }
                            }}
                            onPutAway={() => putAwayPrimary(desk.id, slot.paper)}
                            onDirty={value => setDirtyKey(`pd:${pKey}`, value)}
                            onRefresh={() => refresh()}
                            onSpeak={setCue}
                          />
                        ) : (
                          <TaskSheet
                            id={slot.paper.id}
                            session={session}
                            revision={revision}
                            canPutAway
                            onTitleResolved={title => updatePaperTitle(desk.id, slot.paper, title)}
                            onPullRef={(paper, src) =>
                              openRightSheet(desk.id, pKey, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: pKey })
                            }
                            onPutAway={() => putAwayPrimary(desk.id, slot.paper)}
                            onRefresh={() => refresh(["tasks", "attention", "notices"])}
                            onSpeak={setCue}
                          />
                        )}
                      </article>
                    );
                  })}
                  {!singlePane && desk.primaryDocs.length === 0 && !rightSheet && (
                    <div className="flex-1 min-w-0 h-full flex items-center justify-center p-10 bg-[var(--pd-paper)]">
                      <div className="max-w-[360px] text-center space-y-5">
                        <div className="space-y-2">
                          <p className="pd-sheet-title">{desk.name}</p>
                          <p className="text-[13.5px] leading-relaxed text-[var(--pd-ink-3)]">
                            桌面尚空。按 <kbd className="pd-kbd mx-0.5">⌘K</kbd> 调取笔记或任务，或直接向下方助手开口。
                          </p>
                        </div>
                        <div className="flex items-center justify-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => setCmdOpen(true)}
                            className="pd-btn pd-btn-primary"
                          >
                            <Search size={14} strokeWidth={1.6} />
                            <span>拿资料上桌</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      {/* Overlays: Desk Switcher, Overview, ⌘K, Corner Tray, Quick Settings */}
      <DeskSwitcherPopover
        open={deskMenuOpen}
        desks={desks}
        activeDeskIdx={activeDeskIdx}
        modern={modern}
        onClose={() => setDeskMenuOpen(false)}
        onSelectDesk={deskId => {
          setOverviewOpen(false);
          setActiveDeskId(deskId);
        }}
        onOpenOverview={() => setOverviewOpen(true)}
        onOpenNewTopic={() => setTopicDialog(true)}
      />

      <DeskOverview
        open={overviewOpen}
        desks={desks}
        activeDeskIdx={activeDeskIdx}
        onClose={() => setOverviewOpen(false)}
        onSelectDesk={(deskIdx, target) => {
          const targetDesk = desks[deskIdx];
          setOverviewOpen(false);
          if (!targetDesk) return;
          const sameDesk = targetDesk.id === activeDesk.id;
          setActiveDeskId(targetDesk.id);
          if (target === "summary") {
            setActiveSlotByDesk(prev => ({ ...prev, [targetDesk.id]: "summary" }));
            pendingScroll.current = { deskId: targetDesk.id, slotId: "summary", smooth: sameDesk };
          } else if (target) {
            const key = paperKey(target);
            setActivePrimaryByDesk(prev => ({ ...prev, [targetDesk.id]: key }));
            setActiveSlotByDesk(prev => ({ ...prev, [targetDesk.id]: key }));
            pendingScroll.current = { deskId: targetDesk.id, slotId: key, smooth: sameDesk };
          }
        }}
      />

      <BringToDeskModal
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        session={session}
        activeDesk={activeDesk}
        onAddPrimary={paper => addPrimary(activeDesk.id, paper)}
        onPullRef={(paper, src) => {
          const afterId = activePrimaryKey ?? "summary";
          openRightSheet(activeDesk.id, afterId, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: afterId });
        }}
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
        onOpenDecision={decision => {
          const afterId = activePrimaryKey ?? "summary";
          openRightSheet(activeDesk.id, afterId, { kind: "approval", decision, afterPrimaryId: afterId });
        }}
        onOpenNotice={handleOpenNotice}
        onOpenJob={(jobId, title) => {
          const afterId = activePrimaryKey ?? "summary";
          openRightSheet(activeDesk.id, afterId, { kind: "job", jobId, title, afterPrimaryId: afterId });
        }}
        onPullRef={(paper, src) => {
          const afterId = activePrimaryKey ?? "summary";
          openRightSheet(activeDesk.id, afterId, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: afterId });
        }}
        onSelectDesk={deskId => {
          if (desks.some(d => d.id === deskId)) setActiveDeskId(deskId);
        }}
        onRefresh={() => refresh()}
        onSpeak={setCue}
      />

      <ContextInspectorModal
        openNote={(id,title)=>{setInspectorOpen(false);addPrimary(activeDesk.id,{kind:"note",id,title});}}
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

      {/* Bottom Floating Whisper Bar (unified input for fuzzy selection, viewport context & whole desk) */}
      {chatOpen&&<Discussion session={session} conversation={conversationId} version={chatVersion+research.revision} research={research.updates} live={liveChat}
        desk={activeDesk} desks={desks} reference={reference} jobs={jobs} decisions={decisions} view={view} setView={setView}
        width={rail.width} maxWidth={discussionMaxWidth(screen)} docked={!!rail.inset} resize={value=>{
          const width=discussionWidth(screen,value).width;
          setPreferred(width);drafts().write("discussion.width",width);
        }} close={closeDiscussion} openAt={openAt} unread={unseen} read={read} readJob={dismissJob}
        reply={choice=>{setTarget(choice);document.querySelector<HTMLInputElement>(".pd-whisper-input")?.focus()}}
        followJob={id=>{setJobTarget(id);document.querySelector<HTMLInputElement>(".pd-whisper-input")?.focus()}}
        openDecision={decision=>{
          const afterId=activePrimaryKey??"summary";
          if(!rail.inset)closeDiscussion();
          openRightSheet(activeDesk.id,afterId,{kind:"approval",decision,afterPrimaryId:afterId});
        }}
        openJob={showJob}
        openDocument={id => {
          if (!rail.inset) closeDiscussion();
          addPrimary(activeDesk.id, { kind: "note", id });
        }}
        openRef={(paper,sourceTitle)=>{
          const afterId=activePrimaryKey??"summary";
          if(!rail.inset)closeDiscussion();
          openRightSheet(activeDesk.id,afterId,{kind:"ref",paper,sourceTitle,afterPrimaryId:afterId});
        }}/>}
      <WhisperBar
        openDocument={id => addPrimary(activeDesk.id, { kind: "note", id })}
        session={session}
        deskRevision={() => hubRevisionRef.current}
        focus={assistantFocus}
        deskId={activeDesk.id}
        reference={reference}
        selection={selection?.docId === assistantFocus?.id ? selection : undefined}
        viewport={viewportExcerpt?.docId === assistantFocus?.id ? viewportExcerpt : undefined}
        onChangeGranularity={g => setSelection(prev => (prev ? { ...prev, granularity: g } : prev))}
        onClearSelection={() => setSelection(undefined)}
        unified={!!research.utterances} speech={speech[0]} workReply={pending[0]} onWorkOpen={showJob} onWorkDismiss={dismissJob}
        cue={cue}
        chatOpen={chatOpen} researching={research.updates.filter(studying).length} unread={unseen.size} onArrival={arrived} deskName={activeDesk.name}
        replyTarget={target} clearReply={()=>setTarget(undefined)}
        jobTarget={jobTarget} clearJob={()=>setJobTarget(undefined)}
        autoExpand={(!right || right.kind==="ref") && !blockArrival.current && !dirty.size}
        onCue={setCue}
        onClearCue={() => setCue("")}
        onConversationReady={setConversationId}
        onLiveChange={setLiveChat}
        onChatUpdated={() => {setChatVersion(v => v + 1);refresh(["tasks","notices"]);}}
        onExpandChat={(id) => {
          setOpenAt(id);setChatOpen(true);setView("all");setCue("");
        }}
        onPullRef={(paper, src) => {
          const afterId = activePrimaryKey ?? "summary";
          openRightSheet(activeDesk.id, afterId, { kind: "ref", paper, sourceTitle: src, afterPrimaryId: afterId });
        }}
        onProjectCreated={project => {
          if (dirty.size || blockArrival.current || session.signal.aborted) return false;
          openedProject.current = true;
          projectList.replace([...projects.filter(p => p.id !== project.id), project]);
          const homeKey = paperKey({ kind: "home", id: project.id });
          setActivePrimaryByDesk(prev => ({ ...prev, [project.id]: homeKey }));
          setActiveSlotByDesk(prev => ({ ...prev, [project.id]: homeKey }));
          pendingScroll.current = { deskId: project.id, slotId: homeKey, smooth: false };
          setActiveDeskId(project.id);
          return true;
        }}
        onTopicUpdated={follow => {
          void session.client.deskState().then(state => receive(state, follow && !blockArrival.current)).catch(() => refresh());
        }}
        onDeskPlace={({ desk: targetDeskId, slot, paper, note }) => {
          const destDeskId = targetDeskId ?? activeDesk.id;
          if (destDeskId !== activeDesk.id) return;
          if (slot === "primary") {
            addPrimary(destDeskId, paper);
          } else {
            const afterId = activePrimaryByDesk[destDeskId] ?? activePrimaryKey ?? "summary";
            openRightSheet(destDeskId, afterId, {
              kind: "ref",
              paper,
              sourceTitle: note ?? "助手递来的参考",
              afterPrimaryId: afterId,
            });
          }
        }}
        onRefresh={() => refresh()}
      />
    </div>
  );
}
