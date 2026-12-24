import {drafts} from "../drafts.ts";
import {speechKey,type Utterance,workLabel,quickPreview, type LiveAnswer,type ReplyChoice} from "./discussion-model.ts";
import { noteLinkTarget, renderMarkdown } from "../utils/markdown.ts";
import { ReadingShelf } from "./reading-shelf.tsx";
import { useMainQueue } from "../use-main-queue.ts";
import {useMaterials,InputReceipts} from "./input-progress.tsx";
import { createdProject, projectArrival } from "./project-arrival.ts";
import { KnowledgeOriginal, type MainInput, type WorkProject } from "@lumio/schema";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { MainChatRecovery } from "../main-chat-recovery.ts";
import type { ResourceRef } from "@lumio/schema";
import { X } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { lang, t } from "../i18n.ts";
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
  cue, unified, speech, workReply, onWorkOpen, onWorkDismiss,
  chatOpen, researching, unread, onArrival, deskName, replyTarget, clearReply, jobTarget, clearJob,
  autoExpand,
  onCue,
  onClearCue,
  onConversationReady,
  onLiveChange,
  onChatUpdated,
  onExpandChat,
  openDocument,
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
  unified?: boolean;
  speech?: Utterance;
  workReply?: import("@lumio/schema").WorkReply;
  onWorkOpen?(id:string, title:string):void;
  onWorkDismiss?(id:string):void;
  chatOpen: boolean;
  researching?:number;unread:number;onArrival(id:string):void;deskName:string;
  replyTarget?:ReplyChoice;clearReply():void;jobTarget?:string;clearJob():void;
  autoExpand: boolean;
  onCue(text: string): void;
  onClearCue(): void;
  onConversationReady(id: string): void;
  onLiveChange(live?: LiveAnswer): void;
  onChatUpdated(): void;
  onExpandChat(at?: string): void;
  openDocument(id: string): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onTopicUpdated(follow: boolean): void;
  onDeskPlace?(action: { desk?: string; slot: "primary" | "reference"; paper: PaperRef; note?: string }): void;
  onProjectCreated(project: WorkProject): boolean;
  onRefresh(): void;
}) {
  const { client } = session;
  const locationKey = JSON.stringify([deskId, focus?.id, reference?.id===focus?.id?undefined:reference?.id]);
  const currentLocation = useRef(locationKey);
  currentLocation.current = locationKey;
  type Pinned={key:string;label:string;focus:MainInput["focus"]};
  const [store]=useState(()=>drafts());
  const [saved]=useState(()=>store.read<{text:string;pin?:Pinned}>("discussion.draft"));
  const [input,setInput]=useState(saved?.text??"");
  const [pin,setPin]=useState<Pinned|undefined>(saved?.pin);
  const showing=useRef(chatOpen);
  showing.current=chatOpen;
  useEffect(()=>{
    if(input)store.write("discussion.draft",{text:input,pin});else store.remove("discussion.draft");
  },[input,pin,store]);
  useEffect(()=>{
    if(jobTarget){
      setInput(value=>t("Regarding run {0}: ",jobTarget)+value);
      clearJob();
    }
  },[jobTarget]);
  const materials=useMaterials(onCue);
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

  const queue=useMainQueue(session,ensureMain);
  const {pause}=queue;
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
          if(!running&&answer&&page.latest_turn){dismissed.current=true;onArrival(page.latest_turn.request_id)}
          if(!running&&page.latest_turn?.error)callbacks.current.onCue(page.latest_turn.error);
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
    const measure = () => {
      const rootBottom = root.getBoundingClientRect().bottom;
      const barTop = bar.getBoundingClientRect().top;
      root.style.setProperty("--pd-chat-foot", Math.max(0, Math.ceil(rootBottom - barTop + 8)) + "px");
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    observer.observe(root);
    const vv = window.visualViewport;
    window.addEventListener("resize", measure);
    vv?.addEventListener("resize", measure);
    vv?.addEventListener("scroll", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      vv?.removeEventListener("resize", measure);
      vv?.removeEventListener("scroll", measure);
      root.style.removeProperty("--pd-chat-foot");
    };
  }, [chatOpen]);

  const bubble = useRef<HTMLDivElement>(null);
  const reply = useRef("");
  const paired=useRef(false);
  const [more,setMore]=useState(false);
  const origin = useRef(locationKey);
  const dismissed = useRef(false);
  function preview(text: string) {
    // Bound work during streaming. The full answer is always in the discussion.
    const body=text.trim().slice(0,2000);
    reply.current = paired.current ? quickPreview(body) : body;
    setMore(paired.current && reply.current!==body);
    if(!dismissed.current && !showing.current && origin.current===currentLocation.current)onCue(reply.current);
  }
  const isReply = !!cue && cue === reply.current;
  useLayoutEffect(() => {
    if(chatOpen || origin.current!==locationKey) dismissed.current=true;
    if (!isReply) return;
    const box = bubble.current;
    if (chatOpen || origin.current!==locationKey) {
      dismissed.current = true;
      onClearCue();
    } else if (box && !paired.current && autoExpand && origin.current === locationKey && !dismissed.current &&
        box.scrollHeight > box.clientHeight + 1 && document.visibilityState === "visible" &&
        !document.activeElement?.closest(".pd-editor-host,[contenteditable=true],[role=dialog]")) {
      dismissed.current = true;
      onClearCue();
      onExpandChat();
    }
  }, [cue, isReply, chatOpen, autoExpand, locationKey, onClearCue, onExpandChat]);


  // A foreground reply stays put while being read. Let the single notification
  // slot pass to a later Lumio message, never displacing a warning or an edit.
  useEffect(() => {
    if (!speech || chatOpen || busy || !isReply) return;
    const timer = window.setTimeout(onClearCue, 12000);
    return () => window.clearTimeout(timer);
  }, [speech?.id, chatOpen, busy, isReply, cue]);

  const saving=useRef(false);
  const head=queue.head;
  useEffect(()=>{
    if(busy || streamRef.current || queue.paused || !head) return;
    if(head.status==="running"){recovery.current?.resume();return}
    if(head.status==="waiting" && head.uploaded.length===head.attachments) void run(head.input);
  },[busy,head,queue.paused]);

  function snapshot(){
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
    const scoped=supportsScene ? observeDesk(baseFocus, deskId, deskRevision(), reference) : withReference(baseFocus, reference);
    return scoped;
  }
  function currentPin(){return {key:locationKey,label:[deskName,focus?.label].filter(Boolean).join(" · "),focus:snapshot()}}
  async function send(event:FormEvent) {
    event.preventDefault();
    const message=input.trim()?input:(materials.files.length?t("Attachments submitted"):"");
    if(!message || saving.current) return;
    if(replyTarget?.route&&materials.files.length){onCue(t("Remove files or send as a new question."));return}
    if(message.length>50000){onCue(t("Keep this message under 50,001 characters."));return}
    if(materials.files.some(file=>!file.size||file.size>8388608)){
      onCue(t("Choose a nonempty file up to 8 MB."));
      return;
    }
    const request_id=newRequestId("chat");
    const scoped=pin&&pin.key!==locationKey?pin.focus:snapshot();
    saving.current=true;
    try {
      await queue.enqueue({request_id,message,focus:scoped,route:replyTarget?.route,reply_to:replyTarget?.target,sent:new Date().toISOString(),files:materials.files});
      setInput(current=>current===input?"":current);
      if(replyTarget)clearReply();
      setPin(undefined);
      materials.clear();
    } catch {
      onCue(t("Could not save locally. Your message is still in the input."));
    } finally {saving.current=false}
  }

  async function run(record:MainInput) {
    const {message,request_id,conversation,focus:scoped}=record;
    const sourceDesk=scoped?.scene?.desk??deskId;
    const sourceLocation=JSON.stringify([sourceDesk,scoped?.primary?.id,scoped?.scene?.right?.id]);
    const controller=new AbortController();
    queue.start(request_id);
    streamRef.current = controller;
    setBusy(true);
    origin.current = sourceLocation;
    dismissed.current = showing.current || sourceLocation!==currentLocation.current;
    paired.current=false;
    preview("正在思考…");
    onLiveChange({ input:record, text: "" });
    let acc = "";
    let terminal = false;
    let succeeded = false;
    let topicChanged = false;
    let project: WorkProject | undefined;
    let placed: string | undefined;
    let searched = false;
    let original = false;
    try {
      if (session.signal.aborted || controller.signal.aborted) return;
      recovery.current?.begin(request_id, controller);
      for await (const ev of client.assistantEvents(
        {
          request_id,
          conversation,
          message,
          ...(scoped && { focus: scoped }),
          ...(record.reply_to && {reply_to:record.reply_to}),
          workbench_receipts: true,
          keep_running: true,
        },
        controller.signal,
        true,
      )) {
        if (controller.signal.aborted) break;
        if (ev.type === "model_waiting" && ev.retry) {
          acc = "";
          onLiveChange({ input:record, text: "" });
          preview(t("Retrying model response…"));
        }
        if (!unified && ev.type==="model_waiting" && ev.parallel) paired.current=true;
        if (ev.type === "result") {
          succeeded = true;
          terminal = true;
          const last = ev.messages.findLast(m => m.role === "assistant" && m.content.trim());
          if (last) {
            if(showing.current||dismissed.current||origin.current!==currentLocation.current)onArrival(request_id);
            const hint = searched && !original ? "本轮有检索记录 · " : "";
            preview(hint + last.content);
          } else if (!dismissed.current && !showing.current && origin.current===currentLocation.current) onClearCue();
        } else if (ev.type === "tool" && ev.tool.status === "succeeded" && !ev.tool.private_read) {
          if (ev.tool.name === "web__search" || ev.tool.name === "knowledge__note__search") searched = true;
          if (ev.tool.name === "knowledge__original__show" && KnowledgeOriginal.safeParse(ev.tool.result).data?.body.trim()) original = true;
          if (ev.turn === ev.tool.turn && ev.tool.name === "topic__manage") topicChanged = true;
          if (ev.turn === ev.tool.turn) project = createdProject(ev.tool) ?? project;
        } else if (ev.type === "token") {
          acc += ev.delta;
          onLiveChange({ input:record, text: acc });
          preview(acc);
        } else if (ev.type === "notice") {
          onRefresh();
        } else if (ev.type === "error") {
          terminal = true;
          if(origin.current===currentLocation.current&&!showing.current)onCue(ev.error);else onArrival(request_id);
        } else if (ev.type === "ui") {
          const action = ev.action;
          const receipt = (outcome: "presented" | "deferred" | "stale") =>
            client.recordPresentation(conversation, {
              tool: ev.tool, turn: ev.turn, client: newRequestId("display"), outcome,
            }).catch(() => {});
          if (project && action.action === "navigate" && action.target?.id === project.id) {
            const choice = projectArrival(currentLocation.current !== sourceLocation,
              document.visibilityState !== "visible" || !document.hasFocus() ||
              !!document.activeElement?.closest(".pd-editor-host, .pd-title-input, [contenteditable=true], [role=dialog]"));
            if (choice !== "open") void receipt(choice);
            else if (!onProjectCreated(project)) void receipt("deferred");
            else void confirmPresentation(project.id, "primary", session.signal, undefined, 2000).then(receipt);
            project = undefined;
            continue;
          }
          const stale = action.action === "desk_place"
            ? !placementIsCurrent(sourceDesk, scoped?.primary?.id, placed, callbacks.current, action.desk)
            : currentLocation.current !== sourceLocation;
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
      if (!succeeded && !controller.signal.aborted) pause(true);
      queue.finish(request_id);
      materials.update();
      recovery.current?.finish(controller, terminal);
      onLiveChange(undefined);
      setBusy(false);
      streamRef.current = null;
      if (topicChanged) onTopicUpdated(currentLocation.current === sourceLocation && document.visibilityState === "visible");
      onChatUpdated();
    }
  }

  return (
    <div ref={wrap} className="pd-whisper-wrap">
      <div className="pd-whisper-context">
      {speech && !chatOpen && !cue && !busy && (
        <div role="status" data-speech={speech.id} className="flex w-full items-start gap-2 rounded-xl bg-[var(--pd-back)] px-3 py-2 text-[13px] shadow-[var(--pd-shadow-float)]">
          <div className="relative min-w-0 flex-1 text-left">
            <span className="block font-medium">Lumio</span>
            <div inert className="pd-markdown line-clamp-3 break-words"
              dangerouslySetInnerHTML={{__html:renderMarkdown(quickPreview(speech.content))}} />
            <button className="absolute inset-0" aria-label={t("New reply") + " · " + quickPreview(speech.content)}
              onClick={() => onExpandChat(speechKey(speech))} />
          </div>
          {speech.typst && speech.typst !== "pending" && (
            <button className="btn btn-small" onClick={() => {
              if (speech.typst && speech.typst !== "pending") openDocument(speech.typst.note);
            }}>{t("Open document")}</button>
          )}
          <button aria-label={lang()==="zh"?"收起新回复":"Dismiss new reply"} onClick={()=>onWorkDismiss?.(speechKey(speech))}><X size={15}/></button>
        </div>
      )}
      {workReply && !busy && !chatOpen && (
        <div role="status" className="flex w-full items-start gap-2 rounded-xl bg-[var(--pd-back)] px-3 py-2 text-[13px] shadow-[var(--pd-shadow-float)]">
          <button className="min-w-0 flex-1 text-left" onClick={()=>onWorkOpen?.(workReply.job,workReply.title)}>
            <span className="block truncate font-medium">{workLabel(workReply,lang()==="zh")} · {workReply.title}</span>
            <span className="line-clamp-3 break-words">{quickPreview(workReply.summary ?? "")}</span>
          </button>
          <button aria-label={lang()==="zh"?"收起任务回报":"Dismiss report"} onClick={()=>onWorkDismiss?.(workReply.job)}><X size={15}/></button>
        </div>
      )}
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
              const id = noteLinkTarget(link.dataset);
              if (id) onPullRef({kind:"note",id}, "助手对话");
              else onExpandChat();
            }}
            dangerouslySetInnerHTML={{__html:renderMarkdown(cue)}} />
            : <span className="min-w-0 flex-1 break-words">{cue}</span>}
          {isReply && more && <button type="button" className="shrink-0 text-xs underline" onClick={() => onExpandChat()}>{t("Full reply")}</button>}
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
        <div className="pd-whisper-viewport max-w-full rounded-full border border-[var(--pd-edge)] bg-[var(--pd-paper)]/78 backdrop-blur px-3 py-0.5 text-[11px] text-[var(--pd-ink-3)] truncate">
          视口感知 · 《{viewport.docTitle}》{viewport.excerpt.slice(0, 40)}{viewport.excerpt.length > 40 ? "…" : ""}
        </div>
      ) : null}

      <ReadingShelf session={session} desk={deskId} compact revision={busy} follow={job => setInput(text => "对后台精读 " + job + " 补充问题，请另做一次关联精读。" + text)} open={id=>onPullRef({kind:"note",id},"后台精读")}/>
      {!!queue.legacy.length && <button type="button" onClick={()=>void queue.restore()}>{t("Resume previous drafts")} · {queue.legacy.length}</button>}
      {!!(queue.queued.length || queue.unsent.length || queue.issue || (queue.paused && head)) && (
        <div role="status" className="max-w-full bg-[var(--pd-paper)] rounded-lg text-xs px-3 py-1 flex items-center gap-2">
          {!!queue.unsent.length && <span>{t("On device")} · {queue.unsent.length}</span>}
          {!!queue.queued.length && <details className="min-w-0 flex-1">
            <summary className="truncate cursor-pointer">{t("Saved, awaiting reply")} · {queue.queued.length} · {queue.queued[0]!.input.message}</summary>
            <ol className="max-h-44 overflow-y-auto">
              {queue.queued.map(item=><li key={item.request_id} className="flex gap-2 py-1">
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">#{item.seq} · {item.input.message}</span>
                {!!item.attachments && <span>{item.uploaded.length}/{item.attachments}</span>}
                <button type="button" onClick={()=>void queue.withdraw(item)}>{t("Withdraw")}</button>
              </li>)}
            </ol>
          </details>}
          {head && head.uploaded.length<head.attachments && <span>{t("Attachments")} {head.uploaded.length}/{head.attachments}</span>}
          {queue.issue && <span className="truncate" title={queue.issue}>{queue.issue}</span>}
          {(queue.issue || queue.paused) && <button type="button" className="shrink-0" onClick={queue.retry}>{t("Resume sending")}</button>}
          {queue.queued.length>0 && <button type="button" className="shrink-0" onClick={()=>void queue.withdraw(queue.queued.at(-1)!)}>{t("Withdraw last")}</button>}
        </div>
      )}
      <InputReceipts session={session} revision={materials.revision} busy={busy} open={id=>onPullRef({kind:id.startsWith("task_")?"task":"note",id},t("Recent inputs"))} chat={onExpandChat} notify={onCue}/>
      {materials.chips}
      {!!materials.files.length&&<span className="rounded-lg bg-[var(--pd-paper)] p-1 text-xs">{t("The assistant can read attached text, PDFs and images.")}</span>}
      {replyTarget&&<div className="pd-disc-target">
        <span>{replyTarget.route?.kind==="fast"?t("Steer fast reply"):replyTarget.route?.kind==="research"?t("Steer research"):replyTarget.route?t("Wait for result"):t("Replying to")} · {replyTarget.label.slice(0,70)}</span>
        <button type="button" aria-label={t("Clear reply target")} onClick={clearReply}>×</button>
      </div>}
      {pin&&pin.key!==locationKey&&<div className="pd-disc-target">
        <span>{t("Send with")} · {pin.label}</span>
        <button type="button" onClick={()=>setPin(currentPin())}>{t("Use current page")}</button>
      </div>}
      </div>
      <form onSubmit={e => void send(e)} className="pd-whisper-pill"
        onDragOver={e=>e.preventDefault()} onDrop={e=>{if(e.dataTransfer.files.length){e.preventDefault();if(client.supportsSharedInput?.())materials.attach(e.dataTransfer.files)}}}
        onPaste={e=>{if(client.supportsSharedInput?.()&&e.clipboardData.files.length)materials.attach(e.clipboardData.files)}}>
        {client.supportsSharedInput?.()&&materials.button}
        <input
          value={input}
          onChange={e => {
            const text=e.target.value;
            if(!text)setPin(undefined);else if(!input||!pin)setPin(currentPin());
            setInput(text)
          }}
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
          hidden={chatOpen}
          onClick={() => {
            void ensureMain().catch(() => {});
            onExpandChat();
          }}
          className="pd-whisper-disc-btn shrink-0 rounded-full bg-[var(--pd-back)] px-2.5 py-1 text-[11.5px] text-[var(--pd-ink-2)] hover:text-[var(--pd-ink)] transition-colors"
        >
          {researching ? <span className="pd-whisper-studying">{t("Studying")} {researching} · </span> : null}
          {t("Discussion")} {unread>0?<b className="pd-disc-count">{unread}</b>:"↗"}
        </button>
        {busy && (!!input.trim() || !!materials.files.length) && <button type="submit" className="text-xs shrink-0">排队</button>}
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
