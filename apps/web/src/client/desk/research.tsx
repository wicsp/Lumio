import { useEffect, useRef, useState } from "react";
import type {
  DiscussionPage,
  ResearchStatus,
  WorkReply,
  ResearchResult,
  ForegroundBinding,
  ForegroundUpdate,
  AIConfiguration,
} from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { lang } from "../i18n.ts";
import { renderMarkdown } from "../utils/markdown.ts";

export const studying = (s: ResearchStatus) => s.state === "queued" || s.state === "running";

export function ParallelPicker({
  config,
  binding,
  save,
  pending,
}: {
  config: AIConfiguration;
  binding: ForegroundBinding;
  pending: boolean;
  save: (id: string, pair?: ForegroundUpdate["parallel"]) => Promise<void>;
}) {
  const zh = lang() === "zh";
  const models = config.profiles.filter(p => p.engine === "lumio" || p.engine === "codex");
  const deep = config.profiles.filter(p => p.engine === "codex");
  const [fast, setFast] = useState(models.find(p => p.id === binding.effective)?.id ?? models[0]?.id);
  const [slow, setSlow] = useState(
    binding.parallel?.profile ?? deep.find(p => p.id === binding.profile)?.id ?? deep[0]?.id,
  );
  const [mode, setMode] = useState<"observe" | "answer">(binding.parallel?.mode ?? "answer");
  const pair = binding.parallel;
  const [tools, chooseTools] = useState(!!pair?.tools);
  const unchanged =
    pair && tools === !!pair.tools && binding.profile === fast && pair.profile === slow && pair.mode === mode;

  return (
    <details className="pd-parallel" open={!!pair}>
      <summary>
        <span>{zh ? "后台研究" : "Background research"}</span>
        <span className={`pd-tag ${pair ? "is-sage" : ""}`}>
          {pair ? (zh ? "已开启" : "On") : zh ? "关闭" : "Off"}
        </span>
      </summary>
      {pair && (
        <p className="pd-mono text-[11px] text-[var(--pd-ink-3)] mt-2">
          {pair.runtime} · {pair.model} ·{" "}
          {pair.mode === "observe" ? (zh ? "仅记录" : "Keep on file") : zh ? "由 Lumio 综合回复" : "Lumio follow-up"}
        </p>
      )}
      {models.length && deep.length ? (
        <fieldset disabled={pending}>
          <label>
            {zh ? "前台 Lumio" : "Foreground Lumio"}
            <select value={fast} onChange={e => setFast(e.target.value)}>
              {models.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.model}
                </option>
              ))}
            </select>
          </label>
          <label>
            {zh ? "独立研究" : "Independent research"}
            <select value={slow} onChange={e => setSlow(e.target.value)}>
              {deep.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name} · {config.connections.find(c => c.id === p.connection)?.host}
                </option>
              ))}
            </select>
          </label>
          <label>
            {zh ? "研究结果" : "Show findings"}
            <select value={mode} onChange={e => setMode(e.target.value === "answer" ? "answer" : "observe")}>
              <option value="observe">{zh ? "仅在详情中保留" : "Details only"}</option>
              <option value="answer">{zh ? "由 Lumio 综合后按需回复" : "Let Lumio follow up when useful"}</option>
            </select>
          </label>
          <label>
            <input type="checkbox" className="pd-checkbox" checked={tools} onChange={e => chooseTools(e.target.checked)} />
            <span>{zh ? "允许研究助手使用共享工具" : "Enable shared tools for research"}</span>
          </label>
          {tools && (
            <p>
              {zh
                ? "共享笔记内容可发给 OpenAI，公开搜索使用前台连接。允许写笔记、导入和委派，保留现有审批。仅前台操作页面。"
                : "Shared notes can be sent to OpenAI. Public searches use the foreground connection. Allows writing, importing and delegating with existing approvals. Only the foreground assistant controls pages."}
            </p>
          )}
          <p>
            {zh
              ? "前台接收对话上下文和后台结果。后台研究会按需将获准的新发言、近期问答、公开页面标题和相关问题的跨主题补充交给 Mac Codex，经 OpenAI 处理。附件和私人操作不转发。两端分别消耗额度。"
              : "The foreground API receives conversation context and results. For research, Mac Codex via OpenAI can receive authorized new text, recent exchanges, public page titles and cross-desk follow-ups on related questions. Attachments and private operations are excluded. Both use quota."}
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              className="pd-btn pd-btn-primary pd-btn-sm"
              disabled={!!unchanged}
              onClick={() =>
                fast && slow && void save(fast, { profile: slow, mode, ...(tools && { tools: true as const }) })
              }
            >
              {pair ? (zh ? "更新双路配置" : "Update pair") : zh ? "同意并开启" : "Enable both"}
            </button>
            {pair && (
              <button
                type="button"
                className="pd-btn pd-btn-danger pd-btn-sm"
                disabled={pending}
                onClick={() => void save(binding.profile ?? "")}
              >
                {zh ? "关闭并行" : "Disable"}
              </button>
            )}
          </div>
        </fieldset>
      ) : (
        <p>
          {zh ? "请先配置 API 和已登录的 Mac Codex。" : "Configure an API and a signed-in Mac Codex first."}
        </p>
      )}
    </details>
  );
}

// Fetch only the summary stream while the discussion is closed.
export function useResearch(
  session: Session,
  conversation: string | undefined,
  version: string,
  live: string | undefined,
  arrived: (id: string) => void,
) {
  const [updates, set] = useState<ResearchStatus[]>([]);
  const [revision, refresh] = useState(0);
  const previous = useRef<ResearchStatus[]>([]);
  const priorWork = useRef<WorkReply[]>([]);
  const speech = useRef<DiscussionPage["utterances"]>(undefined);
  const [utterances, setUtterances] = useState<DiscussionPage["utterances"]>();
  const [work, setWork] = useState<WorkReply[]>([]);
  useEffect(() => {
    previous.current = [];
    priorWork.current = [];
    speech.current = undefined;
    setUtterances(undefined);
    setWork([]);
    set([]);
  }, [session, conversation]);
  useEffect(() => {
    if (!conversation) return;
    let active = true,
      timer: number;
    const poll = async () => {
      let delay = 3000;
      try {
        const page = await session.client.discussion({ conversation, research_only: true });
        if (!active) return;
        const next = page.updates ?? [];
        const replies = page.work ?? [];
        if (JSON.stringify(priorWork.current) !== JSON.stringify(replies)) {
          priorWork.current = replies;
          setWork(replies);
          refresh(v => v + 1);
        }
        if (JSON.stringify(speech.current) !== JSON.stringify(page.utterances)) {
          speech.current = page.utterances;
          setUtterances(page.utterances);
          refresh(v => v + 1);
        }
        const prior = previous.current;
        for (const result of next) {
          if (!page.utterances && result.state === "done" && prior.some(r => r.job === result.job && studying(r)))
            arrived(result.request_id);
        }
        if (JSON.stringify(prior) !== JSON.stringify(next)) {
          previous.current = next;
          set(next);
          refresh(v => v + 1);
        }
        if (!next.some(studying) && !live && !replies.some(r => !r.finished)) {
          if (!page.utterances) return;
          delay = document.hidden ? 30000 : 7000;
        } else delay = next.some(studying) || live ? 1800 : 4500;
      } catch {
        delay = 9000;
      }
      if (active) timer = window.setTimeout(poll, delay);
    };
    void poll();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [session, conversation, version, live, arrived]);
  return { updates, revision, work, utterances };
}

type Reply = (choice: import("./discussion-model.ts").ReplyChoice) => void;

export function ResearchLine({
  result,
  session,
  reply,
}: {
  reply: Reply;
  result: ResearchResult;
  session: Session;
}) {
  const zh = lang() === "zh";
  const [error, fail] = useState("");
  const [stopping, stop] = useState(false);
  const { output, state, mode } = result;
  if (state === "silent") return null;
  const label = zh ? "独立研究" : "Independent analysis";
  const states = {
    queued: zh ? "等待设备" : "Queued",
    running: zh ? "研究中" : "Working",
    failed: zh ? "未完成" : "Failed",
    cancelled: zh ? "已取消" : "Cancelled",
    unknown: zh ? "结果待核实" : "Outcome unknown",
    done: "",
  };
  const evidence = output && (
    <details>
      <summary>
        {zh ? "依据与执行端" : "Evidence and execution"} · {result.runtime}
      </summary>
      <div className="mt-1 space-y-1 pl-3 border-l border-[var(--pd-edge)] text-[12px]">
        <p className="pd-mono text-[11px] text-[var(--pd-ink-3)]">
          {result.model} · {output.citations.map(n => "#" + n).join(" · ")}
        </p>
        <p>{output.basis}</p>
      </div>
    </details>
  );
  const body = output && (
    <div className="pd-markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(output.answer) }} />
  );
  return (
    <section className="pd-research" data-state={state}>
      {output ? (
        mode === "observe" ? (
          <details>
            <summary>{zh ? "查看研究建议" : "View suggestion"}</summary>
            {body}
            {evidence}
          </details>
        ) : (
          <>
            <strong className="text-[12px] font-semibold text-[var(--pd-accent)]">{label}</strong>
            {body}
            {evidence}
          </>
        )
      ) : (
        <>
          <div className="text-[12px] text-[var(--pd-ink-2)]">
            <strong className="font-medium text-[var(--pd-ink)]">{label}</strong> · {states[state]} ·{" "}
            <span className="pd-mono text-[11.5px]">{result.runtime}</span> ·{" "}
            {result.tools ? (zh ? "共享工具" : "Shared tools") : zh ? "只读" : "Read only"}
          </div>
          {studying(result) && (
            <div className="pd-research-actions">
              {(["research", "after"] as const).map(kind => (
                <button
                  type="button"
                  key={kind}
                  data-steer={kind}
                  className="pd-btn pd-btn-sm"
                  onClick={() =>
                    reply({
                      label: result.preview ?? "#" + result.seq,
                      target: { request_id: result.request_id, role: "user" },
                      route: { kind, job: result.job },
                    })
                  }
                >
                  {kind === "after"
                    ? zh
                      ? "等研究完成再继续"
                      : "Wait for result"
                    : result.interactive === false
                      ? zh
                        ? "下一轮补充"
                        : "Follow up next turn"
                      : zh
                        ? "补充给研究"
                        : "Steer research"}
                </button>
              ))}
              <button
                type="button"
                className="pd-btn pd-btn-danger pd-btn-sm"
                disabled={stopping}
                onClick={async () => {
                  stop(true);
                  try {
                    await session.client.cancelJob(result.job);
                  } catch (e) {
                    stop(false);
                    fail(errorText(e));
                  }
                }}
              >
                {zh ? "停止研究" : "Stop research"}
              </button>
            </div>
          )}
          {error && <p role="alert" className="pd-alert mt-2">{error}</p>}
        </>
      )}
    </section>
  );
}
