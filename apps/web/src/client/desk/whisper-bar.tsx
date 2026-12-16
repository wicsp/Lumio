import { renderMarkdown } from "../utils/markdown.ts";
import { ReadingShelf } from "./reading-shelf.tsx";
import { drafts } from "../drafts.ts";
import {useMaterials,InputReceipts} from "./input-progress.tsx";
import { createdProject, projectArrival } from "./project-arrival.ts";
import { KnowledgeOriginal, type FocusSnapshot, type WorkProject } from "@lumio/schema";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { MainChatRecovery } from "../main-chat-recovery.ts";
import type { ResourceRef } from "@lumio/schema";
import { X } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { t } from "../i18n.ts";
import { buildFocus } from "../workbench-assist.ts";
import {
  activeSelectionText,
  type SelectionGranularity,
  type SnappedSelection,
  type ViewportExcerpt,
} from "./fuzzy-selection.ts";
import { confirmPresentation, observeDesk, placementIsCurrent, withReference } from "./paper-context.ts";
import type { PaperRef } from "./state.ts";

export function WhisperBar({
  session,
  focus,
  deskId,
  deskRevision,
  reference,
  selection,
  viewport,
  onChangeGranularity,
  onClearSelection,
  cue,
  chatOpen,
  autoExpand,
  onCue,
  onClearCue,
  onConversationReady,
  onLiveChange,
  onChatUpdated,
  onExpandChat,
  onPullRef,
  onDeskPlace,
  onTopicUpdated,
  onProjectCreated,
  onRefresh,
}: {
  session: Session;
  focus?: ResourceRef;
  deskId: string;
  deskRevision(): number;
  reference?: PaperRef;
  selection?: SnappedSelection;
  viewport?: ViewportExcerpt;
  onChangeGranularity?(g: SelectionGranularity): void;
  onClearSelection?(): void;
  cue: string;
  chatOpen: boolean;
  autoExpand: boolean;
  onCue(text: string): void;
  onClearCue(): void;
  onConversationReady(id: string): void;
  onLiveChange(live?: { question: string; text: string }): void;
  onChatUpdated(): void;
  onExpandChat(): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onTopicUpdated(follow: boolean): void;
  onDeskPlace?(action: { desk?: string; slot: "primary" | "reference"; paper: PaperRef; note?: string }): void;
  onProjectCreated(project: WorkProject): boolean;
  onRefresh(): void;
}) {
  const { client } = session;
  const locationKey = JSON.stringify([deskId, focus?.id]);
  const currentLocation = useRef(locationKey);
  currentLocation.current = locationKey;
  const [input, setInput] = useState("");
  const materials=useMaterials(session,onCue);
  type Retry={message:string;request_id:string;focus?:FocusSnapshot;conversation?:string;running?:true};
  const queueKey = "main-input-queue";
  const [queue, setQueue] = useState<Retry[]>(() => drafts().read<Retry[]>(queueKey) ?? []);
  const [paused, pause] = useState(queue.length > 0);
  useEffect(() => {
    if (queue.length) drafts().write(queueKey,queue);
    else drafts().remove(queueKey);
  }, [queue]);
  const [failed,setFailed]=useState<Retry>();
  const [busy, setBusy] = useState(false);
  const streamRef = useRef<AbortController | null>(null);
  const mainReq = useRef<Promise<string> | undefined>(undefined);

  const ensureMain = useCallback(() => {
    return (mainReq.current ??= client.assistantMain(newRequestId("main")).then(
      value => {
        onConversationReady(value.conversation);
        return value.conversation;
      },
      cause => {
        mainReq.current = undefined;
        throw cause;
      },
    ));
  }, [client, onConversationReady]);

  const recovery = useRef<MainChatRecovery | undefined>(undefined);
  const current = { onChatUpdated, onCue, onLiveChange, onDeskPlace, desk: deskId, primary: focus?.id };
  const callbacks = useRef(current);
  callbacks.current = current;
  useEffect(() => {
    let disposed = false;
    const connect = () => {
      if (disposed || recovery.current) return;
      void ensureMain().then(conversation => {
        if (disposed || recovery.current) return;
        recovery.current = new MainChatRecovery(client, conversation, (page, recovered) => {
          callbacks.current.onChatUpdated();
          if (!recovered) return;
          const running = page.latest_turn?.status === "running";
          if (!running && page.latest_turn?.status !== "done") pause(true);
          setBusy(running);
          callbacks.current.onLiveChange(undefined);
          const last = page.messages.at(-1);
          const answer = last?.role === "assistant" ? last.content : "";
          callbacks.current.onCue(running ? t("Still working") : page.latest_turn?.error ?? preview(answer));
        }, error => callbacks.current.onCue(errorText(error)));
        recovery.current.resume();
      }).catch(() => { /* Retry on reconnect or next send. */ });
    };
    connect();
    window.addEventListener("online", connect);
    return () => {
      disposed = true;
      window.removeEventListener("online", connect);
      recovery.current?.close();
      recovery.current = undefined;
      streamRef.current?.abort();
    };
  }, [client, ensureMain]);

  const wrap = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = wrap.current;
    const root = bar?.closest<HTMLElement>(".pd-root");
    if (!chatOpen || !bar || !root) return;
    const measure = () => root.style.setProperty("--pd-chat-foot", Math.ceil(window.innerHeight - bar.getBoundingClientRect().top + 8) + "px");
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--pd-chat-foot");
    };
  }, [chatOpen]);

  const bubble = useRef<HTMLDivElement>(null);
  const reply = useRef("");
  const origin = useRef(locationKey);
  const dismissed = useRef(false);
  function preview(text: string) {
    // Bound work during streaming. The full answer is always in the discussion.
    reply.current = text.trim().slice(0, 2000);
    return dismissed.current ? "" : reply.current;
  }
  const isReply = !!cue && cue === reply.current;
  useLayoutEffect(() => {
    if (!isReply) return;
    const box = bubble.current;
    if (chatOpen) {
      dismissed.current = true;
      onClearCue();
    } else if (box && autoExpand && origin.current === locationKey && !dismissed.current &&
        box.scrollHeight > box.clientHeight + 1 && document.visibilityState === "visible" &&
        !document.activeElement?.closest(".pd-editor-host,[contenteditable=true],[role=dialog]")) {
      dismissed.current = true;
      onClearCue();
      onExpandChat();
    }
  }, [cue, isReply, chatOpen, autoExpand, locationKey, onClearCue, onExpandChat]);


  useEffect(() => {
    if (busy || streamRef.current || paused || failed || !queue.length) return;
    const next = queue[0]!;
    void send(undefined, next, true);
  }, [busy, queue, paused, failed]);

  async function send(event?: FormEvent,retry?:Retry, queued=false) {
    event?.preventDefault();
    const message = retry?.message ?? (input.trim() || (materials.files.length?t("Attachments submitted"):""));
    if (!message || retry && (busy || streamRef.current)) return;
    const enqueue = !retry && (busy || !!streamRef.current || queue.length > 0);
    if (enqueue && (materials.files.length || queue.length >= 10)) {
      onCue(materials.files.length ? "附件请等当前回复结束再发送" : "最多排队 10 条消息");
      return;
    }
    if(!retry)setInput("");
    const controller = new AbortController();
    const request_id = retry?.request_id??newRequestId("chat");
    const section = focus?.module === "knowledge" ? "knowledge" : focus?.module === "work" ? "work" : "overview";
    const supportsScene = session.client.supportsDeskScene?.();
    const selectionText = selection
      ? activeSelectionText(selection)
      : !supportsScene && viewport?.excerpt
        ? `[视口可见段落] ${viewport.excerpt}`
        : undefined;
    const baseFocus = focus
      ? buildFocus({
          section,
          id: focus.id,
          label: focus.label,
          revision: focus.revision,
          selection: selectionText,
        })
      : undefined;
    const scoped = retry?retry.focus:supportsScene ? observeDesk(baseFocus, deskId, deskRevision(), reference) : withReference(baseFocus, reference);

    if (enqueue) {
      setQueue(items => [...items, { request_id, message, focus: scoped }]);
      if (busy && !queue.length && !failed) pause(false);
      return;
    }
    streamRef.current = controller;
    setBusy(true);
    origin.current = locationKey;
    dismissed.current = chatOpen;
    onCue(preview("正在思考…"));
    onLiveChange({ question: message, text: "" });
    let acc = "";
    let terminal = false;
    let succeeded = false;
    let topicChanged = false;
    let project: WorkProject | undefined;
    let placed: string | undefined;
    let searched = false;
    let original = false;
    const record:Retry=retry??{request_id,message,focus:scoped};
    const firstSend = !retry || (queued && !retry.conversation);

    try {
      if(!retry)await materials.submit(request_id);
      const conversation = record.conversation??await ensureMain();
      if(!record.conversation){record.conversation=conversation;record.running=recovery.current?true:undefined}
      if (session.signal.aborted || controller.signal.aborted) return;
      recovery.current?.begin(request_id, controller);
      for await (const ev of client.assistantEvents(
        {
          request_id,
          conversation,
          message,
          ...(scoped && { focus: scoped }),
          workbench_receipts: true,
          ...(record.running && { keep_running: true as const }),
        },
        controller.signal,
        true,
      )) {
        if (controller.signal.aborted) break;
        if (ev.type === "result") {
          succeeded = true;
          terminal = true;
          const last = ev.messages.findLast(m => m.role === "assistant" && m.content.trim());
          if (last) {
            const hint = searched && !original ? "本轮有检索记录 · " : "";
            onCue(preview(hint + last.content));
          }
        } else if (ev.type === "tool" && ev.tool.status === "succeeded" && !ev.tool.private_read) {
          if (ev.tool.name === "web__search" || ev.tool.name === "knowledge__note__search") searched = true;
          if (ev.tool.name === "knowledge__original__show" && KnowledgeOriginal.safeParse(ev.tool.result).data?.body.trim()) original = true;
          if (firstSend && ev.turn === ev.tool.turn && ev.tool.name === "topic__manage") topicChanged = true;
          if (firstSend && ev.turn === ev.tool.turn) project = createdProject(ev.tool) ?? project;
        } else if (ev.type === "token") {
          acc += ev.delta;
          onLiveChange({ question: message, text: acc });
          onCue(preview(acc));
        } else if (ev.type === "notice") {
          onRefresh();
        } else if (ev.type === "error") {
          terminal = true;
          onCue(ev.error);
        } else if (ev.type === "ui") {
          const action = ev.action;
          const receipt = (outcome: "presented" | "deferred" | "stale") =>
            client.recordPresentation(conversation, {
              tool: ev.tool, turn: ev.turn, client: newRequestId("display"), outcome,
            }).catch(() => {});
          if (project && action.action === "navigate" && action.target?.id === project.id) {
            const choice = projectArrival(currentLocation.current !== locationKey,
              document.visibilityState !== "visible" || !document.hasFocus() ||
              !!document.activeElement?.closest(".pd-editor-host, .pd-title-input, [contenteditable=true], [role=dialog]"));
            if (choice !== "open") void receipt(choice);
            else if (!onProjectCreated(project)) void receipt("deferred");
            else void confirmPresentation(project.id, "primary", session.signal, undefined, 2000).then(receipt);
            project = undefined;
            continue;
          }
          const stale = action.action === "desk_place"
            ? !placementIsCurrent(deskId, focus?.id, placed, callbacks.current, action.desk)
            : currentLocation.current !== locationKey;
          if (stale) {
            void receipt("stale");
            continue;
          }
          if (action.action === "desk_annotate") {
            onRefresh();
            void confirmPresentation(action.doc.id, "annotation", session.signal, action.body).then(receipt);
            continue;
          }
          if (document.visibilityState !== "visible" || document.activeElement?.closest(".pd-editor-host, .pd-title-input")) {
            void receipt("deferred");
            continue;
          }
          const target = action.action === "navigate" || action.action === "desk_place" ? action.target
            : action.action === "show" && action.panel.kind === "refs" ? action.panel.refs[0] : undefined;
          const paper: PaperRef | undefined = target?.module === "knowledge"
            ? { kind: "note", id: target.id, title: target.label }
            : target?.module === "work" && target.id.startsWith("task_")
              ? { kind: "task", id: target.id, title: target.label }
              : target?.module === "work" && target.id.startsWith("prj_")
                ? { kind: "home", id: target.id, title: target.label } : undefined;
          if (!paper) {
            void receipt("deferred");
            continue;
          }
          const slot = action.action === "desk_place" ? action.slot : "reference";
          if (action.action === "desk_place" && callbacks.current.onDeskPlace) {
            if (slot === "primary") placed = paper.id;
            callbacks.current.onDeskPlace({ desk: action.desk, slot, paper, note: action.note });
          } else onPullRef(paper, "助手建议");
          void confirmPresentation(paper.id, slot, session.signal).then(receipt);
        }
      }
    } catch (cause) {
      if (!session.signal.aborted && !controller.signal.aborted) {
        onCue(errorText(cause));
      }
    } finally {
      if (!succeeded) pause(true);
      if ((queued || retry) && terminal) setQueue(items => items.filter(q => q.request_id !== request_id));
      if(!terminal&&!controller.signal.aborted&&!session.signal.aborted)setFailed(record);
      else if(retry)setFailed(undefined);
      materials.update();
      recovery.current?.finish(controller, terminal);
      onLiveChange(undefined);
      setBusy(false);
      streamRef.current = null;
      if (topicChanged) onTopicUpdated(currentLocation.current === locationKey && document.visibilityState === "visible");
      onChatUpdated();
    }
  }

  return (
    <div ref={wrap} className="pd-whisper-wrap">
      {cue && !(chatOpen && isReply) && (
        <div
          role="status"
          className="w-full rounded-[13px] px-3.5 py-2.5 text-[13px] leading-relaxed shadow-[var(--pd-shadow-float)] flex items-start gap-2.5"
          style={{ background: "rgba(30, 28, 25, 0.91)", color: "#f6f4ef", backdropFilter: "blur(14px)" }}
        >
          <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[#9ec5f0]" />
          {isReply ? <div ref={bubble} className="pd-markdown pd-chat-preview min-w-0 flex-1"
            onClick={event => {
              const link = (event.target as Element).closest<HTMLElement>("[data-note],[data-resource]");
              if (!link) return;
              event.preventDefault();
              if (link.dataset.note) onPullRef({kind:"note",id:link.dataset.note}, "助手对话");
              else onExpandChat();
            }}
            dangerouslySetInnerHTML={{__html:renderMarkdown(cue)}} />
            : <span className="min-w-0 flex-1 break-words">{cue}</span>}
          <button
            type="button"
            onClick={() => { if (isReply) dismissed.current = true; onClearCue(); }}
            className="shrink-0 px-1.5 py-0.5 text-xs text-white/60 hover:text-white"
          >
            收起
          </button>
        </div>
      )}

      {selection ? (
        <div className="w-full rounded-xl border border-[var(--pd-accent)]/35 bg-[var(--pd-paper)]/95 backdrop-blur px-3 py-1.5 shadow-sm flex items-center justify-between gap-2 text-[12px]">
          <div className="min-w-0 flex-1 truncate text-[var(--pd-ink-2)]">
            <span className="font-semibold text-[var(--pd-accent)] mr-1.5">已划线</span>
            <span>「{activeSelectionText(selection).slice(0, 56)}{activeSelectionText(selection).length > 56 ? "…" : ""}」</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {(["raw", "sentence", "paragraph"] as const).map(g => (
              <button
                key={g}
                type="button"
                onClick={() => onChangeGranularity?.(g)}
                className={`rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                  selection.granularity === g
                    ? "bg-[var(--pd-ink)] text-[var(--pd-paper)] font-medium"
                    : "text-[var(--pd-ink-3)] hover:bg-[var(--pd-back)] hover:text-[var(--pd-ink)]"
                }`}
              >
                {g === "raw" ? "词" : g === "sentence" ? "句" : "段"}
              </button>
            ))}
            <button
              type="button"
              onClick={onClearSelection}
              aria-label="清除划线"
              className="ml-0.5 rounded p-0.5 text-[var(--pd-ink-3)] hover:text-[var(--pd-ink)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      ) : viewport ? (
        <div className="max-w-full rounded-full border border-[var(--pd-edge)] bg-[var(--pd-paper)]/78 backdrop-blur px-3 py-0.5 text-[11px] text-[var(--pd-ink-3)] truncate">
          视口感知 · 《{viewport.docTitle}》{viewport.excerpt.slice(0, 40)}{viewport.excerpt.length > 40 ? "…" : ""}
        </div>
      ) : null}

      <ReadingShelf session={session} desk={deskId} compact revision={busy} follow={job => setInput(text => "对后台精读 " + job + " 补充问题，请另做一次关联精读。" + text)} open={id=>onPullRef({kind:"note",id},"后台精读")}/>
      {!!queue.length && <div className="max-w-full bg-[var(--pd-paper)] rounded-lg text-xs px-3 py-1 flex gap-2">
        <span className="truncate">排队 {queue.length} · {queue[0]!.message}</span>
        {paused && !busy && <button type="button" className="shrink-0" onClick={()=>{setFailed(undefined);pause(false)}}>继续发送</button>}
        {(!busy || queue[0]?.request_id !== recovery.current?.requestId || queue.length > 1) && <button type="button" className="shrink-0" onClick={()=>setQueue(q=>q.slice(0,-1))}>撤回末条</button>}
      </div>}
      <InputReceipts session={session} revision={materials.revision} busy={busy} open={id=>onPullRef({kind:id.startsWith("task_")?"task":"note",id},t("Recent inputs"))} chat={onExpandChat} notify={onCue}/>
      {materials.chips}
      {!!materials.files.length&&<span className="rounded-lg bg-[var(--pd-paper)] p-1 text-xs">{t("Text files enter shared knowledge. PDF and image files are stored privately.")}</span>}
      {failed&&!busy&&<button type="button" className="text-xs rounded-md bg-[var(--pd-paper)] p-1" onClick={e=>void send(e,failed)}>{t("Retry this message")} · {failed.message.slice(0,38)}</button>}
      <form onSubmit={e => void send(e)} className="pd-whisper-pill"
        onDragOver={e=>e.preventDefault()} onDrop={e=>{if(e.dataTransfer.files.length){e.preventDefault();if(!busy&&client.supportsSharedInput?.())materials.attach(e.dataTransfer.files)}}}
        onPaste={e=>{if(!busy&&client.supportsSharedInput?.()&&e.clipboardData.files.length)materials.attach(e.clipboardData.files)}}>
        {!busy&&client.supportsSharedInput?.()&&materials.button}
        <input
          value={input}
          onChange={e => setInput(e.target.value)}
          placeholder={busy ? "继续输入，回车排到下一轮…" :
            selection
              ? "对着这段划线直接开口或输入想法…"
              : focus?.label
                ? `对着《${focus.label}》开口…`
                : "像面对面一样对助手说一句…"
          }
          className="pd-whisper-input"
        />
        <button
          type="button"
          onClick={() => {
            void ensureMain().catch(() => {});
            onExpandChat();
          }}
          className="shrink-0 rounded-full bg-[var(--pd-back)] px-2.5 py-1 text-[11.5px] text-[var(--pd-ink-2)] hover:text-[var(--pd-ink)] transition-colors"
        >
          长讨论 ↗
        </button>
        {busy && !!input.trim() && <button type="submit" className="text-xs shrink-0">排队</button>}
        {busy ? (
          <button
            type="button"
            onClick={() => recovery.current ? void recovery.current.stop() : streamRef.current?.abort()}
            className="shrink-0 rounded-full bg-[var(--pd-crimson)] px-3.5 py-1.5 text-xs font-medium text-white"
          >
            {t("Stop")}
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()&&!materials.files.length}
            className="shrink-0 rounded-full bg-[var(--pd-ink)] px-3.5 py-1.5 text-xs font-medium text-[var(--pd-paper)] disabled:opacity-40 transition-opacity"
          >
            开口
          </button>
        )}
      </form>
    </div>
  );
}
