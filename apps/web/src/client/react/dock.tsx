import { useEffect, useRef, useState, type RefObject } from "react";
import type { PersonalAssistantReceipt, ResourceRef, WorkbenchAction } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import type { SpeechService } from "../speech-input.ts";
import { Voice } from "./voice.tsx";
import { newRequestId } from "../commands.ts";
import { drafts } from "../drafts.ts";
import { t } from "../i18n.ts";
import type { Navigate } from "../navigation.ts";
import { buildFocus, navigateRoute } from "../workbench-assist.ts";
import type { Route } from "./route.ts";
import { useResource } from "./resources.ts";
import { Button, Field, Group, Icon, Markdown, Read, RouteLink } from "./ui.tsx";

type Display = { action: WorkbenchAction; tool: string; turn: string; conversation: string };

export function Dock({ session, speech, route, focus, navigate, dirty, changed, open, setOpen, returnFocus }: {
  open: boolean; setOpen(value: boolean): void; returnFocus: RefObject<HTMLButtonElement | null>;
  session: Session; speech?: SpeechService; route: Route; focus?: ResourceRef; navigate: Navigate; dirty(value: boolean): void; changed(): void;
}) {
  const { client } = session;
  const [share, setShare] = useState(true);
  const [fixed, setFixed] = useState<ResourceRef>();
  const [draft, setDraft] = useState(() => drafts().read<string>("react:dock") ?? "");
  const [conversation, setConversation] = useState<string>();
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const stream = useRef<AbortController | null>(null);
  const [live, setLive] = useState<{ question: string; text: string }>();
  const [notice, setNotice] = useState("");
  const [receipt, setReceipt] = useState<PersonalAssistantReceipt>();
  const [display, setDisplay] = useState<Display>();
  const mainRequest = useRef<Promise<string> | undefined>(undefined);
  const button = useRef<HTMLButtonElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const primary = fixed ?? focus;
  const history = useResource(conversation, version, () => client.conversationMessages(conversation!), open && !busy);

  function ensureMain() {
    return mainRequest.current ??= client.assistantMain(newRequestId("main")).then(value => value.conversation, cause => {
      mainRequest.current = undefined;
      throw cause;
    });
  }
  useEffect(() => {
    if (!open) return;
    let current = true;
    void ensureMain().then(id => { if (current) setConversation(id); }, cause => { if (current) setNotice(errorText(cause)); });
    return () => { current = false; };
  }, [open, client]);
  useEffect(() => {
    dirty(!!draft.trim() || busy);
    return () => dirty(false);
  }, [draft, busy, dirty]);
  useEffect(() => () => stream.current?.abort(), []);
  useEffect(() => { if (open) text.current?.focus(); }, [open]);

  function edit(value: string) {
    setDraft(value);
    if (value) drafts().write("react:dock", value); else drafts().remove("react:dock");
  }

  async function send() {
    if (!draft.trim() || stream.current) return;
    const controller = new AbortController();
    const request_id = newRequestId("chat");
    const message = draft.trim();
    const scoped = share ? buildFocus({ section: route.section, id: primary?.id, label: primary?.label, revision: primary?.revision }) : undefined;
    stream.current = controller;
    setNotice(""); setLive({ question: message, text: "" }); setBusy(true); setDisplay(undefined); setReceipt(undefined);
    try {
      const id = await ensureMain();
      if (session.signal.aborted || controller.signal.aborted) return;
      for await (const event of client.assistantEvents({
        request_id, conversation: id, message, ...(scoped && { focus: scoped }), workbench_receipts: true,
      }, controller.signal, true)) {
        if (event.type === "token") setLive(value => value && { ...value, text: value.text + event.delta });
        else if (event.type === "notice") changed();
        else if (event.type === "personal") setReceipt(event.receipt);
        else if (event.type === "error") setNotice(event.error);
        else if (event.type === "ui") {
          if (event.action.action === "clear") setDisplay(undefined);
          else setDisplay({ action: event.action, tool: event.tool, turn: event.turn, conversation: id });
        }
      }
    } catch (cause) {
      if (!session.signal.aborted) setNotice(controller.signal.aborted ? t("Stopped receiving. Checking what was saved…") : errorText(cause));
    } finally {
      if (!session.signal.aborted && mainRequest.current) {
        try {
          const id = await mainRequest.current;
          const saved = await client.conversation(id);
          if (!session.signal.aborted && saved.turns.some(turn => turn.request_id === request_id)) edit("");
        } catch { /* Keep the draft when Hub cannot confirm the turn. */ }
        setVersion(value => value + 1);
      }
      setLive(undefined); setBusy(false); stream.current = null;
    }
  }

  function activate(item: Display) {
    const action = item.action;
    if (action.action !== "navigate") return;
    navigate(...navigateRoute(action));
    setDisplay(undefined);
    void client.recordPresentation(item.conversation, { tool: item.tool, turn: item.turn, client: newRequestId("display"), outcome: "presented" }).catch(() => {});
  }

  function close() {
    setOpen(false);
    (button.current?.getClientRects().length ? button.current : returnFocus.current)?.focus();
  }
  return <>
    <button type="button" className="dock-launcher" aria-label={t("Ask the assistant")} aria-expanded={open} ref={button} onClick={() => open ? close() : setOpen(true)}>
      <Icon name="assistant" />
    </button>
    {open && <aside className="rx-dock" aria-label={t("Assistant")}>
      <Group title={t("Assistant")} actions={<Button onClick={close}>{t("Close")}</Button>}>
        <div className="rx-dock-messages">
          <Read resource={history}>{page => page.messages.map(item =>
            <div className="rx-entry" key={item.id}><small>{t(item.role === "user" ? "You" : "Assistant")}</small><Markdown text={item.content} /></div>)}</Read>
          {live && <div className="rx-entry"><p>{live.question}</p><Markdown text={live.text} /></div>}
          {notice && <p role="status" className="rx-error">{notice}</p>}
          {receipt && <RouteLink section="personal" navigate={navigate}>{t("Personal")}</RouteLink>}
          {display?.action.action === "navigate" && <Button onClick={() => activate(display)}>{t("Take me there")}</Button>}
          {display?.action.action === "show" && display.action.panel.kind === "refs" &&
            display.action.panel.refs.map(ref => <RouteLink key={ref.id} section={ref.module} id={ref.id} navigate={navigate}>{ref.label ?? ref.id}</RouteLink>)}
        </div>
        <form className="rx-form" onSubmit={event => { event.preventDefault(); void send(); }}>
          <Field label={t("Message")}><textarea ref={text} rows={3} disabled={busy} value={draft} onChange={event => edit(event.target.value)} /></Field>
          {primary && <div className="rx-actions">
            <label className="rx-check"><input type="checkbox" checked={share} onChange={event => setShare(event.target.checked)} />{primary.label ?? t("Share current page")}</label>
            <Button aria-pressed={!!fixed} onClick={() => setFixed(previous => previous ? undefined : primary)}>{t(fixed ? "Unpin" : "Pin")}</Button>
          </div>}
          <div className="rx-actions">
            <Button primary type="submit" disabled={busy || !draft.trim()}>{t("Send")}</Button>
            <Voice field={text} service={speech} change={edit} />
            {busy && <Button onClick={() => stream.current?.abort()}>{t("Stop")}</Button>}
            {conversation && <Button onClick={() => navigate("assistant", conversation)}>{t("Open conversation")}</Button>}
          </div>
        </form>
      </Group>
    </aside>}
  </>;
}
