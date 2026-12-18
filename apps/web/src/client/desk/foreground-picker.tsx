import { ParallelPicker } from "./research.tsx";
import { useEffect, useRef, useState } from "react";
import type { AIConfiguration, ForegroundBinding } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { NativeSessionPanel } from "../native-session.ts";
import { lang } from "../i18n.ts";

/** Share the native review controls. Closing a reviewed segment never replays a turn. */
function ForegroundReview({session, id, refresh}: {session: Session; id: string; refresh(): void}) {
  const host = useRef<HTMLDivElement>(null);
  const [stopped, setStopped] = useState(false);
  const updated = useRef(refresh);
  updated.current = refresh;
  useEffect(() => {
    const node = host.current!;
    let mounted = true;
    const panel = new NativeSessionPanel(session.client, () => {
      if (mounted) setStopped(panel.session?.view.stopped === true);
      if (mounted && panel.session?.view.state === "closed" && !panel.session.quarantined) updated.current();
    }, () => {}, () => {});
    node.replaceChildren(panel.element, panel.activity);
    panel.bind(id);
    return () => { mounted = false; panel.dispose(); node.replaceChildren(); };
  }, [session.client, id]);
  return <>
    {stopped && <p>{lang() === "zh" ? "执行器已确认进程停止，请核查工具结果。" : "Runtime confirmed the process stopped. Check tool results."}</p>}
    <div ref={host} className="space-y-1 [&_textarea]:w-full [&_select]:max-w-full" />
  </>;
}

/** The Hub is authoritative. A pending preflight never changes the active selection. */
export function ForegroundPicker({ session }: { session: Session }) {
  const { client } = session;
  const [data, setData] = useState<{ config: AIConfiguration; binding: ForegroundBinding }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const zh = lang() === "zh";
  const label = zh ? "主助手" : "Main assistant";
  useEffect(() => {
    let mounted = true;
    void Promise.all([client.aiConfiguration(), client.foreground()]).then(([config, binding]) => {
      if (mounted) setData({ config, binding });
    }).catch(cause => { if (mounted) setError(errorText(cause)); });
    return () => { mounted = false; };
  }, [client]);
  if (!data) return <div role="status" className="text-xs">{error || label + "…"}</div>;
  const { binding, config } = data;
  const profiles = config.profiles.filter(p => p.engine === "lumio" || p.engine === "codex");
  const active = profiles.find(p => p.id === binding.effective);
  const host = (id: string) => config.connections.find(c => c.id === id)?.host ?? "—";
  const status = { default: "沿用默认", ready: "就绪", offline: "离线", unavailable: "需要重新检查", unknown: "结果待核实", running: "运行中" };
  const save = async (id: string, parallel?: import('@lumio/schema').ForegroundUpdate['parallel'], pi=binding.tool_protocol==='pi') => {
    setPending(true);
    setError("");
    try {
      const next = await client.setForeground({ request_id: newRequestId("foreground"), parallel, tool_protocol:id && pi ? "pi" : undefined, profile: id || null, expected_revision: binding.revision });
      setData({ config, binding: next });
    } catch (cause) {
      setError(errorText(cause));
      const current = await client.foreground().catch(() => undefined);
      if (current) setData({ config, binding: current });
    } finally { setPending(false); }
  };
  return <div className="space-y-1.5 text-xs">
    <label className="block">{binding.parallel ? (zh?"前台助手（更换将关闭并行）":"Foreground assistant (changing disables parallel)") : label}
      <select aria-label={label} value={binding.profile ?? ""} disabled={pending}
        onChange={e => void save(e.target.value)}
        className="mt-1.5 w-full rounded-lg border border-[var(--pd-edge)] bg-[var(--pd-back)] px-2 py-1.5">
        <option value="">{zh ? "沿用默认 API" : "Default API"}</option>
        {profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {host(p.connection)}</option>)}
      </select>
    </label>
    <p role="status" className="text-[var(--pd-ink-2)]">
      {pending ? (zh ? "正在检查设备、账号和工具…" : "Checking runtime, account and tools…")
        : [active?.name, zh ? status[binding.state] : binding.state].filter(Boolean).join(" · ")}
    </p>
    <p className="text-[11px] text-[var(--pd-ink-3)]">{zh
      ? "仅影响主对话。选择 Codex 后，聊天和相关资料会经所选设备发送给 OpenAI。"
      : "Main chat only. Codex sends chat and relevant context to OpenAI via the selected device."}</p>
    {binding.profile && <label className="flex items-center gap-2">
      <input type="checkbox" checked={binding.tool_protocol==="pi"} disabled={pending || binding.state==="running" || binding.state==="unknown"}
        onChange={e=>void save(binding.profile!,binding.parallel && {
          profile:binding.parallel.profile, mode:binding.parallel.mode, tools:binding.parallel.tools,
        },e.target.checked)}/>
      {zh ? "Pi 五工具（试用）" : "Pi tools (preview)"}
    </label>}
    <ParallelPicker key={binding.revision} config={config} binding={binding} save={save} pending={pending}/>
    {binding.session && binding.state === "unknown" && <ForegroundReview session={session} id={binding.session}
      refresh={() => { void client.foreground().then(binding => setData({ config, binding })).catch(cause => setError(errorText(cause))); }} />}
    {binding.profile && binding.state !== "unknown" && active?.engine === "codex" && <button type="button" disabled={pending}
      className="underline" onClick={() => void save(binding.profile!)}>
      {zh ? "重新检查并新建执行会话" : "Recheck and start a fresh session"}
    </button>}
    {error && <p role="alert" className="text-[var(--pd-crimson)]">{error}</p>}
  </div>;
}
