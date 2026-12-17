import { useEffect, useRef, useState } from "react";
import type {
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
  const models = config.profiles.filter((p) => p.engine === "lumio");
  const deep = config.profiles.filter((p) => p.engine === "codex");
  const [fast, setFast] = useState(models.find((p) => p.id === binding.effective)?.id ?? models[0]?.id);
  const [slow, setSlow] = useState(
    binding.parallel?.profile ?? deep.find((p) => p.id === binding.profile)?.id ?? deep[0]?.id,
  );
  const [mode, setMode] = useState<"observe" | "answer">(binding.parallel?.mode ?? "observe");
  const pair = binding.parallel;
  const [tools, chooseTools] = useState(!!pair?.tools);
  const unchanged =
    pair && tools === !!pair.tools && binding.profile === fast && pair.profile === slow && pair.mode === mode;
  return (
    <details className="pd-parallel" open={!!pair}>
      <summary>
        {zh ? "快慢助手并行" : "Parallel assistants"} · {pair ? (zh ? "已开启" : "On") : zh ? "关闭" : "Off"}
      </summary>
      {pair && (
        <p>
          {pair.runtime} · {pair.model} ·{" "}
          {pair.mode === "observe" ? (zh ? "折叠建议" : "Suggestions") : zh ? "直接回答" : "Direct answers"}
        </p>
      )}
      {models.length && deep.length ? (
        <fieldset disabled={pending}>
          <label>
            {zh ? "快答与操作" : "Fast response and actions"}
            <select value={fast} onChange={(e) => setFast(e.target.value)}>
              {models.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.model}
                </option>
              ))}
            </select>
          </label>
          <label>
            {zh ? "独立研究" : "Independent research"}
            <select value={slow} onChange={(e) => setSlow(e.target.value)}>
              {deep.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {config.connections.find((c) => c.id === p.connection)?.host}
                </option>
              ))}
            </select>
          </label>
          <label>
            {zh ? "研究结果" : "Show findings"}
            <select value={mode} onChange={(e) => setMode(e.target.value === "answer" ? "answer" : "observe")}>
              <option value="observe">{zh ? "先折叠为建议" : "Collapsed suggestions"}</option>
              <option value="answer">{zh ? "直接接在快答后面" : "Directly after fast reply"}</option>
            </select>
          </label>
          <label>
            <input type="checkbox" checked={tools} onChange={(e) => chooseTools(e.target.checked)} />
            {zh ? "允许研究助手使用共享工具" : "Enable shared tools for research"}
          </label>
          {tools && (
            <p>
              {zh
                ? "共享笔记内容可发给 OpenAI，公开搜索使用快助手连接。允许写笔记、导入和委派，保留现有审批。仅快助手操作页面。"
                : "Shared notes can be sent to OpenAI. Public searches use the fast connection. Allows writing, importing and delegating with existing approvals. Only the fast assistant controls pages."}
            </p>
          )}
          <p>
            {zh
              ? "快助手接收正常对话上下文。Mac Codex 会经 OpenAI 独立处理启用后新提交的文字、同桌最近 5 条原话和公开页面标题。附件不转发。两端分别消耗额度。"
              : "The API sees normal chat context. Mac Codex via OpenAI sees new text, up to five preceding same-desk inputs and public page titles. No attachments. Both use quota."}
          </p>
          <button
            type="button"
            disabled={!!unchanged}
            onClick={() =>
              fast && slow && void save(fast, { profile: slow, mode, ...(tools && { tools: true as const }) })
            }
          >
            {pair ? (zh ? "更新双路配置" : "Update pair") : zh ? "同意并开启" : "Enable both"}
          </button>
        </fieldset>
      ) : (
        <p>
          {zh ? "请先配置 API 和已登录的 Mac Codex。" : "Configure an API and a signed-in Mac Codex first."}
        </p>
      )}
      {pair && (
        <button type="button" disabled={pending} onClick={() => void save(binding.profile ?? "")}>
          {zh ? "关闭并行，取消未完成研究" : "Disable and cancel pending research"}
        </button>
      )}
    </details>
  );
}

// Fetch status, never full history, while the discussion is closed.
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
  const [work, setWork] = useState<WorkReply[]>([]);
  useEffect(() => {
    previous.current = [];
    priorWork.current = [];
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
        const prior = previous.current;
        for (const result of next) {
          if (result.state === "done" && prior.some((r) => r.job === result.job && studying(r)))
            arrived(result.request_id);
        }
        if (JSON.stringify(prior) !== JSON.stringify(next)) {
          previous.current = next;
          set(next);
          refresh((v) => v + 1);
        }
        if (!next.some(studying) && !live && !replies.some(r => !r.finished)) return;
        delay = next.some(studying) || live ? 1800 : 4500;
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
  return { updates, revision, work };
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
      <p>
        {result.model} · {output.citations.map((n) => "#" + n).join(" · ")}
      </p>
      <p>{output.basis}</p>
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
            <strong>{label}</strong>
            {body}
            {evidence}
          </>
        )
      ) : (
        <>
          <span>
            {label} · {states[state]} · {result.runtime} ·{" "}
            {result.tools ? (zh ? "共享工具" : "Shared tools") : zh ? "只读" : "Read only"}
          </span>
          {studying(result) &&
            (["research", "after"] as const).map((kind) => (
              <button
                type="button"
                key={kind}
                data-steer={kind}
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
          {studying(result) && (
            <button
              type="button"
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
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}
