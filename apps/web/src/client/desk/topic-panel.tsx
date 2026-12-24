import { TopicFilesPanel } from "./topic-files-panel.tsx";
import { useResource } from "./resources.ts";
import { ReadingShelf } from "./reading-shelf.tsx";
import { useState, useEffect, useRef } from "react";
import { X } from "lucide-react";
import type { DeskTopic, Job, TopicCommand, WorkProject, WorkTask } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { taskCreateCommand } from "../commands.ts";
import { ago } from "../format.ts";
import { runningTopicTasks } from "../execution-groups.ts";
import { t } from "../i18n.ts";
import type { PaperRef } from "./state.ts";

type Change = (action: TopicCommand["action"]) => Promise<void>;
const link = "text-[12px] text-[var(--pd-accent)] hover:underline disabled:opacity-50";
const field = "w-full rounded-lg bg-transparent border border-[var(--pd-edge-strong)] px-3 py-2 text-[13px]";

export function ArchivedTopics({ topics, change }: { topics: DeskTopic[]; change: Change }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const archived = topics.filter(topic => topic.archived);
  if (!archived.length) return null;
  return (
    <details className="mt-6">
      <summary className="cursor-pointer">{t("Archived topics")} · {archived.length}</summary>
      {archived.map(topic => (
        <button key={topic.id} className="pd-sum-item" disabled={busy} onClick={() => {
          setBusy(true);
          setError("");
          void change({ op: "archive", id: topic.id, archived: false })
            .catch(err => setError(errorText(err))).finally(() => setBusy(false));
        }}>
          {t("Restore topic")} · {topic.title}
        </button>
      ))}
      {error && <p role="alert">{error}</p>}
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
          .then((result) => {
            if (live)
              setOptions(
                result.hits.flatMap((h) =>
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
    ...new Map([...(current?.kind === "note" ? [current] : []), ...options].map((o) => [o.id, o])).values(),
  ].filter((p) => /^(idea|src|pap|exp|post)_/.test(p.id));
  return (
    <dialog
      ref={dialog}
      onClose={dismiss}
      onClick={(e) => { if (e.target === e.currentTarget) dismiss(); }}
      aria-label="新建主题"
      className="pd-topic-dialog m-auto w-[min(440px,calc(100vw-24px-env(safe-area-inset-left)-env(safe-area-inset-right)))] max-h-[calc(var(--viewport-height,100dvh)-24px)] overflow-y-auto rounded-2xl bg-[var(--pd-paper)] p-5 sm:p-6 text-[var(--pd-ink)] shadow-xl backdrop:bg-black/25"
    >
      <form
        className="space-y-4 text-[13px]"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || !title.trim()) return;
          setBusy(true);
          void change({ op: "open", title: title.trim(), scope: scope.trim(), home: home || undefined }).catch(
            (err) => {
              setError(errorText(err));
              setBusy(false);
            },
          );
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="pd-serif text-xl font-semibold">新建主题</h2>
          <button
            type="button"
            onClick={dismiss}
            aria-label={t("Close")}
            className="pd-touch-icon rounded-lg p-1 text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <label className="block">
          主题名称
          <input
            className={field}
            maxLength={180}
            required
            autoFocus
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
            }}
            placeholder="例如，博士研究进展"
          />
        </label>
        <label className="block">
          首页
          <input
            className={field}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHome("");
            }}
            placeholder="查找已有笔记，也可留空"
          />
          <select aria-label="选择首页" className={field} value={home} onChange={(e) => setHome(e.target.value)}>
            <option value="">新建空白笔记</option>
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title || p.id}
                {current?.id === p.id ? " · 当前笔记" : ""}
              </option>
            ))}
          </select>
        </label>
        <textarea
          className={field}
          maxLength={1200}
          rows={3}
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          placeholder="这次想关注什么？例如，只看各阶段的成果和风险。可留空。"
        />
        <p className="text-xs text-[var(--pd-ink-3)]">关闭主题会收起这张桌。笔记、任务和运行记录都会保留。</p>
        {error && <p role="alert">{error}</p>}
        <div className="flex justify-end gap-4">
          <button type="button" onClick={dismiss}>
            取消
          </button>
          <button
            disabled={busy || !title.trim()}
            className="rounded-lg bg-[var(--pd-accent)] text-white px-4 py-2 disabled:opacity-50"
          >
            打开主题
          </button>
        </div>
        <details
          className="border-t border-[var(--pd-edge-strong)] pt-3"
          onToggle={(e) => {
            if (e.currentTarget.open && !cost)
              void session.client
                .retentionInventory()
                .then(setCost)
                .catch(() => setError("暂时无法读取存储清单"));
          }}
        >
          <summary className="cursor-pointer">旧项目与保留情况 · {projects.length}</summary>
          {cost && (
            <section className="my-3 text-xs leading-relaxed">
              <p>
                本人版本 {cost.versions} 条 · {cost.bytes.toLocaleString()} 字节。其中手写 {cost.human} 条，原件{" "}
                {cost.originals} 条，来源关联 {cost.links} 处。
              </p>
              <p>
                请求快照 {cost.requests} 条 · {cost.request_bytes.toLocaleString()} 字节。
              </p>
              <p>
                相邻镜像重复上限 {cost.duplicate_bytes.toLocaleString()} 字节。撤销和来源恢复仍依赖它们。个人编辑、Git
                和备份未计入，未清理任何记录。
              </p>
            </section>
          )}
          {projects.map((p) => {
            const count = tasks.filter((t) => t.project === p.id).length;
            const engineering =
              p.repo || p.workdir || p.helpers || p.auto_worktree || p.default_target || p.default_plan;
            return (
              <div key={p.id} className="my-3">
                <button type="button" className={link} onClick={() => legacy(p.id)}>
                  {p.title} ↗
                </button>
                <p>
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
                  <details>
                    <summary>笔记预览</summary>
                    <pre className="whitespace-pre-wrap">{p.description}</pre>
                  </details>
                )}
              </div>
            );
          })}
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
  topic, conversation,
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
  topic: DeskTopic; conversation?:string;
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
  const home = papers.find((p) => p.id === topic.home);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const running = runningTopicTasks(brief?.signals ?? [], byId, jobs);
  return (
    <div className="pd-front text-[13px] leading-relaxed">
      <div className="flex justify-between text-xs text-[var(--pd-ink-3)]">
        <span>00 · 状态卡</span>
        <button className={link} disabled={busy || facts.loading} onClick={() => {
          setError("");
          setReload(v => v + 1);
          refresh();
        }}>{t("Refresh")}</button>
        <button
          className={link}
          disabled={busy || !running.length || runsUnavailable || runsLoading}
          onClick={() => void run(async () => {
            setAnalyzing(true);
            try {
              const result = await session.client.refreshDeskBrief(topic.id);
              if (latest.current === version) facts.replace(result);
            } finally {
              setAnalyzing(false);
            }
          })}
        >
          {analyzing ? t("Checking…") : t("Analyze running tasks")}
        </button>
      </div>
      <h1 className="pd-serif text-[21px] font-bold mt-2">{topic.title}</h1>
      <ReadingShelf session={session} desk={topic.id} sources={papers.map(p=>p.id)} open={id => open({kind:"note",id})} />
      <textarea
        className="pd-goal-input"
        rows={2}
        value={scope}
        maxLength={1200}
        onChange={(e) => setScope(e.target.value)}
        placeholder="这次关注什么？可随时调整范围。"
      />
      {scope !== topic.scope && (
        <button
          className={link}
          disabled={busy}
          onClick={() => void run(() => change({ op: "scope", id: topic.id, scope }))}
        >
          更新关注范围
        </button>
      )}
      <div>
        <button className={link} onClick={() => open(home ?? { kind: "note", id: topic.home })}>
          首页 · {home?.title || "打开笔记"} ↗
        </button>
      </div>
      {papers
        .filter((p) => p.kind === "note" && p.id !== topic.home)
        .map((p) => (
          <div key={p.id}>
            <button
              className={link}
              disabled={busy}
              onClick={() => void run(() => change({ op: "home", id: topic.id, home: p.id }))}
            >
              将《{p.title || p.id}》设为首页
            </button>
          </div>
        ))}
      {error && (
        <p role="alert" className="text-[var(--pd-crimson)]">
          {error}
        </p>
      )}
      {!runsUnavailable && !runsLoading && running.length > 0 && brief?.evaluator === "model" && (
        <section className="my-4 space-y-2 p-3 rounded-lg bg-[var(--pd-sage-soft)]">
          <h3 className="text-xs text-[var(--pd-sage)]">AI 研判</h3>
          <p>{brief.summary}</p>
          <p>{brief.recent_changes}</p>
          {brief.suggested_next && <p>建议 · {brief.suggested_next}</p>}
        </section>
      )}
      <h2 className="mt-5 font-medium">{t("Running tasks")}{!runsUnavailable && !runsLoading && running.length > 0 && " · " + running.length}</h2>
      {runsUnavailable || facts.error !== undefined ? (
        <p role="alert">{t("Could not refresh task status.")}</p>
      ) : runsLoading || !brief ? (
        !error && <p className="text-[var(--pd-ink-3)]">{t("Checking…")}</p>
      ) : !running.length ? (
        <p className="text-[var(--pd-ink-3)]">{t("No tasks are running for this topic.")}</p>
      ) : running.map(({ task, signal: s, runs }) => (
        <section key={s.task} className="py-2 border-b border-[var(--pd-edge-strong)]">
          <button
            className="text-left font-medium hover:underline"
            onClick={() => showTask({ kind: "task", id: task.id, title: task.title })}
          >
            {task.title}
          </button>
          {runs.map(({ job, agent, round }) => (
            <button
              key={job.spec.id}
              className="mt-1 block text-left text-xs text-[var(--pd-sage)] hover:underline"
              onClick={() => showRun(job.spec.id, task.title)}
              title={t("View run details")}
            >
              {[t("Running"), agent, t("Round {0}", round),
                job.last_seen && t("Last update · {0}", ago(job.last_seen))].filter(Boolean).join(" · ")} ↗
            </button>
          ))}
          <details className="mt-1 text-xs">
            <summary className="cursor-pointer">{reasons[s.reason]}</summary>
            {s.via && <p>{byId.get(s.via)?.title || papers.find((p) => p.id === s.via)?.title || s.via}</p>}
            <p>{s.explanation}</p>
            <div className="flex gap-3">
              <button
                className={link}
                disabled={busy}
                onClick={() => void run(() => attention(task.id, s.reason === "watch" ? "auto" : "watch"))}
              >
                {s.reason === "watch" ? "恢复自动" : "关注"}
              </button>
              <button className={link} disabled={busy} onClick={() => void run(() => attention(task.id, "exclude"))}>
                从本桌排除
              </button>
            </div>
          </details>
        </section>
      ))}
      {brief?.partial && <p className="text-xs text-[var(--pd-ink-3)]">{t("Only some related tasks were checked.")}</p>}
      <details className="mt-3">
        <summary className={link}>{t("Manage topic tasks")}</summary>
        {topic.watching.filter(id => byId.has(id)).map(id => (
          <div key={id}>
            <button className={link} disabled={busy} onClick={() => void run(() => attention(id, "auto"))}>
              {t("Stop watching {0}", byId.get(id)!.title)}
            </button>
          </div>
        ))}
        <select
          className={field + " mt-3"}
          disabled={busy}
          value=""
          onChange={(e) => {
            const id = e.target.value;
            if (id) void run(() => attention(id, "watch"));
          }}
        >
          <option value="">＋ 关注已有任务</option>
          {tasks
            .filter((t) => !topic.watching.includes(t.id))
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
        </select>
        {topic.excluded.map((id) => (
          <div key={id}>
            <button className={link} onClick={() => void run(() => attention(id, "auto"))}>
              恢复自动 · {byId.get(id)?.title || id}
            </button>
          </div>
        ))}
        <form
          className="mt-2 flex gap-1"
          onSubmit={(e) => {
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
          <input className={field} placeholder="新建独立任务" value={title} onChange={(e) => setTitle(e.target.value)} />
          <button className={link + " shrink-0"} disabled={busy || !title.trim()}>
            添加
          </button>
        </form>
      </details>
      <TopicFilesPanel key={topic.id + "/" + topic.home + "/" + conversation} conversation={conversation} topic={topic} papers={papers} tasks={tasks} client={session.client} refresh={refresh} />
      <details className="mt-6 text-[var(--pd-ink-3)]">
        <summary className="cursor-pointer">{t("Archive this topic")}</summary>
        <p>{t("Exclude this discussion from recall and automatic notes. Keep messages, shared notes and running tasks. Restore from the free desk.")}</p>
        <button disabled={busy} className={link} onClick={() => void run(() => change({ op: "archive", id: topic.id, archived: true }))}>
          {t("Confirm archive")}
        </button>
      </details>
      <details className="mt-6 text-[var(--pd-ink-3)]">
        <summary className="cursor-pointer">关闭主题</summary>
        <p>只移除本桌布局与临时关注。任务会继续运行。</p>
        <button disabled={busy} className={link} onClick={() => void run(() => change({ op: "close", id: topic.id }))}>
          确认关闭这张桌
        </button>
      </details>
    </div>
  );
}
