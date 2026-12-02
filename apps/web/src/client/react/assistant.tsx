import { useEffect, useRef, useState } from "react";
import type { AssistantChatRequest, AssistantConversationDetail, AssistantToolCall, NativeEventRecord } from "@lumio/schema";
import { errorText } from "../api.ts";
import { assistantProfiles, loadAssistantDefault } from "../assistant-profile.ts";
import { newRequestId } from "../commands.ts";
import { drafts } from "../drafts.ts";
import { ago } from "../format.ts";
import { t } from "../i18n.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { Voice } from "./voice.tsx";
import { NativeControls } from "./native-controls.tsx";
import { AnswerChoices } from "./review.tsx";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, Icon, Markdown, Page, Read, RouteLink, useAction } from "./ui.tsx";

interface Reply {
  message: string;
  content: string;
  thinking: string;
  tools: AssistantToolCall[];
}

export function Assistant() {
  const { route, active, revision, session, navigate, refresh, speech } = useWorkspace();
  const { client } = session;
  const selected = route.id?.startsWith("conv_") ? route.id : undefined;
  const [detail, setDetail] = useState<AssistantConversationDetail>();
  const [profile, setProfile] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [reply, setReply] = useState<Reply>();
  const stream = useRef<AbortController | null>(null);
  const messageField = useRef<HTMLTextAreaElement>(null);
  const key = `chat:${selected ?? "new"}`;
  const [texts, setTexts] = useState<Record<string, string>>({});
  const message = texts[key] ?? drafts().read<string>(`react:${key}`) ?? "";
  const conversations = useResource("conversations", revision, () => client.conversations(), active);
  const history = useResource(selected, revision, () => client.conversation(selected!), active && !busy);
  const models = useResource("assistant-models", revision, async () => {
    const config = await client.aiConfiguration();
    const defaultProfile = await loadAssistantDefault(client, config).catch(() => "");
    return { config, defaultProfile };
  }, active);
  const tools = useResource(selected, revision, () => session.hub.assistantTools(selected!), active && !busy);
  const saved = history.data ?? (selected && detail?.conversation.id === selected ? detail : undefined);
  const native = saved?.conversation.native_session;
  const lastMessage = saved?.messages.findLast(item => item.role !== "tool");
  const boundProfile = saved?.conversation.profile ?? profile;
  const profiles = assistantProfiles(models.data?.config.profiles ?? [], !!selected, saved?.conversation.profile);
  const selectedProfile = boundProfile || profiles.find(item => item.id === models.data?.defaultProfile)?.id || "";
  const operation = useAction();
  useDirty("assistant:composer", !!message.trim() || busy);

  function edit(next: string, draftKey = key) {
    setTexts(previous => ({ ...previous, [draftKey]: next }));
    if (next) drafts().write(`react:${draftKey}`, next); else drafts().remove(`react:${draftKey}`);
  }

  useEffect(() => {
    if (route.intent?.startsWith("ask:")) edit(route.intent.slice(4));
  }, [route]);
  useEffect(() => () => stream.current?.abort(), []);

  async function send() {
    if (stream.current || !message.trim()) return;
    const controller = new AbortController();
    stream.current = controller;
    setBusy(true); setNotice("");
    const selectedEngine = profiles.find(item => item.id === selectedProfile)?.engine;
    const request_id = newRequestId("chat");
    let conversation = selected;
    try {
      if (!conversation && selectedEngine === "codex") {
        const created = await client.createNativeSession({ request_id, profile: selectedProfile });
        conversation = created.conversation;
        if (created.view.state !== "ready") {
          if (session.signal.aborted) return;
          edit(message, `chat:${conversation}`);
          edit("");
          navigate("assistant", conversation);
          return;
        }
      }
      if (!conversation) conversation = (await client.assistantMain(newRequestId("main"))).conversation;
      const request: AssistantChatRequest = {
        request_id, conversation, message: message.trim(), ...(selectedProfile ? { profile: selectedProfile } : {}),
        ...(model.trim() ? { model: model.trim() } : {}), ...(effort.trim() ? { effort: effort.trim() } : {}),
      };
      setReply({ message, content: "", thinking: "", tools: [] });
      let problem = "";
      try {
        for await (const event of client.assistantEvents(request, controller.signal, true)) {
          if (event.type === "token") setReply(current => current && { ...current, content: current.content + event.delta });
          else if (event.type === "reasoning") setReply(current => current && { ...current, thinking: current.thinking + event.delta });
          else if (event.type === "tool" && !event.tool.name.startsWith("personal_")) {
            setReply(current => current && { ...current, tools: [...current.tools.filter(item => item.id !== event.tool.id), event.tool] });
          } else if (event.type === "error") problem = event.error;
        }
      } catch (cause) {
        problem = controller.signal.aborted ? t("Stopped receiving. Checking what was saved…") : errorText(cause);
      }
      const stored = await client.conversation(conversation);
      if (session.signal.aborted || stream.current !== controller) return;
      setDetail(stored);
      if (conversation === selected) history.replace(stored);
      refresh([]);
      if (stored.turns.some(turn => turn.request_id === request_id)) edit("");
      else if (!problem) problem = t("Could not verify this turn. Your draft is kept.");
      if (problem) setNotice(problem);
      if (!selected && !session.signal.aborted) navigate("assistant", conversation);
    } catch (cause) { if (!session.signal.aborted) setNotice(errorText(cause)); }
    finally { setReply(undefined); setBusy(false); if (stream.current === controller) stream.current = null; }
  }

  function evaluation() {
    if (!saved) return;
    void operation.run(async () => {
      const data = await client.conversationEvaluation(saved.conversation.id, true);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url; link.download = "lumio-conversation-evaluation.json"; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  return <Page title={t("Assistant")} actions={<>
    <Button onClick={() => navigate("assistant", "memory")} disabled={busy}>{t("Memory")}</Button>
    <Button primary onClick={() => navigate("assistant")} disabled={busy}><Icon name="plus" />{t("New conversation")}</Button>
  </>}>
    {route.id === "memory" ? <Memory /> : <div className="rx-assistant-grid">
      <Group title={saved?.conversation.title ?? t("Conversation")} actions={saved && <Button disabled={operation.busy} onClick={evaluation}>{t("Export evaluation")}</Button>}>
        {history.error !== undefined && <p className="rx-error" role="alert">{errorText(history.error)}</p>}
        {saved?.messages.filter(item => item.role !== "tool").map(item => <div key={item.id} className={item.role === "user" ? "rx-entry rx-user-message" : "rx-entry"}>
          <small>{t(item.role === "user" ? "You" : "Assistant")}</small>
          <Markdown text={item.content} openNote={ref => navigate("knowledge", ref)} />
        </div>)}
        {tools.data?.filter(item => !item.name.startsWith("personal_")).map(item => <details className="rx-entry" key={item.id}>
          <summary>{item.name} · {item.status}</summary>{item.error && <p>{item.error}</p>}
        </details>)}
        {reply && <div className="rx-entry" aria-live="polite">
          <p>{reply.message}</p>
          {reply.thinking && <details><summary>{t("Thinking process")}</summary><Markdown text={reply.thinking} /></details>}
          {reply.content ? <Markdown text={reply.content} /> : <Empty>{t("Waiting for the model…")}</Empty>}
          {reply.tools.map(tool => <p key={tool.id}>{tool.name} · {tool.status}</p>)}
        </div>}
        {native && <><NativeControls id={native} /><NativeSession id={native} /></>}
        <form className="rx-form" onSubmit={event => { event.preventDefault(); void send(); }}>
          <Field label={t("Profile")}><select value={saved?.conversation.profile ?? profile} disabled={!!saved?.conversation.profile || busy} onChange={event => setProfile(event.target.value)}>
            <option value="">{t("Default profile")}</option>{profiles.map(item =>
              <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></Field>
          <details><summary>{t("Model options")}</summary><div className="rx-fields">
            <Field label={t("Model")}><input disabled={busy} value={model} onChange={event => setModel(event.target.value)} /></Field>
            <Field label={t("Thinking effort")}><input disabled={busy} value={effort} maxLength={32} onChange={event => setEffort(event.target.value)} /></Field>
          </div></details>
          {!busy && <AnswerChoices question={lastMessage?.role === "assistant" ? lastMessage.content : ""} text={message} change={edit} />}
          <Field label={t("Message")}><textarea ref={messageField} rows={4} value={message} disabled={busy} onChange={event => edit(event.target.value)} /></Field>
          <div className="rx-actions">
            <Voice field={messageField} service={speech} change={edit} />
            <Button primary type="submit" disabled={busy || !message.trim()}>{t("Send")}</Button>
            {busy && <Button onClick={() => {
              if (native) void client.nativeAction(native, { action: "interrupt" }).catch(() => {});
              stream.current?.abort();
            }}>{t("Stop")}</Button>}
          </div>
          {notice && <p role="status" className="rx-error">{notice}</p>}
          {operation.alert}
        </form>
      </Group>
      <Group title={t("Conversations")} icon="assistant">
        <Read resource={conversations}>{list => list.length ? list.map(item =>
          <RouteLink key={item.id} section="assistant" id={item.id} navigate={navigate} icon="assistant" secondary={ago(item.updated)}>{item.title}</RouteLink>)
          : <Empty>{t("No conversations yet.")}</Empty>}</Read>
      </Group>
    </div>}
  </Page>;
}

function NativeSession({ id }: { id: string }) {
  const { session, active } = useWorkspace();
  const [events, setEvents] = useState<NativeEventRecord[]>([]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let cursor = 0;
    let inFlight = false;
    async function read() {
      if (inFlight) return;
      inFlight = true;
      try {
        const page = await session.client.nativeEvents(id, cursor);
        if (cancelled || !page.length) return;
        cursor = page.at(-1)!.sequence;
        setEvents(previous => [...new Map([...previous, ...page].map(item => [item.sequence, item])).values()]);
      } catch { /* Session chat shows the live transport error if needed. */ }
      finally { inFlight = false; }
    }
    void read();
    const interval = window.setInterval(() => void read(), 2000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, [id, session, active]);

  return <details className="rx-entry"><summary>{t("Native session")}</summary>
    <ul>{events.map(event => <li key={event.sequence}>{event.event.type}</li>)}</ul>
  </details>;
}

function Memory() {
  const { session, active, revision, refresh } = useWorkspace();
  const saved = useResource("memories", revision, () => session.client.memories(), active);
  const [text, setText] = useState("");
  const action = useAction();
  useDirty("assistant:memory", !!text.trim() || action.busy);
  return <Group title={t("Memory")}>
    <Read resource={saved}>{items => items.map(item => <div className="rx-entry" key={item.id}>
      <Markdown text={item.content} />
      <Button disabled={action.busy} onClick={() => {
        if (window.confirm(t("Forget this memory?"))) void action.run(() => session.client.memoryCommand({
          request_id: newRequestId("memory"), operation: { op: "assistant.memory.forget", args: { memory: item.id } },
        }), () => refresh([]));
      }}>{t("Forget")}</Button>
    </div>)}</Read>
    <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      void action.run(() => session.client.memoryCommand({
        request_id: newRequestId("memory"), operation: { op: "assistant.memory.remember", args: { content: text } },
      }), () => { setText(""); refresh([]); });
    }}>
      <Field label={t("New memory")}><textarea value={text} rows={3} onChange={event => setText(event.target.value)} /></Field>
      <Button type="submit" disabled={!text.trim() || action.busy}>{t("Save")}</Button>
    </form>
    {action.alert}
  </Group>;
}
