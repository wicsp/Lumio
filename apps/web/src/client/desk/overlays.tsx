import { useResource } from "./resources.ts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Capture, InboxIntentResult, Job, Notice, WorkTask } from "@lumio/schema";
import { CheckSquare, FileText, Inbox, Moon, PlayCircle, Plus, Search, Sparkles, Sun, X } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { deskColor } from "./current-desk.tsx";
import { ForegroundPicker } from "./foreground-picker.tsx";
import { openUsageDialog } from "../ai-usage.ts";
import { captureInput } from "../capture-input.ts";
import { newRequestId, taskCreateCommand } from "../commands.ts";
import { ago } from "../format.ts";
import type { SetInterface } from "../frontend.ts";
import { lang, setLang, t } from "../i18n.ts";
import { setTheme } from "../theme.ts";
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
      onSpeak(`已新建棉纸《${created.metadata.title}》并摆上当前桌面。`);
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
        taskCreateCommand({ title, description: "", project: activeDesk.project?.id }),
      );
      onClose();
      onRefresh();
      if (result.kind === "task") {
        onAddPrimary({ kind: "task", id: result.task.id, title: result.task.title });
        onSpeak(`已新建任务《${result.task.title}》并摆上当前桌面。`);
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
      className="pd-modal-backdrop pd-cmd-backdrop absolute inset-0 z-50 flex items-start justify-center bg-black/28 backdrop-blur-[4px]"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-label="拿资料上桌"
        className="w-full max-w-[580px] max-h-full flex flex-col rounded-2xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] shadow-[var(--pd-shadow-float)] overflow-hidden"
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--pd-edge)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--pd-ink-3)] shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜一篇笔记、任务，或直接输入标题新建纸张摆上桌面…"
            className="w-full min-w-0 text-[15px] text-[var(--pd-ink)] placeholder:text-[var(--pd-ink-3)] focus:outline-none"
          />
          <kbd className="pd-hud-key shrink-0 rounded border border-[var(--pd-edge)] bg-[var(--pd-back)] px-1.5 py-0.5 text-[11px] text-[var(--pd-ink-3)]">
            ESC
          </kbd>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("Close")}
            className="pd-touch-icon shrink-0 rounded-lg p-1 text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <p className="mx-3 mt-2 shrink-0 rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-1.5 text-xs text-[var(--pd-crimson)]">
            {error}
          </p>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
          {notes.map(note => (
            <div
              key={note.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 hover:bg-[var(--pd-back)] transition-colors"
            >
              <button
                type="button"
                onClick={() => { onClose(); onAddPrimary({ kind: "note", id: note.id, title: note.title }); }}
                className="flex items-center gap-2.5 min-w-[160px] flex-1 text-left"
              >
                <FileText className="h-4 w-4 shrink-0 text-[var(--pd-ink-3)]" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium text-[var(--pd-ink)]">{note.title}</div>
                  <div className="text-[11px] text-[var(--pd-ink-3)]">{note.type}</div>
                </div>
              </button>
              <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                <button
                  type="button"
                  onClick={() => { onClose(); onPullRef({ kind: "note", id: note.id, title: note.title }, "⌘K 搜索"); }}
                  className="rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-1 text-[11.5px] text-[var(--pd-ink-2)] hover:bg-[var(--pd-ink)] hover:text-[var(--pd-paper)]"
                >
                  拉为右侧参考
                </button>
                <button
                  type="button"
                  onClick={() => { onClose(); onAddPrimary({ kind: "note", id: note.id, title: note.title }); }}
                  className="rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-1 text-[11.5px] text-[var(--pd-ink-2)] hover:bg-[var(--pd-ink)] hover:text-[var(--pd-paper)]"
                >
                  摆为主文档
                </button>
              </div>
            </div>
          ))}

          {tasks.map(task => (
            <div
              key={task.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 hover:bg-[var(--pd-back)] transition-colors"
            >
              <button
                type="button"
                onClick={() => { onClose(); onAddPrimary({ kind: "task", id: task.id, title: task.title }); }}
                className="flex items-center gap-2.5 min-w-[160px] flex-1 text-left"
              >
                <CheckSquare className="h-4 w-4 shrink-0 text-[var(--pd-ink-3)]" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium text-[var(--pd-ink)]">{task.title}</div>
                  <div className="text-[11px] text-[var(--pd-ink-3)]">{t("Task")}</div>
                </div>
              </button>
              <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                <button
                  type="button"
                  onClick={() => { onClose(); onPullRef({ kind: "task", id: task.id, title: task.title }, "⌘K 搜索"); }}
                  className="rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-1 text-[11.5px] text-[var(--pd-ink-2)] hover:bg-[var(--pd-ink)] hover:text-[var(--pd-paper)]"
                >
                  拉为右侧参考
                </button>
                <button
                  type="button"
                  onClick={() => { onClose(); onAddPrimary({ kind: "task", id: task.id, title: task.title }); }}
                  className="rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-1 text-[11.5px] text-[var(--pd-ink-2)] hover:bg-[var(--pd-ink)] hover:text-[var(--pd-paper)]"
                >
                  摆为主文档
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-dashed border-[var(--pd-edge)] bg-[var(--pd-paper)] px-4 py-2.5">
          <span className="text-xs text-[var(--pd-ink-3)] truncate max-w-full">
            {query.trim() ? `用「${query.trim()}」新建：` : "快速新建并摆上当前桌面："}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={creating}
              onClick={() => void createBlankNote()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] px-2.5 py-1.5 text-xs font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-back)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建笔记纸</span>
            </button>
            <button
              type="button"
              disabled={creating}
              onClick={() => void createQuickTask()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] px-2.5 py-1.5 text-xs font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-back)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建任务纸</span>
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
  modern,
  onSelectDesk,
  onOpenOverview,
  onOpenNewTopic,
  onClose,
}: {
  open: boolean;
  desks: readonly DeskModel[];
  activeDeskIdx: number;
  modern: boolean;
  onSelectDesk(deskId: string): void;
  onOpenOverview(): void;
  onOpenNewTopic(): void;
  onClose(): void;
}) {
  if (!open) return null;

  return (
    <div
      className="pd-popover-backdrop absolute inset-0 z-47"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <aside
        aria-label="切换书桌"
        className="pd-popover-panel pd-popover-narrow flex flex-col rounded-2xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] shadow-[var(--pd-shadow-float)] overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2.5 border-b border-[var(--pd-edge)]">
          <span className="text-xs font-semibold text-[var(--pd-ink)]">切换书桌</span>
          <button type="button" onClick={onClose} className="shrink-0 text-xs text-[var(--pd-ink-3)] hover:text-[var(--pd-ink)]">
            收起
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
          {desks.map((desk, idx) => {
            const active = idx === activeDeskIdx;
            return (
              <button
                key={desk.id}
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => {
                  onClose();
                  onSelectDesk(desk.id);
                }}
                className={`w-full flex items-center justify-between gap-2.5 rounded-xl px-3 py-2 text-left transition-colors ${
                  active
                    ? "bg-[var(--pd-accent-soft)] text-[var(--pd-ink)] font-medium"
                    : "text-[var(--pd-ink-2)] hover:bg-[var(--pd-back)]"
                }`}
              >
                <span className="flex items-center gap-2 min-w-0 flex-1">
                  <span
                    className="h-3.5 w-1 shrink-0 rounded-full"
                    style={{ background: deskColor(desk.id) }}
                  />
                  <span className="pd-mono text-[11px] text-[var(--pd-ink-3)] shrink-0">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                  <span className="truncate text-[13.5px] text-[var(--pd-ink)]">{desk.name}</span>
                </span>
                <span className="shrink-0 text-[11px] text-[var(--pd-ink-3)]">
                  {desk.primaryDocs.length}/{MAX_PRIMARY_DOCS}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-dashed border-[var(--pd-edge)] px-3 py-2">
          {modern ? (
            <button
              type="button"
              onClick={() => { onClose(); onOpenNewTopic(); }}
              className="rounded-lg border border-[var(--pd-edge-strong)] bg-[var(--pd-back)] px-2.5 py-1 text-xs font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-paper)]"
            >
              ＋ 新建主题
            </button>
          ) : <span />}
          <button
            type="button"
            onClick={() => { onClose(); onOpenOverview(); }}
            className="text-xs text-[var(--pd-accent)] hover:underline"
          >
            鸟瞰全部书桌
          </button>
        </div>
      </aside>
    </div>
  );
}

export function CornerTrayPopover({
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
  const recent = useResource("pd:recent-jobs", revision, () => session.client.executionJobs({ limit: 15 }), open && tab === "runs");
  const history = recent.data ?? jobs;
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [dropText, setDropText] = useState("");
  const [dropping, setDropping] = useState(false);
  const [dropError, setDropError] = useState("");
  const [routedIntent, setRoutedIntent] = useState<{ rawText: string; captureNoteId?: string; result: InboxIntentResult }>();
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
        setRoutedIntent({ rawText: raw, captureNoteId, result: routeRes.value });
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
        const created = await session.client.workCommand(
          taskCreateCommand({
            title: result.suggested_title,
            description: rawText,
            project: result.suggested_desk && result.suggested_desk !== "free" ? result.suggested_desk : undefined,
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
        className="pd-popover-panel pd-popover-wide flex flex-col rounded-2xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] shadow-[var(--pd-shadow-float)] overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 pt-3 pb-2 border-b border-[var(--pd-edge)]">
          <div className="flex items-center gap-1 min-w-0 overflow-x-auto [scrollbar-width:none]">
            <button
              type="button"
              onClick={() => setTab("attention")}
              className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                tab === "attention" ? "bg-[var(--pd-ink)] text-[var(--pd-paper)]" : "text-[var(--pd-ink-2)] hover:bg-[var(--pd-back)]"
              }`}
            >
              待处理{decisions.length + notices.length > 0 ? ` (${decisions.length + notices.length})` : ""}
            </button>
            <button
              type="button"
              onClick={() => setTab("inbox")}
              className={`shrink-0 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                tab === "inbox" ? "bg-[var(--pd-ink)] text-[var(--pd-paper)]" : "text-[var(--pd-ink-2)] hover:bg-[var(--pd-back)]"
              }`}
            >
              <Inbox className="h-3 w-3" />
              {t("Received material")}
            </button>
            <button
              type="button"
              onClick={() => setTab("runs")}
              className={`shrink-0 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                tab === "runs" ? "bg-[var(--pd-ink)] text-[var(--pd-paper)]" : "text-[var(--pd-ink-2)] hover:bg-[var(--pd-back)]"
              }`}
            >
              <PlayCircle className="h-3 w-3" />
              运行{runningCount > 0 ? ` (${runningCount})` : ""}
            </button>
          </div>
          <button type="button" onClick={onClose} className="shrink-0 text-[11.5px] text-[var(--pd-ink-3)] hover:text-[var(--pd-ink)]">
            收起
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-2.5">
        {tab === "attention" && (
          <>
            {decisions.length === 0 && notices.length === 0 && (
              <p className="py-4 text-center text-xs text-[var(--pd-ink-3)]">桌角很安静，目前没有需要拍板或查看的事。</p>
            )}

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
                  className="w-full text-left rounded-xl border border-[var(--pd-crimson)]/30 bg-[var(--pd-approval)] p-3 space-y-1 hover:border-[var(--pd-crimson)]/60 transition-colors"
                >
                  <span className="block text-[11px] font-semibold text-[var(--pd-crimson)]">
                    ⚠ L2 待你拍板 · 人话意图卡
                  </span>
                  <strong className="block text-[13.5px] font-semibold text-[var(--pd-ink)] truncate">{title}</strong>
                  <span className="block text-xs text-[var(--pd-ink-2)] line-clamp-2">{desc}</span>
                </button>
              );
            })}

            {notices.slice(0, 6).map(notice => (
              <button
                key={notice.id}
                type="button"
                onClick={() => { onClose(); onOpenNotice(notice); }}
                className="w-full text-left rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-3 space-y-1 hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors"
              >
                <span className="block text-[11px] font-semibold text-[var(--pd-ochre)]">✦ 桌角提醒</span>
                <strong className="block text-[13px] font-semibold text-[var(--pd-ink)] truncate">{noticeTitle(notice)}</strong>
                {notice.summary && (
                  <span className="block text-xs text-[var(--pd-ink-2)] line-clamp-2">{noticePreview(notice.summary)}</span>
                )}
              </button>
            ))}
          </>
        )}

        {tab === "inbox" && (
          <>
            {session.client.supportsSharedInput?.() ? <p className="text-xs">{t("Use the input below to add material.")}</p> : <form onSubmit={e => void submitDrop(e)} className="flex items-center gap-1.5">
              <input
                value={dropText}
                onChange={e => setDropText(e.target.value)}
                disabled={dropping}
                placeholder="丢一条链接、论文或随手想法…"
                className="flex-1 min-w-0 rounded-xl border border-[var(--pd-edge-strong)] bg-[var(--pd-back)] px-3 py-2 text-xs text-[var(--pd-ink)] placeholder:text-[var(--pd-ink-3)] focus:bg-[var(--pd-paper)]"
              />
              <button
                type="submit"
                disabled={dropping || !dropText.trim()}
                className="shrink-0 rounded-xl bg-[var(--pd-ink)] px-3 py-2 text-xs font-medium text-[var(--pd-paper)] disabled:opacity-40"
              >
                投入
              </button>
            </form>}
            {dropError && (
              <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-2.5 py-1.5 text-xs text-[var(--pd-crimson)]">
                {dropError}
              </p>
            )}
            {routedIntent && (
              <div className="rounded-xl border border-[var(--pd-accent)]/40 bg-[var(--pd-chat)] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[var(--pd-accent)]">
                  <span className="inline-flex items-center gap-1">
                    <Sparkles className="h-3 w-3" />
                    意图识别：{routedIntent.result.intent === "task" ? "待办任务" : routedIntent.result.intent === "reference" ? "参考资料" : routedIntent.result.intent === "idea" ? "想法灵感" : "知识笔记"}
                  </span>
                  {routedIntent.result.suggested_desk_name && (
                    <span className="text-[var(--pd-ink-2)]">→ {routedIntent.result.suggested_desk_name}</span>
                  )}
                </div>
                <div className="text-xs font-medium text-[var(--pd-ink)] truncate">
                  {routedIntent.result.suggested_title}
                </div>
                <p className="text-[11.5px] leading-relaxed text-[var(--pd-ink-2)]">
                  {routedIntent.result.reason}
                </p>
                <div className="flex items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={applyingIntent}
                    onClick={() => void applyRoutedIntent()}
                    className="rounded-lg bg-[var(--pd-ink)] px-3 py-1 text-[11.5px] font-medium text-[var(--pd-paper)] disabled:opacity-45"
                  >
                    {applyingIntent ? "处理中…" : "一键采纳"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRoutedIntent(undefined)}
                    className="rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2.5 py-1 text-[11.5px] text-[var(--pd-ink-2)]"
                  >
                    留在收件箱
                  </button>
                </div>
              </div>
            )}
            {loadingInbox && captures.length === 0 && (
              <p className="py-3 text-center text-xs text-[var(--pd-ink-3)]">{t("Loading…")}</p>
            )}
            {!loadingInbox && captures.length === 0 && (
              <p className="py-4 text-center text-xs text-[var(--pd-ink-3)]">{t("No material yet.")}</p>
            )}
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
                  className="w-full text-left rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-2.5 space-y-0.5 hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors disabled:opacity-60"
                >
                  <div className="flex items-center justify-between gap-2">
                    <strong className="truncate text-[13px] font-medium text-[var(--pd-ink)]">{title}</strong>
                    <span className="shrink-0 text-[10.5px] text-[var(--pd-ink-3)]">{ago(item.created)}</span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-[var(--pd-ink-3)]">
                    <span>{item.kind ?? "capture"}</span>
                    <span>{noteId ? "拉到右侧 →" : item.state}</span>
                  </div>
                </button>
              );
            })}
          </>
        )}

        {tab === "runs" && (
          <>
            {history.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--pd-ink-3)]">最近没有 Agent 执行记录。</p>
            ) : (
              history.slice(0, 15).map(job => {
                const isLive = job.status === "running" || job.status === "queued";
                const engine = job.spec.run.kind === "agent" ? job.spec.run.engine : "Command";
                return (
                  <button
                    key={job.spec.id}
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenJob(job.spec.id, job.spec.source?.task ?? `${engine} @ ${job.spec.runtime}`);
                    }}
                    className="w-full text-left rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-2.5 space-y-1 hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold">
                        <span
                          className={`h-2 w-2 rounded-full ${
                            isLive
                              ? "bg-[var(--pd-sage)] animate-pulse"
                              : job.status === "failed"
                                ? "bg-[var(--pd-crimson)]"
                                : "bg-[var(--pd-ink-3)]"
                          }`}
                        />
                        <span className={isLive ? "text-[var(--pd-sage)]" : "text-[var(--pd-ink-2)]"}>
                          {job.status}
                        </span>
                      </span>
                      <span className="text-[10.5px] text-[var(--pd-ink-3)]">{ago(job.spec.created)}</span>
                    </div>
                    <div className="truncate text-[13px] font-medium text-[var(--pd-ink)]">
                      {engine} @ {job.spec.runtime}
                    </div>
                    {job.result?.report && (
                      <div className="line-clamp-1 text-[11.5px] text-[var(--pd-ink-2)]">
                        {job.result.report.replace(/\s+/g, " ").slice(0, 90)}
                      </div>
                    )}
                  </button>
                );
              })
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
  onClose,
}: {
  open: boolean;
  desks: readonly DeskModel[];
  activeDeskIdx: number;
  onSelectDesk(deskIdx: number, target?: PaperRef | "summary"): void;
  onClose(): void;
}) {
  if (!open) return null;

  return (
    <div
      className="pd-overview-layer absolute inset-0 z-38 overflow-y-auto"
      style={{ background: "color-mix(in srgb, var(--pd-desk) 94%, transparent)", backdropFilter: "blur(16px)" }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="mx-auto max-w-[1120px] space-y-4">
        {desks.map((desk, dIdx) => (
          <section
            key={desk.id}
            className={`rounded-2xl border p-4 transition-colors ${
              dIdx === activeDeskIdx
                ? "border-[var(--pd-edge-strong)] bg-[var(--pd-paper)]/92 shadow-sm"
                : "border-[var(--pd-edge)] bg-[var(--pd-paper)]/65"
            }`}
          >
            <div className="flex items-center justify-between mb-3">
              <button
                type="button"
                onClick={() => onSelectDesk(dIdx)}
                className="text-[13.5px] font-semibold text-[var(--pd-ink)] hover:text-[var(--pd-accent)]"
              >
                {String(dIdx + 1).padStart(2, "0")} · {desk.name}
              </button>
              <span className="text-xs text-[var(--pd-ink-3)]">
                {desk.primaryDocs.length} / {MAX_PRIMARY_DOCS} 主文档
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <button
                type="button"
                onClick={() => onSelectDesk(dIdx, "summary")}
                className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-summary)] p-3 text-left space-y-1 hover:border-[var(--pd-ink-2)] transition-colors"
              >
                <span className="block text-[11px] text-[var(--pd-ink-3)]">00 · 状态卡</span>
                <strong className="block pd-serif text-sm text-[var(--pd-ink)] truncate">
                  {desk.name} · 总结与待办
                </strong>
                <span className="block text-xs text-[var(--pd-ink-3)] line-clamp-2">
                  {desk.project?.goal || "本桌目标与待办总览"}
                </span>
              </button>
              {desk.primaryDocs.map((doc, i) => (
                <button
                  key={paperKey(doc)}
                  type="button"
                  onClick={() => onSelectDesk(dIdx, doc)}
                  className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] p-3 text-left space-y-1 hover:border-[var(--pd-ink-2)] transition-colors"
                >
                  <span className="block text-[11px] text-[var(--pd-ink-3)]">
                    0{i + 1} · {doc.kind === "note" ? "笔记纸" : doc.kind === "home" ? "主页纸" : "任务纸"}
                  </span>
                  <strong className="block pd-serif text-sm text-[var(--pd-ink)] truncate">
                    {doc.title ?? doc.id}
                  </strong>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

export function DeskQuickSettings({
  session,
  open,
  onClose,
  theme,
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
  if (!open) return null;
  const currentLang = lang();
  return (
    <div
      className="pd-popover-backdrop absolute inset-0 z-47"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <aside
        aria-label={t("Settings")}
        className="pd-popover-panel pd-popover-narrow flex flex-col rounded-2xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] shadow-[var(--pd-shadow-float)] overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-3 border-b border-[var(--pd-edge)]">
          <span className="text-xs font-semibold text-[var(--pd-ink)] truncate">{name} · {t("Paper desk")}</span>
          <button type="button" onClick={onClose} className="shrink-0 text-xs text-[var(--pd-ink-3)] hover:text-[var(--pd-ink)]">收起</button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-[var(--pd-ink-2)]">主题</span>
            <button
              type="button"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-back)] px-2.5 py-1 text-[var(--pd-ink)]"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              <span>{theme === "dark" ? "切到浅色" : "切到深色"}</span>
            </button>
          </div>

          <div className="flex items-center justify-between text-xs">
            <span className="text-[var(--pd-ink-2)]">{t("Language")}</span>
            <button
              type="button"
              onClick={() => setLang(currentLang === "zh" ? "en" : "zh")}
              className="rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-back)] px-2.5 py-1 text-[var(--pd-ink)]"
            >
              {currentLang === "zh" ? "English" : "中文"}
            </button>
          </div>

          <ForegroundPicker session={session} />
          <button
            type="button"
            onClick={() => { onClose(); openUsageDialog(session.client); }}
            className="w-full rounded-lg py-1 text-left text-sm text-[var(--pd-ink)] hover:text-[var(--pd-accent)]"
          >
            {t("Usage & balance")}
          </button>

          <div className="border-t border-dashed border-[var(--pd-edge)] pt-3 space-y-1.5">
            <div className="text-[11px] text-[var(--pd-ink-3)]">{t("Web interface")}</div>
            <button
              type="button"
              onClick={() => {
                onClose();
                void setInterface("classic").catch(cause => onSpeak(cause instanceof Error ? cause.message : errorText(cause)));
              }}
              className="w-full rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-back)] px-2.5 py-1.5 text-xs text-[var(--pd-ink)] hover:border-[var(--pd-edge-strong)]"
            >
              {t("Classic interface")}
            </button>
          </div>

          <div className="border-t border-dashed border-[var(--pd-edge)] pt-2.5 flex justify-end">
            <button
              type="button"
              onClick={signOut}
              className="text-xs text-[var(--pd-crimson)] hover:underline"
            >
              {t("Sign out")}
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
}
