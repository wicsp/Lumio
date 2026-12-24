import { TopicFilesPanel } from "./topic-files-panel.tsx";
import { useResource } from "./resources.ts";
import { ReadingShelf } from "./reading-shelf.tsx";
import { useState, useEffect, useRef } from "react";
import { ArrowUpRight, FileText, Plus, RefreshCw, Sparkles, X } from "lucide-react";
import type { DeskTopic, Job, TopicCommand, WorkProject, WorkTask } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { taskCreateCommand } from "../commands.ts";
import { ago } from "../format.ts";
import { runningTopicTasks } from "../execution-groups.ts";
import { t } from "../i18n.ts";
import type { PaperRef } from "./state.ts";

type Change = (action: TopicCommand["action"]) => Promise<void>;

export function ArchivedTopics({ topics, change }: { topics: DeskTopic[]; change: Change }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const archived = topics.filter(topic => topic.archived);
  if (!archived.length) return null;
  return (
    <details className="pd-disclosure mt-6">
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
  discussion: "创建时正在阅读",
  watch: "本桌关注",
  dependency: "依赖",
  material: "桌面资料",
  reference: "共同引用",
  model: "AI 建议",
};

export function TopicCard({
  topic,
  conversation,
  papers,
  tasks,
  session,
  change,
  version,
  open,
  showTask,
  jobs,
  runsUnavailable,
  runsLoading,
  showRun,
  refresh,
}: {
  topic: DeskTopic;
  conversation?: string;
  papers: PaperRef[];
  tasks: readonly WorkTask[];
  session: Session;
  change: Change;
  version: string;
  open(p: PaperRef): void;
  showTask(p: PaperRef): void;
  jobs: readonly Job[];
  runsUnavailable: boolean;
  runsLoading: boolean;
  showRun(job: string, title: string): void;
  refresh(): void;
}) {
  const [scope, setScope] = useState(topic.scope);
  const [reload, setReload] = useState(0);
  const facts = useResource(version, reload, () => session.client.deskBrief(topic.id));
  const latest = useRef(version);
  latest.current = version;
  const brief = facts.data;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [title, setTitle] = useState("");

  useEffect(() => setScope(topic.scope), [topic.scope, topic.id]);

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
  const home = papers.find(p => p.id === topic.home);
  const otherNotes = papers.filter(p => p.kind === "note" && p.id !== topic.home);
  const byId = new Map(tasks.map(t => [t.id, t]));
  const running = runningTopicTasks(brief?.signals ?? [], byId, jobs);

  return (
    <div className="pd-front space-y-5 text-[13px] leading-relaxed">
      {/* Header & Utility Actions */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 text-[11.5px] text-[var(--pd-ink-3)]">
          <span className="pd-mono font-medium whitespace-nowrap shrink-0">00 · 状态卡</span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 shrink-0">
            <button
              type="button"
              className="pd-link-btn !text-[var(--pd-ink-3)] hover:!text-[var(--pd-ink)]"
              disabled={busy || facts.loading}
              onClick={() => {
                setError("");
                setReload(v => v + 1);
                refresh();
              }}
            >
              <RefreshCw size={11.5} strokeWidth={1.6} className={facts.loading ? "animate-spin" : ""} />
              <span>{t("Refresh")}</span>
            </button>
            <button
              type="button"
              className="pd-link-btn"
              disabled={busy || !running.length || runsUnavailable || runsLoading}
              onClick={() =>
                void run(async () => {
                  setAnalyzing(true);
                  try {
                    const result = await session.client.refreshDeskBrief(topic.id);
                    if (latest.current === version) facts.replace(result);
                  } finally {
                    setAnalyzing(false);
                  }
                })
              }
            >
              <Sparkles size={11.5} strokeWidth={1.6} />
              <span>{analyzing ? t("Checking…") : t("Analyze running tasks")}</span>
            </button>
          </div>
        </div>

        <h1 className="pd-sheet-title">{topic.title}</h1>

        <textarea
          className="pd-goal-input !mb-0"
          rows={2}
          value={scope}
          maxLength={1200}
          onChange={e => setScope(e.target.value)}
          placeholder="写下本次关注的重点或范围…"
        />
        {scope !== topic.scope && (
          <div className="pt-1">
            <button
              type="button"
              className="pd-btn pd-btn-primary pd-btn-sm"
              disabled={busy}
              onClick={() => void run(() => change({ op: "scope", id: topic.id, scope }))}
            >
              更新关注范围
            </button>
          </div>
        )}
      </div>

      <ReadingShelf session={session} desk={topic.id} sources={papers.map(p => p.id)} open={id => open({ kind: "note", id })} />

      {/* Home Note & Other Desk Notes */}
      <section className="pt-4 border-t border-[var(--pd-edge)] space-y-1">
        <div className="pd-section-head">
          <span className="pd-section-label">主题首页</span>
        </div>
        <button
          type="button"
          className="pd-sum-item"
          onClick={() => open(home ?? { kind: "note", id: topic.home })}
        >
          <span className="flex items-center gap-2 min-w-0">
            <FileText size={14} strokeWidth={1.6} className="shrink-0 text-[var(--pd-accent)]" />
            <span className="truncate font-medium">{home?.title || "打开首页笔记"}</span>
          </span>
          <ArrowUpRight size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-4)]" />
        </button>
        {otherNotes.length > 0 && (
          <div className="pt-1 space-y-0.5">
            {otherNotes.map(p => (
              <div key={p.id} className="flex items-center justify-between gap-2 py-1 text-[12px] text-[var(--pd-ink-3)]">
                <span className="truncate">{p.title || p.id}</span>
                <button
                  type="button"
                  className="pd-link-btn shrink-0 !text-[11.5px]"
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

      {error && (
        <p role="alert" className="pd-alert">
          {error}
        </p>
      )}

      {/* AI Analysis Callout */}
      {!runsUnavailable && !runsLoading && running.length > 0 && brief?.evaluator === "model" && (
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

      {/* Running Tasks */}
      <section className="pt-4 border-t border-[var(--pd-edge)] space-y-2.5">
        <div className="pd-section-head !mb-0">
          <h2 className="pd-section-label">
            {t("Running tasks")}
            {!runsUnavailable && !runsLoading && running.length > 0 && (
              <span className="pd-mono font-normal text-[var(--pd-sage)] ml-1.5">{running.length}</span>
            )}
          </h2>
        </div>

        {runsUnavailable || facts.error !== undefined ? (
          <p role="alert" className="pd-alert">{t("Could not refresh task status.")}</p>
        ) : runsLoading || !brief ? (
          !error && <p className="text-[12.5px] text-[var(--pd-ink-3)]">{t("Checking…")}</p>
        ) : !running.length ? (
          <p className="text-[12.5px] text-[var(--pd-ink-3)]">{t("No tasks are running for this topic.")}</p>
        ) : (
          <div className="divide-y divide-[var(--pd-edge)]">
            {running.map(({ task, signal: s, runs }) => (
              <article key={s.task} className="py-3 first:pt-1 space-y-1.5">
                <button
                  type="button"
                  className="text-left text-[13.5px] font-medium text-[var(--pd-ink)] hover:text-[var(--pd-accent)] transition-colors"
                  onClick={() => showTask({ kind: "task", id: task.id, title: task.title })}
                >
                  {task.title}
                </button>
                <div className="space-y-1">
                  {runs.map(({ job, agent, round }) => (
                    <button
                      key={job.spec.id}
                      type="button"
                      className="flex items-center gap-1.5 text-left text-[12px] text-[var(--pd-sage)] hover:underline"
                      onClick={() => showRun(job.spec.id, task.title)}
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
                  <summary className="cursor-pointer hover:text-[var(--pd-ink-2)]">{reasons[s.reason]}</summary>
                  <div className="mt-1.5 pl-3 border-l border-[var(--pd-edge-strong)] space-y-1.5">
                    {s.via && (
                      <p className="text-[var(--pd-ink-2)]">
                        {byId.get(s.via)?.title || papers.find(p => p.id === s.via)?.title || s.via}
                      </p>
                    )}
                    <p>{s.explanation}</p>
                    <div className="flex items-center gap-3 pt-0.5">
                      <button
                        type="button"
                        className="pd-link-btn"
                        disabled={busy}
                        onClick={() => void run(() => attention(task.id, s.reason === "watch" ? "auto" : "watch"))}
                      >
                        {s.reason === "watch" ? "恢复自动" : "关注"}
                      </button>
                      <button
                        type="button"
                        className="pd-link-btn !text-[var(--pd-ink-3)] hover:!text-[var(--pd-crimson)]"
                        disabled={busy}
                        onClick={() => void run(() => attention(task.id, "exclude"))}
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
        {brief?.partial && <p className="text-[12px] text-[var(--pd-ink-3)]">{t("Only some related tasks were checked.")}</p>}
      </section>

      {/* Topic Management Disclosures */}
      <div className="space-y-3 pt-2">
        <details className="pd-disclosure">
          <summary>{t("Manage topic tasks")}</summary>
          <div className="pd-disclosure-body">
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
                  const res = await session.client.workCommand(taskCreateCommand({ title: title.trim(), description: "" }));
                  setTitle("");
                  refresh();
                  if (res.kind === "task") await attention(res.task.id, "watch");
                });
              }}
            >
              <input
                className="pd-input h-8 text-[12.5px]"
                placeholder="新建独立任务"
                value={title}
                onChange={e => setTitle(e.target.value)}
              />
              <button type="submit" className="pd-btn pd-btn-sm shrink-0" disabled={busy || !title.trim()}>
                <Plus size={13} strokeWidth={1.6} />
                <span>添加</span>
              </button>
            </form>
          </div>
        </details>

        <TopicFilesPanel
          key={topic.id + "/" + topic.home + "/" + conversation}
          conversation={conversation}
          topic={topic}
          papers={papers}
          tasks={tasks}
          client={session.client}
          refresh={refresh}
        />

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
                onClick={() => void run(() => change({ op: "archive", id: topic.id, archived: true }))}
              >
                {t("Confirm archive")}
              </button>
            </div>
          </div>
        </details>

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
                onClick={() => void run(() => change({ op: "close", id: topic.id }))}
              >
                确认关闭这张桌
              </button>
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}
