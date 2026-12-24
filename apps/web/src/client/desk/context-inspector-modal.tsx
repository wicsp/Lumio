import { VersionPanel } from "./version-panel.tsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ContextBlockSource,
  ContextCacheZone,
  ContextInspectorEntry,
  ContextTimeline,
  ContextInspectorBlock,
} from "@lumio/schema";
import { ChevronDown, ChevronRight, Download, Layers, RefreshCw, X } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { ago } from "../format.ts";

const SOURCE_LABELS: Record<ContextBlockSource, string> = {
  tools: "Tool Schema",
  system: "System 静态指令",
  memory: "用户显式记忆",
  l0_desk: "L0 桌面索引",
  l2_brief: "L2 工作记忆",
  focus: "焦点 / 划线 / 视口",
  history: "历史对话",
  tool_result: "L1 工具返回",
  user: "本轮提问",
};

const ZONE_META: Record<ContextCacheZone, { label: string; color: string; bg: string }> = {
  stable_prefix: { label: "稳定前缀", color: "var(--pd-sage)", bg: "var(--pd-sage-soft)" },
  append_history: { label: "追加历史", color: "var(--pd-accent)", bg: "var(--pd-accent-soft)" },
  dynamic_tail: { label: "本轮动态", color: "var(--pd-ochre)", bg: "var(--pd-ochre-soft)" },
};

const blockLabels: Record<string, string> = {
  "tail:focus": "页面现场与选区",
  "tail:turn": "本轮元数据",
  "tail:topic_candidates": "历史话题",
  "tail:notices": "相关通知",
  "tail:summaries": "历史摘要",
  "tail:compact_turns": "压缩轮次",
  "tail:anchors": "本轮关联内容",
  "tail:related": "相关资料",
  "tail:skill_plan": "Skill 选择与延后加载",
  "tail:working_notes": "按规则加载的工作记忆",
  "tail:context_plan": "上下文预算与取舍",
  "tail:recall": "只读回忆与原话",
  "tail:observed_revisions": "发言时与当前版本",
  "tail:displayed_suggestions": "已展示的建议",
};

const selectionLabels: Record<string, string> = {
  date: "日期",
  topic: "同一资料",
  keywords: "关键词",
  ordered_options: "有序选项",
  message: "指定原话",
  recent: "最近讨论",
  topic_candidates: "旧话题候选",
  notices: "提醒",
  related: "相关资料",
  summaries: "摘要",
  desk_brief: "简报",
  display_requests: "展示请求",
  anchor_bodies: "长文正文",
  older_turns: "较早对话",
  compact_turns: "历史摘要",
  recall: "回忆片段",
  desk_index: "桌面目录",
  focus_observation: "上一轮焦点",
  displayed_suggestions: "页边提示",
  anchors: "话题对象",
};

function requestDetails(entry: ContextInspectorEntry) {
  const read = (id: string) => {
    const text = entry.blocks.find(block => block.id === id)?.content;
    return text ? JSON.parse(text) : undefined;
  };
  try {
    const plan = read("tail:context_plan");
    if (!plan?.limit || !Array.isArray(plan.removed)) return;
    const recall = read("tail:recall");
    const labels = (list: string[]) => list.map(key => selectionLabels[key] ?? key).join("、");
    const changed = read("tail:observed_revisions")?.some((item: { changed?: boolean }) => item.changed);
    return (
      <div className="pd-callout space-y-1 text-[12px] leading-5 break-words">
        <div className="font-semibold text-[var(--pd-ink)]">
          本步取舍 · 输入上限 {plan.limit.toLocaleString()} tokens（估算）
        </div>
        <p>
          预留输出与余量 {plan.reserve.toLocaleString()} · 工具 {plan.tools.toLocaleString()} · {plan.topic} 个话题对象
          {changed ? " · 文档版本已变化" : ""}
        </p>
        {plan.removed.length > 0 && <p>为控制预算已缩减 {labels(plan.removed)}</p>}
        {recall && (
          <p>
            {recall.day ? recall.day + " · " : ""}
            {recall.timezone} ·
            {recall.entries.length
              ? " 找到 " +
                recall.entries.length +
                " 段原话，依据为 " +
                labels(Array.from(new Set<string>(recall.entries.flatMap((item: { reasons: string[] }) => item.reasons))))
              : " 暂无匹配的可见原话"}
          </p>
        )}
      </div>
    );
  } catch {
    return undefined;
  }
}

export function ContextInspectorModal({
  open,
  onClose,
  session,
  conversationId,
  openNote,
}: {
  openNote?(id: string, title: string): void;
  open: boolean;
  onClose(): void;
  session: Session;
  conversationId?: string;
}) {
  const [turns, setTurns] = useState<ContextTimeline["turns"]>([]);
  const [exporting, setExporting] = useState(false);
  const [withText, setWithText] = useState(false);
  const [count, setCount] = useState(7);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await session.client.deskContextTimeline(7);
      setTurns(res.turns.slice().reverse());
      setSelectedIdx(0);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, [session, conversationId]);

  useEffect(() => {
    if (open) void load();
    else setWithText(false);
  }, [open, load]);

  const selectedTurn = turns[selectedIdx];

  async function download() {
    setExporting(true);
    setError("");
    try {
      const report = await session.client.deskTurnDiagnostics(count, withText);
      const url = URL.createObjectURL(new Blob([JSON.stringify(report)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "lumio-turns-" + Date.now() + ".json";
      try {
        link.click();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setExporting(false);
    }
  }

  if (!open) return null;

  return (
    <div
      className="pd-modal-backdrop absolute inset-0 z-50 flex items-center justify-center"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-label="AI 上下文与前缀缓存透视"
        className="pd-modal-surface w-full max-w-[1040px] h-[min(100%,760px)]"
      >
        {/* Header */}
        <header className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[var(--pd-edge)] bg-[var(--pd-surface-2)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <Layers size={16} strokeWidth={1.6} className="text-[var(--pd-accent)] shrink-0" />
            <h2 className="text-[16px] font-semibold tracking-[-0.015em] text-[var(--pd-ink)] truncate">
              AI 上下文透视
            </h2>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {openNote && <VersionPanel session={session} openNote={openNote} />}
            <button
              type="button"
              disabled={loading}
              onClick={() => void load()}
              className="pd-btn pd-btn-sm"
            >
              <RefreshCw size={13} strokeWidth={1.6} className={loading ? "animate-spin" : ""} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="pd-icon-btn"
            >
              <X size={16} strokeWidth={1.6} />
            </button>
          </div>
        </header>

        {/* Diagnostics Export Strip */}
        <div className="flex flex-wrap items-center justify-end gap-3 px-5 py-2 text-[12px] text-[var(--pd-ink-3)] border-b border-[var(--pd-edge)]">
          <span className="mr-auto">主对话诊断 · 跳过私人调用所在轮次的正文</span>
          <select
            aria-label="导出轮数"
            className="pd-select !w-auto !h-7 text-[12px]"
            value={count}
            onChange={e => setCount(Number(e.target.value))}
          >
            {[1, 3, 7, 10, 20].map(n => (
              <option key={n} value={n}>
                最近 {n} 轮
              </option>
            ))}
          </select>
          <label className="inline-flex items-center gap-1.5 cursor-pointer text-[var(--pd-ink-2)]">
            <input type="checkbox" className="pd-checkbox" checked={withText} onChange={e => setWithText(e.target.checked)} />
            <span>附问答正文</span>
          </label>
          <button type="button" disabled={exporting} onClick={() => void download()} className="pd-btn pd-btn-sm !h-7">
            <Download size={12} strokeWidth={1.6} />
            <span>{exporting ? "导出中…" : "导出 JSON"}</span>
          </button>
        </div>

        {error && <p role="alert" className="pd-alert mx-5 mt-3">{error}</p>}

        {loading && turns.length === 0 ? (
          <div className="flex-1 flex items-center justify-center text-[13.5px] text-[var(--pd-ink-3)]">
            正在读取最近轮次的上下文快照…
          </div>
        ) : turns.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 p-8 text-center">
            <p className="text-[14px] font-semibold text-[var(--pd-ink)]">还没有可透视的对话轮次</p>
            <p className="text-[12.5px] text-[var(--pd-ink-3)] max-w-[400px]">
              在底部输入框发出一句话后，这里会展示每一步的上下文来源、Token 估算与前缀匹配比例。
            </p>
          </div>
        ) : (
          <div className="flex-1 min-h-0 grid grid-cols-1 grid-rows-[minmax(80px,28%)_1fr] md:grid-rows-1 md:grid-cols-[232px_1fr]">
            {/* Left Turn List */}
            <aside className="border-b md:border-b-0 md:border-r border-[var(--pd-edge)] bg-[var(--pd-surface-2)] overflow-y-auto p-2.5 space-y-1">
              <div className="px-2.5 py-1 text-[11px] font-semibold text-[var(--pd-ink-3)]">
                最近发言 <span className="pd-mono font-normal text-[var(--pd-ink-4)] ml-1">{turns.length}</span>
              </div>
              {turns.map((turn, idx) => (
                <button
                  type="button"
                  key={turn.turn}
                  onClick={() => setSelectedIdx(idx)}
                  aria-pressed={idx === selectedIdx}
                  className={`w-full text-left rounded-[10px] border px-3 py-2 space-y-1 transition-colors ${
                    idx === selectedIdx
                      ? "border-[var(--pd-accent-line)] bg-[var(--pd-paper)] shadow-[var(--pd-shadow-subtle)]"
                      : "border-transparent hover:bg-[var(--pd-hover)]"
                  }`}
                >
                  <div className="line-clamp-2 break-words text-[12.5px] font-medium text-[var(--pd-ink)]">
                    {turnTitle(turn)}
                  </div>
                  <div className="pd-mono text-[11px] text-[var(--pd-ink-4)]">
                    {ago(turn.created)} · {turn.snapshots} 请求 · {turn.calls.length} 调用
                  </div>
                </button>
              ))}
            </aside>
            {selectedTurn && <TurnOverview key={selectedTurn.turn} turn={selectedTurn} />}
          </div>
        )}
      </div>
    </div>
  );
}

const skillNames: Record<string, string> = { desk: "书桌", read: "阅读", write: "写作", recall: "回忆" };
const reasons: Record<string, string> = { message: "本轮发言", focus: "当前焦点", writing: "写作工具已开放" };
const states = { prepared: "待执行", running: "执行中", succeeded: "已执行", failed: "失败", unknown: "结果待核实" };
const problems = { unknown: "多余字段", missing: "缺少字段", type: "类型不符", constraint: "不符合约束" };
const display = { presented: "已展示", deferred: "暂缓展示", stale: "展示已失效" };

export function TurnActivity({ current, entries }: { current: ContextInspectorEntry; entries: ContextInspectorEntry[] }) {
  const turn = entries.filter(entry => entry.turn === current.turn);
  const calls = turn.find(entry => entry.activity)?.activity;
  const previous = turn.find(entry => entry.step === current.step - 1);
  const delta = previous && current.total_tokens - previous.total_tokens;
  const raw = current.blocks.find(block => block.id === "tail:skill_plan")?.content;
  let selection = "";
  let reading = false;
  try {
    if (raw) {
      const plan = JSON.parse(raw);
      reading = plan.selected.some((item: { skill: string }) => item.skill === "read");
      const selected = plan.selected
        .map(({ skill, reason }: { skill: string; reason: string }) => skillNames[skill] + "（" + reasons[reason] + "）")
        .join("、");
      const skipped = plan.available.filter(
        (key: string) => !plan.selected.some((item: { skill: string }) => item.skill === key),
      );
      selection =
        (selected || "未命中预选方法") +
        (skipped.length ? " · 按需查阅 " + skipped.map((key: string) => skillNames[key]).join("、") : "") +
        " · " +
        (plan.small_window ? "小窗口，" : "") +
        plan.deferred +
        " 个工具按需加载";
    }
  } catch { /* Older snapshots have no selection metadata. */ }
  if (!selection && !calls?.length) return null;
  return (
    <section className="space-y-1.5 pt-2 text-[12px] leading-5 break-words text-[var(--pd-ink-2)]">
      {selection && <p>本步 Skill · {selection}</p>}
      {delta !== undefined && (
        <p className="pd-mono">
          较上步输入 {delta > 0 ? "+" : ""}
          {delta.toLocaleString()} tokens（估算）
        </p>
      )}
      {(reading || calls?.some(call => call.evidence)) && (
        <p className="text-[var(--pd-ink-3)]">
          本轮资料依据 · 没有对应回执的论文按推荐候选处理。检索不代表已获取原文，已送读仅表示完成答复的模型收到原文。
        </p>
      )}
      {!!calls?.length && (
        <details open={reading || calls.some(call => call.status === "failed" || call.status === "unknown")}>
          <summary className="cursor-pointer font-medium text-[var(--pd-ink)]">
            本轮实际调用 · {calls.length} 次（含最后一次请求后的结果）
          </summary>
          <ol className="list-decimal pl-5 mt-1.5 space-y-1">
            {calls.map((call, i) => (
              <li key={i}>
                <span className="pd-mono">{call.name === "private" ? "私人操作" : call.name}</span>
                {call.fields.length > 0 && " (" + call.fields.join(", ") + ")"} · {states[call.status]}
                {call.validation && (
                  <>
                    {" · "}
                    {problems[call.validation.kind]} {call.validation.path} ·{" "}
                    {["", "可按提示纠正", "已给出完整定义", "已停止重试"][call.validation.attempt]}
                  </>
                )}
                {call.evidence &&
                  " · " + ({ searched: "已实际检索", retrieved: "已获取原文", read: "原文已送读" })[call.evidence]}
                {call.source_id && " · " + call.source_id}
                {call.presentations?.map(state => " · " + display[state])}
                {(call.name.startsWith("ui__") || call.name === "work__project__create") &&
                  call.status === "succeeded" &&
                  !call.presentations?.length &&
                  " · 未确认展示"}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

type TimelineTurn = ContextTimeline["turns"][number];
type Step = TimelineTurn["steps"][number];
const turnTitle = (turn: TimelineTurn) => turn.question || turn.steps[0]?.user_preview || "未记录发言正文";
const signed = (n: number) => (n > 0 ? "+" : "") + n.toLocaleString();
const blockTitle = (block: ContextInspectorBlock) => blockLabels[block.id] ?? block.label;

export function restoreSteps(turn: TimelineTurn) {
  let blocks: ContextInspectorBlock[] = [];
  return turn.steps.map(step => {
    blocks = step.comparison.change === "append" ? [...blocks, ...step.blocks] : step.blocks;
    return { ...step, blocks };
  });
}

function differences(step: Step, previous: Step) {
  if (step.comparison.change === "settings") return ["模型或推理设置"];
  const changed = new Set<string>();
  const before = new Map(previous.blocks.map(b => [b.id, b]));
  for (const block of step.blocks) {
    const old = before.get(block.id);
    if (old && old.content !== block.content) changed.add(blockTitle(block));
    else if (!old && !block.id.startsWith("msg:")) changed.add("新增 " + blockTitle(block));
    before.delete(block.id);
  }
  for (const block of before.values()) changed.add("移除 " + blockTitle(block));
  return changed.size ? [...changed] : ["消息顺序或续接信息"];
}

export function TurnOverview({ turn }: { turn: TimelineTurn }) {
  const steps = useMemo(() => restoreSteps(turn), [turn]);
  const [expanded, setExpanded] = useState<number>();
  const first = steps[0],
    last = steps.at(-1);
  const incomplete = turn.snapshots !== steps.length || steps.some((s, i) => s.step !== i);
  const calls = turn.calls;
  const unmatched = calls.filter(c => !steps.some(s => s.step === c.first_result_step));
  const status = { running: "进行中", done: "已完成", failed: "失败", unknown: "结果待核实", cancelled: "已取消" };

  return (
    <div className="min-h-0 overflow-y-auto p-5 space-y-5 text-[var(--pd-ink)]">
      <header className="space-y-1.5">
        <h3 className="font-semibold text-[15px] leading-snug break-words line-clamp-3">{turnTitle(turn)}</h3>
        <p className="text-[12.5px] text-[var(--pd-ink-2)] pd-mono">
          {status[turn.status]} · {turn.snapshots} 次请求 · {calls.length} 次调用
          {last && (
            <>
              {" · "}末步 {last.total_tokens.toLocaleString()} · 累计{" "}
              {steps.reduce((n, s) => n + s.total_tokens, 0).toLocaleString()} tok
            </>
          )}
        </p>
        <p className="text-[11.5px] text-[var(--pd-ink-4)]">按相邻请求的公共前缀估算，实际缓存命中与计费以模型服务为准。</p>
        {incomplete && <p className="pd-alert">快照不完整，仅统计可还原的步骤。</p>}
        {!first && <p className="text-[12.5px] text-[var(--pd-ink-3)]">本轮没有可展示的模型请求。</p>}
      </header>

      <div className="border-y border-[var(--pd-edge)] divide-y divide-[var(--pd-edge)]">
        {steps.map((step, i) => {
          const previous = steps[i - 1];
          const cmp = step.comparison;
          const rewrite = previous && cmp.scope === "within_turn" && cmp.change !== "append";
          const receipts = calls.filter(c => c.first_result_step === step.step);
          const raw = turn.steps[i]!;
          const isOpen = expanded === step.step;
          const delta = previous && cmp.scope === "within_turn" ? step.total_tokens - previous.total_tokens : undefined;
          return (
            <section key={step.step}>
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setExpanded(isOpen ? undefined : step.step)}
                className="w-full text-left px-2 py-3 hover:bg-[var(--pd-hover)] rounded-lg space-y-1 transition-colors"
              >
                <span className="flex flex-wrap items-center gap-2 text-[12.5px]">
                  {isOpen ? <ChevronDown size={14} strokeWidth={1.6} /> : <ChevronRight size={14} strokeWidth={1.6} />}
                  <strong className="font-semibold">{step.step === 0 ? "初始上下文" : "Step " + step.step}</strong>
                  <span className="pd-mono text-[var(--pd-ink-2)]">
                    {delta === undefined ? step.total_tokens.toLocaleString() : signed(delta)} tok
                  </span>
                  {cmp.scope !== "initial" && (
                    <span className="ml-auto pd-mono text-[11.5px] text-[var(--pd-sage)]">
                      {cmp.scope === "cross_turn" ? "跨轮" : "轮内"}可复用 {step.matched_prefix_tokens.toLocaleString()} ·{" "}
                      {Math.round(step.estimated_cache_hit_rate * 100)}%
                    </span>
                  )}
                </span>
                {rewrite && (
                  <span className="block pl-5 text-[12px] text-[var(--pd-crimson)] break-words">
                    前文变化 · {differences(step, previous).join("、")} · 上一步有 {cmp.lost_tokens.toLocaleString()} tokens 无法复用
                  </span>
                )}
                {receipts.map((c, k) => (
                  <span
                    key={k}
                    className={`block pl-5 text-[12px] break-words ${c.status === "failed" ? "text-[var(--pd-crimson)]" : "text-[var(--pd-ink-3)]"}`}
                  >
                    {c.skill ? "加载 Skill · " + c.skill : c.name} · {states[c.status]} {c.code ?? ""}
                    {c.recall_count !== undefined && " · " + c.recall_count + " 条回忆"}
                    {c.presentations?.map(v => " · " + display[v])}
                  </span>
                ))}
              </button>
              {isOpen && <StepDetails active={step} added={cmp.change === "append" ? raw.blocks : undefined} />}
            </section>
          );
        })}
      </div>

      {unmatched.length > 0 && (
        <div className="text-[12px] text-[var(--pd-ink-3)] space-y-1">
          <p className="font-medium text-[var(--pd-ink-2)]">未关联到具体请求的回执</p>
          {unmatched.map((c, i) => (
            <p key={i}>
              {c.name === "private" ? "私人操作" : c.name} · {states[c.status]} {c.code}
            </p>
          ))}
        </div>
      )}

      {last && (
        <details className="pd-disclosure">
          <summary>方法与工具回执详情</summary>
          <TurnActivity current={{ ...last, activity: calls }} entries={[{ ...last, activity: calls }, ...steps.slice(0, -1)]} />
        </details>
      )}

      {turn.answer && (
        <details className="pd-disclosure">
          <summary>最终回复</summary>
          <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-6 text-[var(--pd-ink-2)]">{turn.answer}</p>
        </details>
      )}
    </div>
  );
}

function StepDetails({ active, added }: { active: Step; added?: ContextInspectorBlock[] }) {
  const [full, setFull] = useState(!added);
  const [zoneFilter, setZoneFilter] = useState<"all" | ContextCacheZone>("all");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(
    () => new Set(["tail:l0_desk", "tail:l2_brief", "tail:focus", "tail:recall"]),
  );

  const zoneTotals = useMemo(() => {
    const totals: Record<ContextCacheZone, number> = { stable_prefix: 0, append_history: 0, dynamic_tail: 0 };
    if (!active) return totals;
    for (const block of active.blocks) {
      totals[block.cache_zone] += block.tokens;
    }
    return totals;
  }, [active]);

  const filteredBlocks = useMemo(() => {
    if (!active) return [];
    const visible = full ? active.blocks : added ?? [];
    if (zoneFilter === "all") return visible;
    return visible.filter(b => b.cache_zone === zoneFilter);
  }, [active, zoneFilter, full, added]);

  function toggleBlock(id: string) {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="space-y-4 px-2 pb-4 pt-2">
      {added && (
        <label className="inline-flex items-center gap-2 text-[12px] text-[var(--pd-ink-2)] cursor-pointer">
          <input type="checkbox" className="pd-checkbox" checked={full} onChange={e => setFull(e.target.checked)} />
          <span>展示完整请求（本步新增 {added.length} 块）</span>
        </label>
      )}

      {/* Sleek 4-column Metric Strip (replaces 4 boxed KPI cards) */}
      <div className="pd-metric-strip">
        <div className="pd-metric-cell">
          <div className="pd-metric-label">本步输入（估算）</div>
          <div className="pd-metric-val">{active.total_tokens.toLocaleString()}</div>
        </div>
        <div className="pd-metric-cell">
          <div className="pd-metric-label">稳定前缀</div>
          <div className="pd-metric-val" style={{ color: "var(--pd-sage)" }}>
            {active.stable_prefix_tokens.toLocaleString()}
          </div>
        </div>
        <div className="pd-metric-cell">
          <div className="pd-metric-label">可复用比例</div>
          <div className="pd-metric-val" style={{ color: active.prefix_matched ? "var(--pd-sage)" : "var(--pd-ochre)" }}>
            {Math.round(active.estimated_cache_hit_rate * 100)}%
          </div>
          <div className="text-[10.5px] pd-mono text-[var(--pd-ink-4)] truncate">
            {active.prefix_matched ? "前缀一致" : "首次/变化"} · #{active.prefix_hash}
          </div>
        </div>
        <div className="pd-metric-cell">
          <div className="pd-metric-label">本步动态</div>
          <div className="pd-metric-val" style={{ color: "var(--pd-ochre)" }}>
            {zoneTotals.dynamic_tail.toLocaleString()}
          </div>
        </div>
      </div>

      {/* Stacked Token Proportion Bar + Segmented Filter */}
      <div className="space-y-2.5">
        <div className="h-2.5 w-full rounded-full overflow-hidden flex bg-[var(--pd-back)]">
          {(["stable_prefix", "append_history", "dynamic_tail"] as const).map(zone => {
            const pct = active.total_tokens > 0 ? (zoneTotals[zone] / active.total_tokens) * 100 : 0;
            if (pct <= 0) return null;
            return (
              <div
                key={zone}
                title={`${ZONE_META[zone].label}: ${zoneTotals[zone]} tok (${Math.round(pct)}%)`}
                style={{ width: `${pct}%`, background: ZONE_META[zone].color }}
              />
            );
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <div className="flex flex-wrap items-center gap-3.5">
            {(["stable_prefix", "append_history", "dynamic_tail"] as const).map(zone => (
              <span key={zone} className="inline-flex items-center gap-1.5 text-[var(--pd-ink-2)]">
                <span className="h-2 w-2 rounded-full" style={{ background: ZONE_META[zone].color }} />
                <span>{ZONE_META[zone].label}</span>
                <strong className="pd-mono font-semibold">{zoneTotals[zone].toLocaleString()}</strong>
              </span>
            ))}
          </div>
          <div className="pd-seg !p-0.5">
            {(["all", "stable_prefix", "append_history", "dynamic_tail"] as const).map(f => (
              <button
                key={f}
                type="button"
                aria-pressed={zoneFilter === f}
                onClick={() => setZoneFilter(f)}
                className="pd-seg-btn !h-6 !px-2 !text-[11px]"
              >
                {f === "all" ? "全部" : f === "stable_prefix" ? "前缀" : f === "append_history" ? "历史" : "动态"}
              </button>
            ))}
          </div>
        </div>
      </div>

      {requestDetails(active)}

      {/* Expandable Context Blocks */}
      <div className="border-t border-[var(--pd-edge)] divide-y divide-[var(--pd-edge)]">
        {filteredBlocks.map(block => {
          const isOpen = expandedIds.has(block.id);
          const zone = ZONE_META[block.cache_zone];
          const share = active.total_tokens > 0 ? Math.round((block.tokens / active.total_tokens) * 100) : 0;
          return (
            <div key={block.id}>
              <button
                type="button"
                onClick={() => toggleBlock(block.id)}
                className="w-full flex items-center justify-between gap-3 px-2 py-2.5 text-left hover:bg-[var(--pd-hover)] rounded-lg transition-colors"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {isOpen ? (
                    <ChevronDown size={14} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-3)]" />
                  ) : (
                    <ChevronRight size={14} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-3)]" />
                  )}
                  <span className="truncate text-[13px] font-medium text-[var(--pd-ink)]">
                    {blockLabels[block.id] ?? block.label}
                  </span>
                  <span className="hidden sm:inline shrink-0 text-[11px] text-[var(--pd-ink-3)]">
                    {SOURCE_LABELS[block.source]}
                  </span>
                  <span
                    className="hidden sm:inline shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={{ background: zone.bg, color: zone.color }}
                  >
                    {zone.label}
                  </span>
                </div>
                <div className="shrink-0 flex items-center gap-1.5 pd-mono text-[11.5px] text-[var(--pd-ink-2)]">
                  <strong>{block.tokens.toLocaleString()}</strong>
                  <span className="text-[var(--pd-ink-4)]">({share}%)</span>
                </div>
              </button>
              {isOpen && (
                <div className="pb-3 pl-6 pr-2">
                  <pre className="max-h-[280px] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-surface-2)] p-3 pd-mono text-[11.5px] leading-relaxed text-[var(--pd-ink)]">
                    {block.content}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
