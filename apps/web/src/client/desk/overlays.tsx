import { PersonalApproval, type PersonalApprovals } from "./personal-approvals.tsx";
import { InputReceipts, type useInputHistory } from "./input-progress.tsx";
import { ReadingShelf } from "./reading-shelf.tsx";
import { useResource } from "./resources.ts";
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type { Capture, DeskTopic, InboxIntentResult, Job, Notice, WorkTask } from "@lumio/schema";
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  CheckSquare,
  ChevronRight,
  FileText,
  Home,
  Inbox,
  LayoutGrid,
  LogOut,
  Monitor,
  Moon,
  PanelLeft,
  PlayCircle,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { deskColor } from "./current-desk.tsx";
import { ForegroundPicker } from "./foreground-picker.tsx";
import { TopicActions, type TopicControls } from "./topic-actions.tsx";
import { ArchivedTopics } from "./topic-panel.tsx";
import { openUsageDialog } from "../ai-usage.ts";
import { captureInput } from "../capture-input.ts";
import { newRequestId, taskCreateCommand } from "../commands.ts";
import { ago } from "../format.ts";
import type { SetInterface } from "../frontend.ts";
import { lang, setLang, t } from "../i18n.ts";
import { onTheme, setTheme, themeChoice, type ThemeChoice } from "../theme.ts";
import { noticePreview, noticeTitle } from "../workbench-assist.ts";
import { MAX_PRIMARY_DOCS, paperKey, type DeskDecision, type DeskModel, type PaperRef } from "./state.ts";

export function BringToDeskModal({
  open,
  onClose,
  session,
  activeDesk,
  onAddPrimary,
  onPullRef,
  onRefresh,
  onSpeak,
}: {
  open: boolean;
  onClose(): void;
  session: Session;
  activeDesk: DeskModel;
  onAddPrimary(paper: PaperRef): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const [query, setQuery] = useState("");
  const [notes, setNotes] = useState<Array<{ id: string; title: string; type: string }>>([]);
  const [tasks, setTasks] = useState<WorkTask[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setError("");
    setTimeout(() => inputRef.current?.focus(), 20);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const needle = query.trim().toLowerCase();
    const timer = window.setTimeout(() => {
      void Promise.allSettled([
        session.client.search(query.trim(), { limit: 8 }),
        session.client.workTasks(),
      ]).then(([noteRes, taskRes]) => {
        if (!active) return;
        if (noteRes.status === "fulfilled") {
          setNotes(
            noteRes.value.hits.map(hit => ({
              id: hit.note.id ?? hit.note.path,
              title: hit.note.title,
              type: hit.note.type,
            })),
          );
        }
        if (taskRes.status === "fulfilled") {
          setTasks(
            taskRes.value
              .filter(item => item.outcome === "open")
              .filter(item => !needle || item.title.toLowerCase().includes(needle))
              .slice(0, 6),
          );
        }
      });
    }, needle ? 120 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [open, query, session]);

  async function createBlankNote() {
    if (creating) return;
    setCreating(true);
    setError("");
    try {
      const title = query.trim() || "未命名草稿";
      const created = await session.client.createNote({
        request_id: newRequestId("note"),
        note: { kind: "idea", title, tags: [] },
        body: "",
      });
      onClose();
      onRefresh();
      onAddPrimary({ kind: "note", id: created.id, title: created.metadata.title });
      onSpeak(`已新建笔记《${created.metadata.title}》并放到桌面。`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }

  async function createQuickTask() {
    if (creating) return;
    setCreating(true);
    setError("");
    try {
      const title = query.trim() || "新任务";
      const result = await session.client.workCommand(
        taskCreateCommand({ title, description: "", project: activeDesk.project?.id, topic_ids: activeDesk.topic && [activeDesk.topic.id] }),
      );
      onClose();
      onRefresh();
      if (result.kind === "task") {
        onAddPrimary({ kind: "task", id: result.task.id, title: result.task.title });
        onSpeak(`已新建任务《${result.task.title}》并放到桌面。`);
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }

  if (!open) return null;

  return (
    <div
      className="pd-modal-backdrop pd-cmd-backdrop absolute inset-0 z-50 flex items-start justify-center"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-label="拿资料上桌"
        className="pd-modal-surface w-full max-w-[580px] max-h-full"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-[var(--pd-edge)] px-4 h-[52px]">
          <Search size={16} strokeWidth={1.6} className="text-[var(--pd-ink-3)] shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索笔记、任务，或输入标题新建…"
            className="w-full min-w-0 text-[15px] text-[var(--pd-ink)] placeholder:text-[var(--pd-ink-4)] focus:outline-none"
          />
          <kbd className="pd-kbd pd-hud-key shrink-0">ESC</kbd>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("Close")}
            className="pd-icon-btn shrink-0"
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        {error && (
          <p role="alert" className="pd-alert mx-4 mt-3 shrink-0">
            {error}
          </p>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-3">
          {notes.length === 0 && tasks.length === 0 && (
            <p className="py-8 text-center text-[13px] text-[var(--pd-ink-3)]">
              {query.trim() ? t("No matching notes.") : t("Loading…")}
            </p>
          )}

          {notes.length > 0 && (
            <div className="space-y-0.5">
              <div className="px-3 py-1 text-[11px] font-semibold text-[var(--pd-ink-3)]">{t("Notes")}</div>
              {notes.map(note => (
                <div
                  key={note.id}
                  className="group flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2 hover:bg-[var(--pd-hover)] transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => { onClose(); onAddPrimary({ kind: "note", id: note.id, title: note.title }); }}
                    className="flex items-center gap-2.5 min-w-[160px] flex-1 text-left"
                  >
                    <FileText size={15} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-3)]" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-[var(--pd-ink)]">{note.title}</div>
                      <div className="text-[11px] text-[var(--pd-ink-4)]">{note.type}</div>
                    </div>
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                    <button
                      type="button"
                      onClick={() => { onClose(); onPullRef({ kind: "note", id: note.id, title: note.title }, "⌘K 搜索"); }}
                      className="pd-btn pd-btn-ghost pd-btn-sm !h-7"
                    >
                      旁侧参考
                    </button>
                    <button
                      type="button"
                      onClick={() => { onClose(); onAddPrimary({ kind: "note", id: note.id, title: note.title }); }}
                      className="pd-btn pd-btn-sm !h-7"
                    >
                      摆上桌
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {tasks.length > 0 && (
            <div className="space-y-0.5">
              <div className="px-3 py-1 text-[11px] font-semibold text-[var(--pd-ink-3)]">{t("Tasks")}</div>
              {tasks.map(task => (
                <div
                  key={task.id}
                  className="group flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2 hover:bg-[var(--pd-hover)] transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => { onClose(); onAddPrimary({ kind: "task", id: task.id, title: task.title }); }}
                    className="flex items-center gap-2.5 min-w-[160px] flex-1 text-left"
                  >
                    <CheckSquare size={15} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-3)]" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-[var(--pd-ink)]">{task.title}</div>
                      <div className="text-[11px] text-[var(--pd-ink-4)]">{t("Task")}</div>
                    </div>
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                    <button
                      type="button"
                      onClick={() => { onClose(); onPullRef({ kind: "task", id: task.id, title: task.title }, "⌘K 搜索"); }}
                      className="pd-btn pd-btn-ghost pd-btn-sm !h-7"
                    >
                      旁侧参考
                    </button>
                    <button
                      type="button"
                      onClick={() => { onClose(); onAddPrimary({ kind: "task", id: task.id, title: task.title }); }}
                      className="pd-btn pd-btn-sm !h-7"
                    >
                      摆上桌
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="pd-popover-footer flex-wrap">
          <span className="text-[12px] text-[var(--pd-ink-3)] truncate max-w-full">
            {query.trim() ? `以「${query.trim()}」新建` : "快速新建并摆上当前桌面"}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={creating}
              onClick={() => void createBlankNote()}
              className="pd-btn pd-btn-sm"
            >
              <Plus size={13} strokeWidth={1.6} />
              <span>新建笔记</span>
            </button>
            <button
              type="button"
              disabled={creating}
              onClick={() => void createQuickTask()}
              className="pd-btn pd-btn-sm"
            >
              <Plus size={13} strokeWidth={1.6} />
              <span>新建任务</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function DeskSwitcherPopover({
  open,
  desks,
  activeDeskIdx,
  topics,
  modern,
  onSelectDesk,
  onOpenHome,
  onOpenTopicManage,
  actions,
  onOpenOverview,
  onOpenNewTopic,
  onClose,
}: {
  open: boolean;
  desks: readonly DeskModel[];
  activeDeskIdx: number;
  topics: DeskTopic[];
  modern: boolean;
  onSelectDesk(deskId: string): void;
  onOpenHome?(): void;
  onOpenTopicManage?(): void;
  actions: TopicControls;
  onOpenOverview(): void;
  onOpenNewTopic(): void;
  onClose(): void;
}) {
  if (!open) return null;
  const activeDesk = desks[activeDeskIdx];
  const archived = topics.find(item => item.archived && item.id === actions.undoId);

  return (
    <div
      className="pd-popover-backdrop absolute inset-0 z-47"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <aside
        aria-label="切换与管理主题"
        className="pd-popover-panel pd-popover-left pd-topic-list"
      >
        <div className="pd-popover-header">
          <span className="pd-popover-title">主题与书桌</span>
          <button type="button" onClick={onClose} aria-label={t("Close")} className="pd-icon-btn !w-7 !h-7">
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>

        {archived && (
          <div className="flex items-center justify-between gap-2 px-4 py-1" role="status">
            <span className="truncate">{t("Archived “{0}”", archived.title)}</span>
            <button
              type="button"
              key={archived.id}
              autoFocus
              className="pd-btn pd-btn-ghost shrink-0 min-h-11"
              disabled={!!actions.pending}
              onClick={() => void actions.archive(archived.id, false)}
            >
              {t("Undo archive")}
            </button>
          </div>
        )}
        {actions.error && <p role="alert" className="pd-alert">{actions.error}</p>}
        <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
          <div className="space-y-1">
            {desks.map((desk, idx) => (
              <div className="pd-topic-row" key={desk.id}>
                <button
                  type="button"
                  title={desk.name}
                  aria-current={idx === activeDeskIdx ? "true" : undefined}
                  onClick={() => {
                    onClose();
                    onSelectDesk(desk.id);
                  }}
                  className="pd-topic-select"
                >
                  <span className="h-4 w-1 shrink-0 rounded-full" style={{ background: deskColor(desk.id) }} />
                  <span className="truncate flex-1">{desk.name}</span>
                  <span className="pd-mono shrink-0 text-[12px] text-[var(--pd-ink-3)]">
                    {desk.primaryDocs.length}/{MAX_PRIMARY_DOCS}
                  </span>
                </button>
                {desk.topic && <TopicActions topic={desk.topic} papers={desk.primaryDocs} actions={actions} />}
              </div>
            ))}
          </div>

          {activeDesk && (onOpenHome || (activeDesk.topic && onOpenTopicManage)) && (
            <div className="pt-2 border-t border-[var(--pd-edge)] px-1 space-y-0.5">
              {onOpenHome && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenHome();
                  }}
                  className="pd-list-row text-[13px]"
                >
                  <span className="inline-flex items-center gap-2">
                    {activeDesk.topic ? (
                      <FileText size={14} strokeWidth={1.6} className="text-[var(--pd-accent)]" />
                    ) : (
                      <Home size={14} strokeWidth={1.6} className="text-[var(--pd-accent)]" />
                    )}
                    <span>{activeDesk.topic ? "打开首页笔记" : "打开项目主页"}</span>
                  </span>
                  <ChevronRight size={13} strokeWidth={1.6} className="text-[var(--pd-ink-4)]" />
                </button>
              )}
              {activeDesk.topic && onOpenTopicManage && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenTopicManage();
                  }}
                  className="pd-list-row text-[13px]"
                >
                  <span className="inline-flex items-center gap-2">
                    <SlidersHorizontal size={14} strokeWidth={1.6} className="text-[var(--pd-ink-3)]" />
                    <span>管理当前主题</span>
                  </span>
                  <ChevronRight size={13} strokeWidth={1.6} className="text-[var(--pd-ink-4)]" />
                </button>
              )}
            </div>
          )}

          {modern && topics.some(item => item.archived) && (
            <div className="px-2 pt-1">
              <ArchivedTopics
                topics={topics}
                disabled={!!actions.pending}
                restore={id => void actions.archive(id, false, onClose)}
              />
            </div>
          )}
        </div>

        <div className="pd-popover-footer">
          {modern ? (
            <button
              type="button"
              onClick={() => { onClose(); onOpenNewTopic(); }}
              className="pd-btn pd-btn-primary pd-btn-sm"
            >
              <Plus size={13} strokeWidth={1.7} />
              <span>新建主题</span>
            </button>
          ) : <span />}
          <button
            type="button"
            onClick={() => { onClose(); onOpenOverview(); }}
            className="pd-link-btn"
          >
            <LayoutGrid size={13} strokeWidth={1.6} />
            <span>鸟瞰全部</span>
          </button>
        </div>
      </aside>
    </div>
  );
}

export function CornerTrayPopover({
  personal,
  receipts,
  onChat,
  onFollowReading,
  open,
  onClose,
  session,
  activeDeskId,
  decisions,
  notices,
  jobs,
  revision,
  onOpenDecision,
  onOpenNotice,
  onOpenJob,
  onPullRef,
  onSelectDesk,
  onRefresh,
  onSpeak,
}: {
  personal: PersonalApprovals;
  receipts: ReturnType<typeof useInputHistory>;
  onChat(): void;
  onFollowReading(job: string): void;
  open: boolean;
  onClose(): void;
  session: Session;
  activeDeskId?: string;
  decisions: readonly DeskDecision[];
  notices: readonly Notice[];
  jobs: readonly Job[];
  revision: number;
  onOpenDecision(decision: DeskDecision): void;
  onOpenNotice(notice: Notice): void;
  onOpenJob(jobId: string, title?: string): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onSelectDesk?(deskId: string): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const [tab, setTab] = useState<"attention" | "inbox" | "runs">("attention");
  useEffect(() => {
    if (!open) setTab("attention");
  }, [open]);
  const recent = useResource("pd:recent-jobs", revision, () => session.client.executionJobs({ limit: 15 }), open && tab === "runs");
  const history = recent.data ?? jobs;
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [dropText, setDropText] = useState("");
  const [dropping, setDropping] = useState(false);
  const [dropError, setDropError] = useState("");
  const [routedIntent, setRoutedIntent] = useState<{ rawText: string; captureNoteId?: string; sentDesk?: string; result: InboxIntentResult }>();
  const [applyingIntent, setApplyingIntent] = useState(false);

  useEffect(() => {
    if (!open || tab !== "inbox") return;
    let active = true;
    setLoadingInbox(true);
    void session.client.captures({ untriaged: false, limit: 25 }).then(res => {
      if (active) setCaptures(res.captures.filter(c => c.triage !== "discard"));
    }).catch(() => {}).finally(() => {
      if (active) setLoadingInbox(false);
    });
    return () => { active = false; };
  }, [open, tab, session]);

  if (!open) return null;

  const attentionCount = decisions.length + notices.length + personal.pending.length;
  const recentInputs = (issuesOnly: boolean) => (
    <InputReceipts
      personal={personal}
      groups={issuesOnly ? receipts.issues : receipts.groups}
      refresh={receipts.refresh}
      session={session}
      open={id => {
        onClose();
        onPullRef({ kind: id.startsWith("task_") ? "task" : "note", id }, t("Recent inputs"));
      }}
      chat={() => { onClose(); onChat(); }}
      notify={text => { onClose(); onSpeak(text); }}
    />
  );

  const runningCount = jobs.filter(j => j.status === "running" || j.status === "queued").length;

  async function submitDrop(event: FormEvent) {
    event.preventDefault();
    const raw = dropText.trim();
    const req = captureInput(raw, "web");
    if (!req || dropping) return;
    setDropping(true);
    setDropError("");
    setRoutedIntent(undefined);
    try {
      const [capRes, routeRes] = await Promise.allSettled([
        session.client.capture(req),
        session.client.routeInboxIntent({
          text: raw,
          ...(req.url ? { url: req.url } : {}),
          ...(activeDeskId ? { current_desk: activeDeskId } : {}),
        }),
      ]);
      setDropText("");
      let captureNoteId: string | undefined;
      if (capRes.status === "fulfilled") {
        captureNoteId = capRes.value.capture.entity?.id ?? capRes.value.capture.ai_note;
        setCaptures(prev => [capRes.value.capture, ...prev.filter(item => item.id !== capRes.value.capture.id)]);
      } else {
        setDropError(errorText(capRes.reason));
      }
      if (routeRes.status === "fulfilled" && routeRes.value.evaluator === "model") {
        setRoutedIntent({ rawText: raw, captureNoteId, sentDesk: activeDeskId, result: routeRes.value });
      }
      onRefresh();
    } catch (cause) {
      setDropError(errorText(cause));
    } finally {
      setDropping(false);
    }
  }

  async function applyRoutedIntent() {
    if (!routedIntent || applyingIntent) return;
    setApplyingIntent(true);
    setDropError("");
    const { rawText, captureNoteId, result } = routedIntent;
    try {
      if (result.suggested_desk && result.suggested_desk !== activeDeskId) {
        onSelectDesk?.(result.suggested_desk);
      }
      if (result.intent === "task") {
        const desk = result.suggested_desk ?? routedIntent.sentDesk;
        const created = await session.client.workCommand(
          taskCreateCommand({
            title: result.suggested_title,
            description: rawText,
            project: desk?.startsWith("prj_") ? desk : undefined,
            topic_ids: desk?.startsWith("desk_") ? [desk] : undefined,
          }),
        );
        setRoutedIntent(undefined);
        onClose();
        onRefresh();
        if (created.kind === "task") {
          onPullRef({ kind: "task", id: created.task.id, title: created.task.title }, "意图路由");
          onSpeak(`已按意图转为任务《${created.task.title}》并拉到右侧。`);
        }
      } else if (result.intent === "reference" && captureNoteId) {
        setRoutedIntent(undefined);
        onClose();
        onPullRef({ kind: "note", id: captureNoteId, title: result.suggested_title }, "意图路由");
        onSpeak(`已将参考资料《${result.suggested_title}》拉到右侧。`);
      } else {
        const created = await session.client.createNote({
          request_id: newRequestId("note"),
          note: { kind: "idea", title: result.suggested_title, tags: [] },
          body: rawText,
        });
        setRoutedIntent(undefined);
        onClose();
        onRefresh();
        onPullRef({ kind: "note", id: created.id, title: created.metadata.title }, "意图路由");
        onSpeak(`已整理为笔记《${created.metadata.title}》并拉到右侧。`);
      }
    } catch (cause) {
      setDropError(errorText(cause));
    } finally {
      setApplyingIntent(false);
    }
  }

  return (
    <div
      className="pd-popover-backdrop absolute inset-0 z-47"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <aside
        aria-label="桌角托盘"
        className="pd-popover-panel pd-popover-right pd-popover-wide"
      >
        <div className="pd-popover-header">
          <div className="pd-seg min-w-0 overflow-x-auto [scrollbar-width:none]">
            <button
              type="button"
              aria-pressed={tab === "attention"}
              onClick={() => setTab("attention")}
              className="pd-seg-btn"
            >
              <span>待处理</span>
              {attentionCount > 0 && (
                <span className="pd-mono text-[11px] opacity-75">{attentionCount}</span>
              )}
            </button>
            <button
              type="button"
              aria-pressed={tab === "inbox"}
              onClick={() => setTab("inbox")}
              className="pd-seg-btn"
            >
              <Inbox size={12.5} strokeWidth={1.6} className="max-[360px]:hidden" />
              <span>{t("Received material")}</span>
            </button>
            <button
              type="button"
              aria-pressed={tab === "runs"}
              onClick={() => setTab("runs")}
              className="pd-seg-btn"
            >
              <PlayCircle size={12.5} strokeWidth={1.6} className="max-[360px]:hidden" />
              <span>运行</span>
              {runningCount > 0 && <span className="pd-mono text-[11px] opacity-75">{runningCount}</span>}
            </button>
          </div>
          <button type="button" onClick={onClose} aria-label={t("Close")} className="pd-icon-btn !w-7 !h-7 shrink-0">
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3">
          {tab !== "runs" && personal.error != null && (
            <div role="alert" className="text-sm">
              {t("Unable to load personal activity.")}{" "}
              <button type="button" className="pd-link-btn" onClick={personal.refresh}>{t("Retry")}</button>
            </div>
          )}
          {tab !== "runs" && personal.message && <p role="status" className="text-sm">{personal.message}</p>}
          {tab === "attention" && (
            <>
              {personal.pending.length > 0 && (
                <section aria-label={t("Personal proposals")} className="divide-y divide-[var(--pd-edge)]">
                  {personal.pending.map(item => (
                    <PersonalApproval key={item.proposal.id} item={item} approvals={personal} />
                  ))}
                </section>
              )}
              {recentInputs(true)}
              {attentionCount === 0 && !receipts.issues.length && !personal.loading && !personal.error && (
                <p className="py-8 text-center text-[13px] text-[var(--pd-ink-3)]">桌角很安静，暂无待处理事项。</p>
              )}

              {decisions.length > 0 && (
                <div className="divide-y divide-[var(--pd-edge)]">
                  {decisions.map((decision, idx) => {
                    const title =
                      decision.type === "proposal"
                        ? decision.item.operation.op
                        : decision.type === "round"
                          ? decision.taskTitle ?? decision.item.title
                          : decision.taskTitle ?? t("Agent run");
                    const desc =
                      decision.type === "proposal"
                        ? decision.item.reason ?? "等待你确认此操作"
                        : decision.type === "round"
                          ? decision.item.question ?? decision.item.summary ?? "等待你的回复"
                          : "运行中等待你的响应";
                    return (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => { onClose(); onOpenDecision(decision); }}
                        className="w-full text-left py-3 first:pt-1 space-y-1 hover:bg-[var(--pd-hover)] rounded-lg px-2 -mx-2 transition-colors"
                      >
                        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--pd-crimson)]">
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--pd-crimson)]" />
                          待你决定
                        </span>
                        <strong className="block text-[13.5px] font-semibold text-[var(--pd-ink)] truncate">{title}</strong>
                        <span className="block text-[12.5px] text-[var(--pd-ink-2)] line-clamp-2">{desc}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {notices.length > 0 && (
                <div className="divide-y divide-[var(--pd-edge)]">
                  {notices.slice(0, 6).map(notice => (
                    <button
                      key={notice.id}
                      type="button"
                      onClick={() => { onClose(); onOpenNotice(notice); }}
                      className="w-full text-left py-3 first:pt-1 space-y-1 hover:bg-[var(--pd-hover)] rounded-lg px-2 -mx-2 transition-colors"
                    >
                      <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--pd-ochre)]">
                        <span className="h-1.5 w-1.5 rounded-full bg-[var(--pd-ochre)]" />
                        提醒
                      </span>
                      <strong className="block text-[13.5px] font-medium text-[var(--pd-ink)] truncate">{noticeTitle(notice)}</strong>
                      {notice.summary && (
                        <span className="block text-[12px] text-[var(--pd-ink-2)] line-clamp-2">{noticePreview(notice.summary)}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === "inbox" && (
            <>
              {recentInputs(false)}
              {session.client.supportsSharedInput?.() ? (
                <p className="text-[12.5px] text-[var(--pd-ink-3)]">{t("Use the input below to add material.")}</p>
              ) : (
                <form onSubmit={e => void submitDrop(e)} className="flex items-center gap-1.5">
                  <input
                    value={dropText}
                    onChange={e => setDropText(e.target.value)}
                    disabled={dropping}
                    placeholder="粘贴链接、论文或随手想法…"
                    className="pd-input h-9 text-[13px] flex-1 min-w-0"
                  />
                  <button
                    type="submit"
                    disabled={dropping || !dropText.trim()}
                    className="pd-btn pd-btn-primary h-9 shrink-0"
                  >
                    投入
                  </button>
                </form>
              )}

              {dropError && <p role="alert" className="pd-alert">{dropError}</p>}

              {routedIntent && (
                <div className="pd-callout is-accent space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11.5px] font-semibold text-[var(--pd-accent)]">
                    <span className="inline-flex items-center gap-1">
                      <Sparkles size={12} strokeWidth={1.7} />
                      意图识别：
                      {routedIntent.result.intent === "task"
                        ? "待办任务"
                        : routedIntent.result.intent === "reference"
                          ? "参考资料"
                          : routedIntent.result.intent === "idea"
                            ? "想法灵感"
                            : "知识笔记"}
                    </span>
                    {routedIntent.result.suggested_desk_name && (
                      <span className="text-[var(--pd-ink-2)]">→ {routedIntent.result.suggested_desk_name}</span>
                    )}
                  </div>
                  <div className="text-[13px] font-medium text-[var(--pd-ink)] truncate">
                    {routedIntent.result.suggested_title}
                  </div>
                  <p className="text-[12px] leading-relaxed text-[var(--pd-ink-2)]">
                    {routedIntent.result.reason}
                  </p>
                  <div className="flex items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={applyingIntent}
                      onClick={() => void applyRoutedIntent()}
                      className="pd-btn pd-btn-primary pd-btn-sm"
                    >
                      {applyingIntent ? "处理中…" : "采纳"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRoutedIntent(undefined)}
                      className="pd-btn pd-btn-ghost pd-btn-sm"
                    >
                      留在收件箱
                    </button>
                  </div>
                </div>
              )}

              {loadingInbox && captures.length === 0 && (
                <p className="py-6 text-center text-[13px] text-[var(--pd-ink-3)]">{t("Loading…")}</p>
              )}
              {!loadingInbox && captures.length === 0 && (
                <p className="py-8 text-center text-[13px] text-[var(--pd-ink-3)]">{t("No material yet.")}</p>
              )}

              {captures.length > 0 && (
                <div className="divide-y divide-[var(--pd-edge)]">
                  {captures.map(item => {
                    const title = item.entity?.title || item.title || item.url || "未命名收集";
                    const noteId = item.entity?.id ?? item.ai_note;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={!noteId}
                        onClick={() => {
                          if (!noteId) return;
                          onClose();
                          onPullRef({ kind: "note", id: noteId, title }, "收件箱");
                        }}
                        className="w-full text-left py-2.5 px-2 -mx-2 rounded-lg space-y-0.5 hover:bg-[var(--pd-hover)] transition-colors disabled:opacity-55"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <strong className="truncate text-[13px] font-medium text-[var(--pd-ink)]">{title}</strong>
                          <span className="pd-mono shrink-0 text-[11px] text-[var(--pd-ink-4)]">{ago(item.created)}</span>
                        </div>
                        <div className="flex items-center justify-between text-[11.5px] text-[var(--pd-ink-3)]">
                          <span>{item.kind ?? "capture"}</span>
                          <span className={noteId ? "text-[var(--pd-accent)]" : ""}>{noteId ? "右侧查看 →" : item.state}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {tab === "runs" && (
            <>
              <ReadingShelf
                session={session}
                desk={activeDeskId ?? "free"}
                all
                follow={job => { onClose(); onFollowReading(job); }}
                open={id => { onClose(); onPullRef({ kind: "note", id }, "后台精读"); }}
              />
              {history.length === 0 ? (
                <p className="py-8 text-center text-[13px] text-[var(--pd-ink-3)]">最近没有执行记录。</p>
              ) : (
                <div className="divide-y divide-[var(--pd-edge)]">
                  {history.slice(0, 15).map(job => {
                    const isLive = job.status === "running" || job.status === "queued";
                    const engine = job.spec.run.kind === "agent" ? job.spec.run.engine : "Command";
                    return (
                      <button
                        key={job.spec.id}
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenJob(job.spec.id);
                        }}
                        className="w-full text-left py-2.5 px-2 -mx-2 rounded-lg space-y-1 hover:bg-[var(--pd-hover)] transition-colors"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold">
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                isLive
                                  ? "bg-[var(--pd-sage)] animate-pulse"
                                  : job.status === "failed"
                                    ? "bg-[var(--pd-crimson)]"
                                    : "bg-[var(--pd-ink-4)]"
                              }`}
                            />
                            <span className={isLive ? "text-[var(--pd-sage)]" : "text-[var(--pd-ink-2)]"}>
                              {job.status}
                            </span>
                          </span>
                          <span className="pd-mono text-[11px] text-[var(--pd-ink-4)]">{ago(job.spec.created)}</span>
                        </div>
                        <div className="truncate text-[13px] font-medium text-[var(--pd-ink)]">
                          {engine} @ {job.spec.runtime}
                        </div>
                        {job.result?.report && (
                          <div className="line-clamp-1 text-[12px] text-[var(--pd-ink-3)]">
                            {job.result.report.replace(/\s+/g, " ").slice(0, 90)}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

export function DeskOverview({
  open,
  desks,
  activeDeskIdx,
  onSelectDesk,
  onReorderPaper,
  onClose,
}: {
  open: boolean;
  desks: readonly DeskModel[];
  activeDeskIdx: number;
  onSelectDesk(deskIdx: number, target?: PaperRef): void;
  onReorderPaper?(deskId: string, fromIdx: number, toIdx: number): void;
  onClose(): void;
}) {
  if (!open) return null;

  return (
    <div
      className="pd-overview-layer"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="mx-auto max-w-[1080px] space-y-8">
        <div className="flex items-center justify-between gap-4 pb-3 border-b border-[var(--pd-edge)]">
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--pd-ink)]">全部书桌</h2>
            <span className="pd-mono text-[12px] text-[var(--pd-ink-3)]">{desks.length}</span>
          </div>
          <button type="button" onClick={onClose} className="pd-btn pd-btn-ghost pd-btn-sm">
            <span>返回桌面</span>
            <kbd className="pd-kbd">Esc</kbd>
          </button>
        </div>

        <div className="space-y-8">
          {desks.map((desk, dIdx) => {
            const isCurrent = dIdx === activeDeskIdx;
            return (
              <section key={desk.id} className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onSelectDesk(dIdx)}
                    className="inline-flex items-center gap-2.5 text-left group"
                  >
                    <span
                      className="h-4 w-[3px] rounded-full shrink-0"
                      style={{ background: deskColor(desk.id) }}
                    />
                    <span className="text-[15px] font-semibold text-[var(--pd-ink)] group-hover:text-[var(--pd-accent)] transition-colors">
                      {desk.name}
                    </span>
                    {isCurrent && <span className="pd-tag is-accent">当前</span>}
                  </button>
                  <span className="pd-mono text-[11.5px] text-[var(--pd-ink-4)]">
                    {desk.primaryDocs.length} / {MAX_PRIMARY_DOCS}
                  </span>
                </div>

                {desk.primaryDocs.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => onSelectDesk(dIdx)}
                    className={`rounded-2xl border px-4 py-3.5 text-left w-full sm:w-auto sm:min-w-[260px] space-y-1 transition-all hover:border-[var(--pd-edge-strong)] ${
                      isCurrent ? "border-[var(--pd-accent-line)] bg-[var(--pd-paper)]" : "border-[var(--pd-edge)] bg-[var(--pd-paper)]"
                    }`}
                  >
                    <strong className="block text-[13.5px] font-medium text-[var(--pd-ink)]">空书桌 · 点击进入</strong>
                    {(desk.topic?.scope || desk.project?.goal) && (
                      <span className="block text-[12px] text-[var(--pd-ink-3)] line-clamp-1">
                        {desk.topic?.scope || desk.project?.goal}
                      </span>
                    )}
                  </button>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {desk.primaryDocs.map((doc, i) => (
                      <div
                        key={paperKey(doc)}
                        className="group relative rounded-2xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] transition-all hover:-translate-y-0.5 hover:border-[var(--pd-edge-strong)] hover:shadow-[var(--pd-shadow-subtle)]"
                      >
                        <button
                          type="button"
                          onClick={() => onSelectDesk(dIdx, doc)}
                          className="w-full p-4 text-left space-y-1.5"
                        >
                          <span className="block pd-mono text-[11px] text-[var(--pd-ink-4)]">
                            {String(i + 1).padStart(2, "0")} · {doc.kind === "note" ? "笔记" : doc.kind === "home" ? "主页" : "任务"}
                          </span>
                          <strong className="block text-[14px] font-semibold text-[var(--pd-ink)] truncate">
                            {doc.title ?? doc.id}
                          </strong>
                        </button>
                        {onReorderPaper && desk.primaryDocs.length >= 2 && (
                          <div className="pd-overview-reorder">
                            <button
                              type="button"
                              disabled={i === 0}
                              aria-label={`将《${doc.title ?? doc.id}》左移`}
                              title="向左移"
                              onClick={e => {
                                e.stopPropagation();
                                onReorderPaper(desk.id, i, i - 1);
                              }}
                              className="pd-overview-move-btn"
                            >
                              <ArrowLeft size={12} strokeWidth={1.7} />
                            </button>
                            <button
                              type="button"
                              disabled={i === desk.primaryDocs.length - 1}
                              aria-label={`将《${doc.title ?? doc.id}》右移`}
                              title="向右移"
                              onClick={e => {
                                e.stopPropagation();
                                onReorderPaper(desk.id, i, i + 1);
                              }}
                              className="pd-overview-move-btn"
                            >
                              <ArrowRight size={12} strokeWidth={1.7} />
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function PersonalMaintenance({ hub }: Pick<Session, "hub">) {
  const [mode, setMode] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    void hub.personalSettings?.().then(settings => {
      if (active && settings) setMode(settings.maintenance ? "daily" : settings.automatic_writes ? "basic" : "ask");
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [hub]);
  if (!hub.setPersonalSettings || (!mode && !error)) return null;
  const change = async (next: string) => {
    setError(false);
    setSaving(true);
    try {
      const settings = await hub.setPersonalSettings!({ automatic_writes: next !== "ask", maintenance: next === "daily" });
      setMode(settings.maintenance ? "daily" : settings.automatic_writes ? "basic" : "ask");
    } catch { setError(true); }
    finally { setSaving(false); }
  };
  return (
    <label className="block space-y-2 text-sm text-[var(--pd-ink-2)]">
      <span className="block">{t("Personal calendar and to-dos")}</span>
      {mode && <select className="pd-select w-full" value={mode} disabled={saving} onChange={e => void change(e.target.value)}>
        <option value="ask">{t("Ask before writing")}</option>
        <option value="basic">{t("Auto-create and edit selected items")}</option>
        <option value="daily">{t("Auto · 08:00 review · Ask on conflicts")}</option>
      </select>}
      {error && <span role="alert">{t("Unable to update personal settings.")}</span>}
    </label>
  );
}

export function DeskQuickSettings({
  session,
  open,
  onClose,
  theme: _theme,
  name,
  setInterface,
  signOut,
  onSpeak,
}: {
  open: boolean;
  onClose(): void;
  session: Session;
  theme: "light" | "dark";
  name: string;
  setInterface: SetInterface;
  signOut(): void;
  onSpeak(text: string): void;
}) {
  const mode = useSyncExternalStore(onTheme, themeChoice, () => "system" as const);
  if (!open) return null;
  const currentLang = lang();
  const initial = (name.trim()[0] ?? "L").toUpperCase();

  const themeOptions: Array<{ value: ThemeChoice; label: string; icon: typeof Sun }> = [
    { value: "system", label: t("Follow system"), icon: Monitor },
    { value: "light", label: t("Light"), icon: Sun },
    { value: "dark", label: t("Dark"), icon: Moon },
  ];

  return (
    <div
      className="pd-popover-backdrop absolute inset-0 z-47"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <aside
        aria-label={t("Settings")}
        className="pd-popover-panel pd-popover-right pd-popover-narrow"
      >
        <div className="pd-popover-header">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--pd-ink)] text-[11px] font-semibold text-[var(--pd-paper)]">
              {initial}
            </span>
            <span className="pd-popover-title truncate">{name}</span>
          </div>
          <button type="button" onClick={onClose} aria-label={t("Close")} className="pd-icon-btn !w-7 !h-7 shrink-0">
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {/* Appearance: 3-Way System / Light / Dark */}
          <div className="space-y-2">
            <div className="text-[12px] font-medium text-[var(--pd-ink-2)]">{t("Theme")}</div>
            <div className="pd-seg w-full grid grid-cols-3">
              {themeOptions.map(opt => {
                const Icon = opt.icon;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={mode === opt.value}
                    onClick={() => setTheme(opt.value)}
                    className="pd-seg-btn w-full"
                  >
                    <Icon size={12.5} strokeWidth={1.6} />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <PersonalMaintenance hub={session.hub} />
          {/* Language */}
          <div className="flex items-center justify-between gap-3">
            <span className="text-[12.5px] font-medium text-[var(--pd-ink-2)]">{t("Language")}</span>
            <div className="pd-seg">
              <button
                type="button"
                aria-pressed={currentLang === "zh"}
                onClick={() => setLang("zh")}
                className="pd-seg-btn"
              >
                中文
              </button>
              <button
                type="button"
                aria-pressed={currentLang === "en"}
                onClick={() => setLang("en")}
                className="pd-seg-btn"
              >
                English
              </button>
            </div>
          </div>

          {/* Foreground Assistant Picker */}
          <div className="pt-3.5 border-t border-[var(--pd-edge)]">
            <ForegroundPicker session={session} />
          </div>

          {/* Utility Rows */}
          <div className="pt-2 border-t border-[var(--pd-edge)] space-y-0.5">
            <button
              type="button"
              onClick={() => { onClose(); void import("../assistant-markdown.ts").then(m=>m.openAssistantMarkdown(session.client)); }}
              className="pd-list-row text-[13px]"
            >
              <span>{t("System configuration")}</span>
            </button>
            <button
              type="button"
              onClick={() => { onClose(); openUsageDialog(session.client); }}
              className="pd-list-row text-[13px]"
            >
              <span className="inline-flex items-center gap-2.5">
                <BarChart3 size={15} strokeWidth={1.6} className="text-[var(--pd-ink-3)]" />
                <span>{t("Usage & balance")}</span>
              </span>
              <ChevronRight size={14} strokeWidth={1.6} className="text-[var(--pd-ink-4)]" />
            </button>

            <button
              type="button"
              onClick={() => {
                onClose();
                void setInterface("classic").catch(cause => onSpeak(cause instanceof Error ? cause.message : errorText(cause)));
              }}
              className="pd-list-row text-[13px]"
            >
              <span className="inline-flex items-center gap-2.5">
                <PanelLeft size={15} strokeWidth={1.6} className="text-[var(--pd-ink-3)]" />
                <span>{t("Classic interface")}</span>
              </span>
              <ArrowRight size={14} strokeWidth={1.6} className="text-[var(--pd-ink-4)]" />
            </button>
          </div>

          <div className="pt-2 border-t border-[var(--pd-edge)]">
            <button
              type="button"
              onClick={signOut}
              className="pd-list-row text-[13px] !text-[var(--pd-crimson)]"
            >
              <span className="inline-flex items-center gap-2.5">
                <LogOut size={15} strokeWidth={1.6} />
                <span>{t("Sign out")}</span>
              </span>
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
}
