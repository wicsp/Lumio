import { TopicFilesPanel } from "./topic-files-panel.tsx";
import { ReadingShelf } from "./reading-shelf.tsx";
import { useState, useEffect, useRef, type FormEvent } from "react";
import { ArrowUpRight, FileText, Home, Plus, RefreshCw, SlidersHorizontal, Sparkles, X } from "lucide-react";
import type { DeskBrief, DeskTopic, Job, TopicCommand, WorkProject, WorkTask } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { taskCreateCommand, workPatchCommand } from "../commands.ts";
import { ago, dueLabel } from "../format.ts";
import type { topicTaskGroups } from "../execution-groups.ts";
import { t } from "../i18n.ts";
import { turnGroup, turnText } from "../turn.ts";
import type { DeskModel, PaperRef } from "./state.ts";

type Change = (action: TopicCommand["action"]) => Promise<void>;

export function ArchivedTopics({ topics, change }: { topics: DeskTopic[]; change: Change }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const archived = topics.filter(topic => topic.archived);
  if (!archived.length) return null;
  return (
    <details className="pd-disclosure">
      <summary>
        {t("Archived topics")}
        <span className="pd-mono text-[11px] text-[var(--pd-ink-4)] ml-1">{archived.length}</span>
      </summary>
      <div className="pd-disclosure-body space-y-0.5">
        {archived.map(topic => (
          <button
            key={topic.id}
            type="button"
            className="pd-sum-item"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError("");
              void change({ op: "archive", id: topic.id, archived: false })
                .catch(err => setError(errorText(err)))
                .finally(() => setBusy(false));
            }}
          >
            <span className="truncate font-medium">{topic.title}</span>
            <span className="shrink-0 text-[11.5px] text-[var(--pd-accent)]">{t("Restore topic")}</span>
          </button>
        ))}
        {error && <p role="alert" className="pd-alert">{error}</p>}
      </div>
    </details>
  );
}

export function TopicDialog({
  session,
  projects,
  tasks,
  current,
  dismiss,
  legacy,
  change,
}: {
  session: Session;
  projects: WorkProject[];
  tasks: readonly WorkTask[];
  current?: PaperRef;
  dismiss(): void;
  legacy(id: string): void;
  change: Change;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [scope, setScope] = useState("");
  const [home, setHome] = useState("");
  const [cost, setCost] = useState<Awaited<ReturnType<Session["client"]["retentionInventory"]>>>();
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<PaperRef[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(
      () =>
        void session.client
          .search(query, { limit: 10 })
          .then(result => {
            if (live)
              setOptions(
                result.hits.flatMap(h =>
                  h.note.id ? [{ kind: "note" as const, id: h.note.id, title: h.note.title }] : [],
                ),
              );
          })
          .catch(() => {}),
      240,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [session, query]);

  const choices = [
    ...new Map([...(current?.kind === "note" ? [current] : []), ...options].map(o => [o.id, o])).values(),
  ].filter(p => /^(idea|src|pap|exp|post)_/.test(p.id));

  return (
    <dialog
      ref={dialog}
      onClose={dismiss}
      onClick={e => { if (e.target === e.currentTarget) dismiss(); }}
      aria-label="新建主题"
      className="pd-topic-dialog m-auto w-[min(468px,calc(100vw-24px-env(safe-area-inset-left)-env(safe-area-inset-right)))] p-6 text-[var(--pd-ink)]"
    >
      <form
        className="space-y-4 text-[13.5px]"
        onSubmit={e => {
          e.preventDefault();
          if (busy || !title.trim()) return;
          setBusy(true);
          void change({ op: "open", title: title.trim(), scope: scope.trim(), home: home || undefined }).catch(
            err => {
              setError(errorText(err));
              setBusy(false);
            },
          );
        }}
      >
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--pd-edge)]">
          <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--pd-ink)]">新建主题</h2>
          <button
            type="button"
            onClick={dismiss}
            aria-label={t("Close")}
            className="pd-icon-btn"
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <label className="block space-y-1.5">
          <span className="block text-[12.5px] font-medium text-[var(--pd-ink-2)]">主题名称</span>
          <input
            className="pd-input"
            maxLength={180}
            required
            autoFocus
            value={title}
            onChange={e => setTitle(e.target.value)}
            placeholder="例如：博士研究进展"
          />
        </label>

        <div className="space-y-2">
          <label className="block space-y-1.5">
            <span className="block text-[12.5px] font-medium text-[var(--pd-ink-2)]">首页笔记</span>
            <input
              className="pd-input"
              value={query}
              onChange={e => {
                setQuery(e.target.value);
                setHome("");
              }}
              placeholder="搜索已有笔记，或留空新建"
            />
          </label>
          <select aria-label="选择首页" className="pd-select" value={home} onChange={e => setHome(e.target.value)}>
            <option value="">新建空白笔记</option>
            {choices.map(p => (
              <option key={p.id} value={p.id}>
                {p.title || p.id}
                {current?.id === p.id ? " · 当前笔记" : ""}
              </option>
            ))}
          </select>
        </div>

        <label className="block space-y-1.5">
          <span className="block text-[12.5px] font-medium text-[var(--pd-ink-2)]">关注范围</span>
          <textarea
            className="pd-textarea"
            maxLength={1200}
            rows={3}
            value={scope}
            onChange={e => setScope(e.target.value)}
            placeholder="可选：说明本次关注的重点、成果或风险"
          />
        </label>

        <p className="text-[12px] text-[var(--pd-ink-3)] leading-relaxed">
          关闭主题仅收起本桌布局，笔记、任务和运行记录都会保留。
        </p>

        {error && <p role="alert" className="pd-alert">{error}</p>}

        <div className="flex items-center justify-end gap-2 pt-2">
          <button type="button" onClick={dismiss} className="pd-btn pd-btn-ghost">
            取消
          </button>
          <button
            type="submit"
            disabled={busy || !title.trim()}
            className="pd-btn pd-btn-primary"
          >
            打开主题
          </button>
        </div>

        <details
          className="pd-disclosure"
          onToggle={e => {
            if (e.currentTarget.open && !cost)
              void session.client
                .retentionInventory()
                .then(setCost)
                .catch(() => setError("暂时无法读取存储清单"));
          }}
        >
          <summary>
            旧项目与保留情况
            <span className="pd-mono text-[11px] text-[var(--pd-ink-4)] ml-1">{projects.length}</span>
          </summary>
          <div className="pd-disclosure-body text-[12.5px]">
            {cost && (
              <div className="pd-callout space-y-1 text-[12px]">
                <p>
                  本人版本 {cost.versions} 条 · {cost.bytes.toLocaleString()} 字节（手写 {cost.human} 条，原件{" "}
                  {cost.originals} 条，来源关联 {cost.links} 处）。
                </p>
                <p>请求快照 {cost.requests} 条 · {cost.request_bytes.toLocaleString()} 字节。</p>
                <p className="text-[var(--pd-ink-3)]">
                  相邻镜像重复上限 {cost.duplicate_bytes.toLocaleString()} 字节。撤销和来源恢复仍依赖它们，未清理任何记录。
                </p>
              </div>
            )}
            <div className="space-y-2.5">
              {projects.map(p => {
                const count = tasks.filter(task => task.project === p.id).length;
                const engineering =
                  p.repo || p.workdir || p.helpers || p.auto_worktree || p.default_target || p.default_plan;
                return (
                  <div key={p.id} className="pb-2.5 border-b border-[var(--pd-edge)] last:border-b-0 space-y-1">
                    <button type="button" className="pd-link-btn text-[13px]" onClick={() => legacy(p.id)}>
                      <span>{p.title}</span>
                      <ArrowUpRight size={13} strokeWidth={1.6} />
                    </button>
                    <p className="text-[12px] text-[var(--pd-ink-3)]">
                      {[
                        p.description.trim() ? "正文可另存为笔记" : "无正文",
                        p.goal && "保留目标",
                        count ? count + " 个任务引用" : "无任务",
                        engineering && "保留工程配置",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {p.description.trim() && (
                      <details className="text-[12px] text-[var(--pd-ink-3)]">
                        <summary className="cursor-pointer hover:text-[var(--pd-ink)]">笔记预览</summary>
                        <pre className="mt-1.5 whitespace-pre-wrap rounded-lg bg-[var(--pd-surface-2)] p-2.5 pd-mono text-[11.5px] text-[var(--pd-ink-2)]">
                          {p.description}
                        </pre>
                      </details>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </details>
      </form>
    </dialog>
  );
}

const reasons = {
  owner: "Owning topics",
  discussion: "创建时正在阅读",
  watch: "本桌关注",
  dependency: "依赖",
  material: "桌面资料",
  reference: "共同引用",
  model: "AI 建议",
};

/**
 * Top-left popover triggered by the independent desk activity/status button next to the desk switcher.
 * Shows current desk scope/goal, refresh & AI analysis, running tasks, and background reading
 * without occupying permanent reading canvas space or stealing focus.
 */
export function DeskActivityPopover({
  open,
  onClose,
  desk,
  modern,
  tasks,
  jobs,
  brief,
  briefLoading,
  briefError,
  groups,
  runsUnavailable,
  runsLoading,
  session,
  change,
  onRefreshBrief,
  onReload,
  onOpenHome,
  onOpenTopicManage,
  onOpenNewTopic,
  onOpenCmd,
  onShowTask,
  onShowRun,
  onPullNote,
  onSpeak,
}: {
  open: boolean;
  onClose(): void;
  desk: DeskModel;
  modern: boolean;
  tasks: readonly WorkTask[];
  jobs: readonly Job[];
  brief?: DeskBrief;
  briefLoading: boolean;
  briefError?: unknown;
  groups?: ReturnType<typeof topicTaskGroups>;
  runsUnavailable: boolean;
  runsLoading: boolean;
  session: Session;
  change: Change;
  onRefreshBrief(): Promise<void>;
  onReload(): void;
  onOpenHome?(): void;
  onOpenTopicManage?(): void;
  onOpenNewTopic(): void;
  onOpenCmd(): void;
  onShowTask(paper: PaperRef): void;
  onShowRun(jobId: string, title: string): void;
  onPullNote(id: string): void;
  onSpeak(text: string): void;
}) {
  const [scope, setScope] = useState(desk.topic?.scope ?? "");
  const [goalDraft, setGoalDraft] = useState(desk.project?.goal ?? "");
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setScope(desk.topic?.scope ?? "");
    setGoalDraft(desk.project?.goal ?? "");
    setError("");
  }, [desk.id, desk.topic?.scope, desk.project?.goal]);

  if (!open) return null;

  const topic = desk.topic;
  const project = desk.project;
  const byId = new Map(tasks.map(item => [item.id, item]));
  const topicRunning = groups?.running ?? [];
  const legacyTasks = project
    ? tasks.filter(item => item.project === project.id && item.outcome === "open")
    : [];
  const legacyRunning = project
    ? jobs.filter(
        j =>
          (j.status === "running" || j.status === "queued") &&
          (j.project ?? byId.get(j.spec.source?.task ?? "")?.project) === project.id,
      )
    : [];

  async function runAction(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveLegacyGoal() {
    if (!project || busy) return;
    const trimmed = goalDraft.trim();
    if (trimmed === (project.goal ?? "")) return;
    await runAction(async () => {
      const cmd = workPatchCommand(project, { goal: trimmed });
      if (cmd) {
        await session.client.workCommand(cmd);
        onReload();
      }
    });
  }

  async function createLegacyTask(event: FormEvent) {
    event.preventDefault();
    const title = newTaskTitle.trim();
    if (!project || !title || busy) return;
    await runAction(async () => {
      const res = await session.client.workCommand(taskCreateCommand({ title, description: "", project: project.id }));
      setNewTaskTitle("");
      onReload();
      if (res.kind === "task") onSpeak(`已在「${desk.name}」新建任务《${res.task.title}》。`);
    });
  }

  const canAnalyze = topic
    ? !busy && !analyzing && topicRunning.length > 0 && !runsUnavailable && !runsLoading
    : !busy && !analyzing;

  return (
    <div
      className="pd-popover-backdrop absolute inset-0 z-47"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <aside aria-label="本桌动态" className="pd-popover-panel pd-popover-left pd-popover-wide">
        <div className="pd-popover-header">
          <div className="min-w-0">
            <span className="pd-popover-title block truncate">{desk.name} · 动态</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className="pd-btn pd-btn-ghost pd-btn-sm !h-7"
              disabled={busy || briefLoading}
              onClick={() => {
                setError("");
                onReload();
              }}
            >
              <RefreshCw size={12} strokeWidth={1.6} className={briefLoading ? "animate-spin" : ""} />
              <span>{t("Refresh")}</span>
            </button>
            <button
              type="button"
              className="pd-btn pd-btn-ghost pd-btn-sm !h-7 !text-[var(--pd-accent)]"
              disabled={!canAnalyze}
              onClick={() => {
                setError("");
                setAnalyzing(true);
                void onRefreshBrief()
                  .catch(err => setError(errorText(err)))
                  .finally(() => setAnalyzing(false));
              }}
            >
              <Sparkles size={12} strokeWidth={1.6} />
              <span>{analyzing ? t("Checking…") : topic ? "研判" : "更新摘要"}</span>
            </button>
            <button type="button" onClick={onClose} aria-label={t("Close")} className="pd-icon-btn !w-7 !h-7">
              <X size={15} strokeWidth={1.6} />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3.5 space-y-4 text-[13px]">
          {error && <p role="alert" className="pd-alert">{error}</p>}

          {!error && briefError !== undefined && <p role="alert" className="pd-alert">{errorText(briefError)}</p>}

          {/* Scope / Goal */}
          {topic ? (
            <section className="space-y-1.5">
              <div className="pd-section-label">关注范围</div>
              <textarea
                className="pd-textarea text-[13px]"
                rows={2}
                value={scope}
                maxLength={1200}
                onChange={e => setScope(e.target.value)}
                placeholder="写下本桌关注的重点、成果或风险…"
              />
              {scope !== topic.scope && (
                <div>
                  <button
                    type="button"
                    className="pd-btn pd-btn-primary pd-btn-sm"
                    disabled={busy}
                    onClick={() => void runAction(() => change({ op: "scope", id: topic.id, scope }))}
                  >
                    保存关注范围
                  </button>
                </div>
              )}
            </section>
          ) : project ? (
            <section className="space-y-1.5">
              <div className="pd-section-label">项目目标</div>
              <textarea
                className="pd-textarea text-[13px]"
                rows={2}
                value={goalDraft}
                onChange={e => setGoalDraft(e.target.value)}
                onBlur={() => void saveLegacyGoal()}
                placeholder="写下这张桌子的目标或当前重点…"
              />
            </section>
          ) : (
            <section className="space-y-2">
              <p className="text-[12.5px] text-[var(--pd-ink-3)] leading-relaxed">
                自由书桌适合随手阅读与对照；围绕单一议题时，可新建主题集中追踪任务与工作记忆。
              </p>
              {modern && (
                <button
                  type="button"
                  className="pd-btn pd-btn-primary pd-btn-sm"
                  onClick={() => {
                    onClose();
                    onOpenNewTopic();
                  }}
                >
                  <Plus size={13} strokeWidth={1.6} />
                  <span>新建主题</span>
                </button>
              )}
            </section>
          )}

          {/* AI Analysis / Working Memory */}
          {topic && !runsUnavailable && !runsLoading && topicRunning.length > 0 && brief?.evaluator === "model" && (
            <section className="pd-callout is-sage space-y-1.5">
              <h3 className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--pd-sage)]">
                <Sparkles size={12} strokeWidth={1.7} />
                AI 研判
              </h3>
              <p className="text-[12.5px] text-[var(--pd-ink)]">{brief.summary}</p>
              {brief.recent_changes && <p className="text-[12px] text-[var(--pd-ink-2)]">{brief.recent_changes}</p>}
              {brief.suggested_next && <p className="text-[12px] font-medium text-[var(--pd-sage)]">→ {brief.suggested_next}</p>}
            </section>
          )}

          {!topic && brief && (
            <section className="pd-callout is-accent space-y-1.5">
              <div className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--pd-accent)]">
                <Sparkles size={12} strokeWidth={1.7} />
                工作记忆 · {brief.evaluator === "model" ? "模型摘要" : "实时汇总"}
              </div>
              <p className="text-[12.5px] text-[var(--pd-ink)]">{brief.summary}</p>
              {brief.recent_changes && <p className="text-[12px] text-[var(--pd-ink-2)]">{brief.recent_changes}</p>}
              {brief.suggested_next && <p className="text-[12px] font-medium text-[var(--pd-sage)]">→ {brief.suggested_next}</p>}
            </section>
          )}

          {/* Background Reading Shelf for this desk */}
          <ReadingShelf
            session={session}
            desk={desk.id}
            sources={desk.primaryDocs.map(p => p.id)}
            open={id => {
              onClose();
              onPullNote(id);
            }}
          />

          {/* Topic Running Tasks */}
          {topic && (
            <section className="pt-3 border-t border-[var(--pd-edge)] space-y-2">
              <div className="pd-section-head !mb-0">
                <h3 className="pd-section-label">
                  {t("Running tasks")}
                  {!runsUnavailable && !runsLoading && topicRunning.length > 0 && (
                    <span className="pd-mono font-normal text-[var(--pd-sage)] ml-1.5">{topicRunning.length}</span>
                  )}
                </h3>
              </div>

              {runsUnavailable ? (
                <p role="alert" className="pd-alert">{t("Could not refresh task status.")}</p>
              ) : runsLoading ? (
                !error && <p className="text-[12.5px] text-[var(--pd-ink-3)]">{t("Checking…")}</p>
              ) : topicRunning.length === 0 ? (
                <p className="text-[12.5px] text-[var(--pd-ink-3)]">{t("No tasks are running for this topic.")}</p>
              ) : (
                <div className="divide-y divide-[var(--pd-edge)]">
                  {topicRunning.map(({ task, signal: s, runs }) => (
                    <article key={s.task} className="py-2.5 first:pt-1 space-y-1.5">
                      <button
                        type="button"
                        className="text-left text-[13.5px] font-medium text-[var(--pd-ink)] hover:text-[var(--pd-accent)] transition-colors"
                        onClick={() => {
                          onClose();
                          onShowTask({ kind: "task", id: task.id, title: task.title });
                        }}
                      >
                        {task.title}
                      </button>
                      <div className="space-y-1">
                        {runs.map(({ job, agent, round }) => (
                          <button
                            key={job.spec.id}
                            type="button"
                            className="flex items-center gap-1.5 text-left text-[12px] text-[var(--pd-sage)] hover:underline"
                            onClick={() => {
                              onClose();
                              onShowRun(job.spec.id, task.title);
                            }}
                            title={t("View run details")}
                          >
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--pd-sage)] animate-pulse shrink-0" />
                            <span className="truncate">
                              {[
                                t("Running"),
                                agent,
                                t("Round {0}", round),
                                job.last_seen && t("Last update · {0}", ago(job.last_seen)),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                            <ArrowUpRight size={12} strokeWidth={1.6} className="shrink-0" />
                          </button>
                        ))}
                      </div>
                      <details className="text-[12px] text-[var(--pd-ink-3)]">
                        <summary className="cursor-pointer hover:text-[var(--pd-ink-2)]">{s.reason === "owner" ? t(reasons.owner) : reasons[s.reason]}</summary>
                        <div className="mt-1.5 pl-3 border-l border-[var(--pd-edge-strong)] space-y-1.5">
                          {s.via && (
                            <p className="text-[var(--pd-ink-2)]">
                              {byId.get(s.via)?.title || desk.primaryDocs.find(p => p.id === s.via)?.title || s.via}
                            </p>
                          )}
                          <p>{s.explanation}</p>
                          <div className="flex items-center gap-3 pt-0.5">
                            <button
                              type="button"
                              className="pd-link-btn"
                              disabled={busy}
                              onClick={() =>
                                void runAction(() =>
                                  change({ op: "attention", id: topic.id, task: task.id, mode: s.reason === "watch" ? "auto" : "watch" }),
                                )
                              }
                            >
                              {s.reason === "watch" ? "恢复自动" : "关注"}
                            </button>
                            <button
                              type="button"
                              className="pd-link-btn !text-[var(--pd-ink-3)] hover:!text-[var(--pd-crimson)]"
                              disabled={busy}
                              onClick={() =>
                                void runAction(() =>
                                  change({ op: "attention", id: topic.id, task: task.id, mode: "exclude" }),
                                )
                              }
                            >
                              从本桌排除
                            </button>
                          </div>
                        </div>
                      </details>
                    </article>
                  ))}
                </div>
              )}
              {groups && !runsUnavailable && !runsLoading && ([
                ["queued", "Queued or assigned"], ["needs", "Needs you"], ["review", "Ready for review"],
                ["other", "Other open tasks"], ["history", "Task history"],
              ] as const).map(([key, label]) => groups[key].length > 0 && (
                <details key={key} className="pd-disclosure" open={key !== "history"}>
                  <summary>{t(label)} · {groups[key].length}</summary>
                  <div className="pd-disclosure-body">
                    {groups[key].map(task => (
                      <button key={task.id} type="button" className="pd-sum-item" onClick={() => {
                        onClose();
                        onShowTask({ kind: "task", id: task.id, title: task.title });
                      }}>
                        <span className="truncate">{task.title}</span>
                        <span className="shrink-0 text-[11.5px] text-[var(--pd-ink-3)]">
                          {task.turn.reason === "working" ? t(key === "queued" ? "Queued or assigned" : "Checking…") : turnText(task)}
                        </span>
                      </button>
                    ))}
                  </div>
                </details>
              ))}
              {brief?.partial && <p className="text-[12px] text-[var(--pd-ink-3)]">{t("Only some related tasks were checked.")}</p>}
            </section>
          )}

          {/* Legacy Project Running Jobs & Tasks */}
          {project && (
            <section className="pt-3 border-t border-[var(--pd-edge)] space-y-2.5">
              {legacyRunning.length > 0 && (
                <div className="space-y-1">
                  <div className="pd-section-label">
                    正在运行 <span className="pd-mono text-[var(--pd-sage)] ml-1">{legacyRunning.length}</span>
                  </div>
                  {legacyRunning.map(job => {
                    const taskTitle = job.spec.source?.task ? byId.get(job.spec.source.task)?.title : undefined;
                    const label = taskTitle ?? `${job.spec.run.kind === "agent" ? job.spec.run.engine : "Command"} @ ${job.spec.runtime}`;
                    return (
                      <button
                        key={job.spec.id}
                        type="button"
                        onClick={() => {
                          onClose();
                          onShowRun(job.spec.id, label);
                        }}
                        className="pd-sum-item"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--pd-sage)] animate-pulse shrink-0" />
                          <span className="truncate font-medium">{label}</span>
                        </span>
                        <ArrowUpRight size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-4)]" />
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="pd-section-label">
                本桌待办 <span className="pd-mono text-[var(--pd-ink-4)] ml-1">{legacyTasks.length}</span>
              </div>
              <form onSubmit={e => void createLegacyTask(e)} className="flex items-center gap-1.5">
                <input
                  value={newTaskTitle}
                  onChange={e => setNewTaskTitle(e.target.value)}
                  placeholder="快速添加待办…"
                  disabled={busy}
                  className="pd-input h-8 text-[12.5px]"
                />
                <button
                  type="submit"
                  disabled={busy || !newTaskTitle.trim()}
                  aria-label={t("New task")}
                  className="pd-btn h-8 w-8 !p-0 shrink-0"
                >
                  <Plus size={14} strokeWidth={1.6} />
                </button>
              </form>
              {legacyTasks.length === 0 ? (
                <p className="text-[12.5px] text-[var(--pd-ink-3)]">{t("Your to-do list is clear.")}</p>
              ) : (
                <div className="space-y-0.5">
                  {legacyTasks.slice(0, 8).map(task => {
                    const due = dueLabel(task.due);
                    const needs = turnGroup(task) === "needs";
                    return (
                      <button
                        key={task.id}
                        type="button"
                        onClick={() => {
                          onClose();
                          onShowTask({ kind: "task", id: task.id, title: task.title });
                        }}
                        className="pd-sum-item items-start"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-[var(--pd-ink)]">{task.title}</div>
                          <div className="text-[11.5px] text-[var(--pd-ink-3)]">{turnText(task)}</div>
                        </div>
                        {needs ? (
                          <span className="pd-tag is-crimson shrink-0">待决定</span>
                        ) : due ? (
                          <span className={`shrink-0 text-[11.5px] pd-mono ${due.overdue ? "text-[var(--pd-crimson)] font-medium" : "text-[var(--pd-ink-3)]"}`}>
                            {due.text}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>

        <div className="pd-popover-footer">
          {onOpenHome ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenHome();
              }}
              className="pd-btn pd-btn-sm"
            >
              {topic ? <FileText size={13} strokeWidth={1.6} /> : <Home size={13} strokeWidth={1.6} />}
              <span>{topic ? "打开首页" : "打开项目主页"}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenCmd();
              }}
              className="pd-btn pd-btn-sm"
            >
              <Plus size={13} strokeWidth={1.6} />
              <span>拿资料上桌</span>
            </button>
          )}

          {topic && onOpenTopicManage ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenTopicManage();
              }}
              className="pd-link-btn"
            >
              <SlidersHorizontal size={12.5} strokeWidth={1.6} />
              <span>管理主题…</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenCmd();
              }}
              className="pd-link-btn"
            >
              <span>拿上桌</span>
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}

/**
 * Topic Management Modal — opened from the top-left topic menu or activity popover.
 * Houses home-note management, watched/excluded task associations, export/cleanup,
 * archiving, and closing without occupying a permanent 00 pane on the desk.
 */
export function TopicManageModal({
  open,
  onClose,
  topic,
  conversation,
  papers,
  tasks,
  session,
  change,
  openPaper,
  refresh,
}: {
  open: boolean;
  onClose(): void;
  topic?: DeskTopic;
  conversation?: string;
  papers: PaperRef[];
  tasks: readonly WorkTask[];
  session: Session;
  change: Change;
  openPaper(paper: PaperRef): void;
  refresh(): void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState("");

  useEffect(() => {
    if (open) setError("");
  }, [open, topic?.id]);

  if (!open || !topic) return null;

  const byId = new Map(tasks.map(item => [item.id, item]));
  const home = papers.find(p => p.id === topic.home);
  const otherNotes = papers.filter(p => p.kind === "note" && p.id !== topic.home);

  async function run(write: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await write();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const attention = (task: string, mode: "watch" | "exclude" | "auto") =>
    change({ op: "attention", id: topic.id, task, mode });

  return (
    <div
      className="pd-modal-backdrop absolute inset-0 z-50 flex items-center justify-center"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-label={`管理主题 · ${topic.title}`}
        className="pd-modal-surface w-full max-w-[520px] max-h-[min(100%,680px)]"
      >
        <header className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[var(--pd-edge)] bg-[var(--pd-surface-2)]">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold tracking-[-0.015em] text-[var(--pd-ink)] truncate">
              {topic.title} · 管理
            </h2>
          </div>
          <button type="button" onClick={onClose} aria-label={t("Close")} className="pd-icon-btn">
            <X size={16} strokeWidth={1.6} />
          </button>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5 text-[13px]">
          {error && <p role="alert" className="pd-alert">{error}</p>}

          {/* Home note */}
          <section className="space-y-1.5">
            <div className="pd-section-label">主题首页</div>
            <button
              type="button"
              className="pd-sum-item"
              onClick={() => {
                onClose();
                openPaper(home ?? { kind: "note", id: topic.home });
              }}
            >
              <span className="flex items-center gap-2 min-w-0">
                <FileText size={14} strokeWidth={1.6} className="shrink-0 text-[var(--pd-accent)]" />
                <span className="truncate font-medium">{home?.title || "打开首页笔记"}</span>
              </span>
              <ArrowUpRight size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-4)]" />
            </button>
            {otherNotes.length > 0 && (
              <div className="pt-1 space-y-1">
                {otherNotes.map(p => (
                  <div key={p.id} className="flex items-center justify-between gap-2 py-1 text-[12.5px] text-[var(--pd-ink-3)]">
                    <span className="truncate">{p.title || p.id}</span>
                    <button
                      type="button"
                      className="pd-link-btn shrink-0 !text-[12px]"
                      disabled={busy}
                      onClick={() => void run(() => change({ op: "home", id: topic.id, home: p.id }))}
                    >
                      设为首页
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Manage topic tasks */}
          <section className="pt-4 border-t border-[var(--pd-edge)] space-y-2.5">
            <div className="pd-section-label">{t("Manage topic tasks")}</div>
            {topic.watching.filter(id => byId.has(id)).map(id => (
              <div key={id} className="flex items-center justify-between gap-2 text-[12.5px]">
                <span className="truncate text-[var(--pd-ink)]">{byId.get(id)!.title}</span>
                <button
                  type="button"
                  className="pd-link-btn shrink-0"
                  disabled={busy}
                  onClick={() => void run(() => attention(id, "auto"))}
                >
                  {t("Stop watching {0}", byId.get(id)!.title)}
                </button>
              </div>
            ))}
            <select
              className="pd-select h-8 text-[12.5px]"
              disabled={busy}
              value=""
              onChange={e => {
                const id = e.target.value;
                if (id) void run(() => attention(id, "watch"));
              }}
            >
              <option value="">＋ 关注已有任务</option>
              {tasks
                .filter(item => !topic.watching.includes(item.id))
                .map(item => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
            </select>
            {topic.excluded.map(id => (
              <div key={id} className="flex items-center justify-between gap-2 text-[12px]">
                <span className="truncate text-[var(--pd-ink-3)]">{byId.get(id)?.title || id}</span>
                <button type="button" className="pd-link-btn shrink-0" onClick={() => void run(() => attention(id, "auto"))}>
                  恢复自动
                </button>
              </div>
            ))}
            <form
              className="flex items-center gap-1.5"
              onSubmit={e => {
                e.preventDefault();
                if (!title.trim()) return;
                void run(async () => {
                  const res = await session.client.workCommand(taskCreateCommand({ title: title.trim(), description: "", topic_ids: [topic.id] }));
                  setTitle("");
                  refresh();
                  if (res.kind === "task") await attention(res.task.id, "watch");
                });
              }}
            >
              <input
                className="pd-input h-8 text-[12.5px]"
                placeholder="新建独立任务并关注"
                value={title}
                onChange={e => setTitle(e.target.value)}
              />
              <button type="submit" className="pd-btn pd-btn-sm shrink-0" disabled={busy || !title.trim()}>
                <Plus size={13} strokeWidth={1.6} />
                <span>添加</span>
              </button>
            </form>
          </section>

          {/* Export / Clean up */}
          <TopicFilesPanel
            key={topic.id + "/" + topic.home + "/" + conversation}
            conversation={conversation}
            topic={topic}
            papers={papers}
            tasks={tasks}
            client={session.client}
            refresh={refresh}
          />

          {/* Archive */}
          <details className="pd-disclosure">
            <summary>{t("Archive this topic")}</summary>
            <div className="pd-disclosure-body">
              <p className="text-[12px] text-[var(--pd-ink-3)] leading-relaxed">
                {t("Exclude this discussion from recall and automatic notes. Keep messages, shared notes and running tasks. Restore from the free desk.")}
              </p>
              <div>
                <button
                  type="button"
                  disabled={busy}
                  className="pd-btn pd-btn-sm"
                  onClick={() =>
                    void run(async () => {
                      await change({ op: "archive", id: topic.id, archived: true });
                      onClose();
                    })
                  }
                >
                  {t("Confirm archive")}
                </button>
              </div>
            </div>
          </details>

          {/* Close topic */}
          <details className="pd-disclosure">
            <summary>关闭主题</summary>
            <div className="pd-disclosure-body">
              <p className="text-[12px] text-[var(--pd-ink-3)] leading-relaxed">
                只移除本桌布局与临时关注，任务和笔记都会保留。
              </p>
              <div>
                <button
                  type="button"
                  disabled={busy}
                  className="pd-btn pd-btn-danger pd-btn-sm"
                  onClick={() =>
                    void run(async () => {
                      await change({ op: "close", id: topic.id });
                      onClose();
                    })
                  }
                >
                  确认关闭这张桌
                </button>
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
