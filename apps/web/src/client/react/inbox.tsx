import { useEffect, useRef, useState } from "react";
import type { Capture, CaptureCommand } from "@lumio/schema";
import { newRequestId } from "../commands.ts";
import { ago } from "../format.ts";
import { t } from "../i18n.ts";
import { captureInput, collectionCaptures, takeShare } from "../capture-input.ts";
import { safeExternalUrl } from "../utils/markdown.ts";
import { useDirty, useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, Icon, Markdown, Page, Read, RouteLink, useAction } from "./ui.tsx";

export function Inbox() {
  const { active, revision, session, route, refresh } = useWorkspace();
  const { client } = session;
  const [input, setInput] = useState("");
  const [localRevision, setLocalRevision] = useState(0);
  const list = useResource("captures", revision + localRevision, () => client.captures({ untriaged: false, limit: 100 }), active);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const action = useAction();
  const processing = !!list.data?.captures.some(item => item.state === "queued" || item.state === "extracting" || item.card === "pending");
  useDirty("inbox:save", !!input.trim() || action.busy);
  useEffect(() => {
    if (!active || !processing) return;
    const interval = window.setInterval(() => setLocalRevision(value => value + 1), 2500);
    return () => window.clearInterval(interval);
  }, [active, processing]);

  useEffect(() => {
    const share = takeShare();
    if (share) {
      const request = captureInput(share.url ?? share.text ?? "", "share", share.title);
      if (request) void action.run(() => client.capture(request), () => refresh(["notices"]));
    }
  }, [client, refresh]);
  useEffect(() => { if (active && route.intent === "capture") inputRef.current?.focus(); }, [active, route]);

  function save() {
    const command = captureInput(input, "web");
    if (!command) return;
    void action.run(() => client.capture(command), () => { setInput(""); refresh(["notices"]); });
  }

  return <Page title={t("Saved sources")}>
    <Group title={t("Save source")} icon="inbox"><form className="rx-form rx-capture" onSubmit={event => { event.preventDefault(); save(); }}>
      <Field label={t("Link or text to save")}><textarea ref={inputRef} value={input} rows={2} onChange={event => setInput(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); save(); }
        }} /></Field>
      <Button primary type="submit" disabled={action.busy || !input.trim()}><Icon name="plus" />{t("Save")}</Button>
      {action.alert}
    </form></Group>
    <Group title={t("Saved sources")} icon="inbox"><Read resource={list}>{value => {
      const captures = collectionCaptures(value.captures);
      return captures.length ? captures.map(item => <Source key={item.id} item={item} />) : <Empty>{t("No saved sources.")}</Empty>;
    }}</Read></Group>
  </Page>;
}

function Source({ item }: { item: Capture }) {
  const { session, active, navigate, refresh } = useWorkspace();
  const action = useAction();
  const [expanded, setExpanded] = useState(false);
  const [replacement, setReplacement] = useState("");
  const summary = useResource(expanded ? item.ai_note : undefined, item.revision, () => session.client.show(item.ai_note!), active);
  const url = safeExternalUrl(item.original_url ?? item.url ?? "");
  const caption = item.entity?.title ?? item.title ?? item.url ?? t("Saved source");

  function update(command: CaptureCommand["action"]) {
    void action.run(() => session.client.captureCommand(item.id, {
      request_id: newRequestId("inbox"), expected_revision: item.revision, action: command,
    }), () => { setReplacement(""); refresh(["notices"]); });
  }

  return <div className="rx-entry">
    {item.entity ? <RouteLink section="knowledge" id={item.entity.id ?? item.entity.path} navigate={navigate} icon="knowledge">{caption}</RouteLink> : <strong>{caption}</strong>}
    <p className="rx-note">{t(item.state === "failed" ? "Failed" : item.state === "ready" ? "Ready" : "Processing…")} · {ago(item.created)}</p>
    <div className="rx-actions">
      {url && <a href={url} target="_blank" rel="noopener noreferrer">{t("Open original link")}</a>}
      {item.ai_note && <Button onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>{t("AI card")}</Button>}
      <Button disabled={action.busy} onClick={() => {
        if (window.confirm(t("Delete") + "\n" + caption)) update({ op: "triage", triage: "discard" });
      }}>{t("Delete")}</Button>
    </div>
    {item.error && <p className="rx-error" role="alert">{item.error.message}</p>}
    {expanded && <Read resource={summary}>{note => <Markdown text={note.body} openNote={ref => navigate("knowledge", ref)} />}</Read>}
    {item.state === "failed" && <form className="rx-form" onSubmit={event => {
      event.preventDefault();
      if (replacement.trim() || item.error?.code !== "blocked") update({ op: "retry", ...(replacement.trim() && { content: { format: "text", body: replacement.trim() } }) });
    }}>
      <Field label={t("Paste the text instead")}><textarea value={replacement} onChange={event => setReplacement(event.target.value)} rows={3} /></Field>
      <Button type="submit" disabled={action.busy || item.error?.code === "blocked" && !replacement.trim()}>{t("Retry")}</Button>
    </form>}
    {action.alert}
  </div>;
}
