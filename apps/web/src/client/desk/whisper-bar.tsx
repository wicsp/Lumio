import { replyFailure } from "./reply-failure.ts";
import { drafts } from "../drafts.ts";
import { speechKey, type Utterance, workLabel, quickPreview, type LiveAnswer, type ReplyChoice } from "./discussion-model.ts";
import { noteLinkTarget, renderMarkdown } from "../utils/markdown.ts";
import { useMainQueue } from "../use-main-queue.ts";
import { useMaterials } from "./input-progress.tsx";
import { createdProject, projectArrival } from "./project-arrival.ts";
import { KnowledgeOriginal, type MainInput, type WorkProject } from "@lumio/schema";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { MainChatRecovery, streamInterrupted, type RecoveryState } from "../main-chat-recovery.ts";
import type { ResourceRef } from "@lumio/schema";
import { ArrowUp, ArrowUpRight, Check, ChevronDown, Crosshair, MessageCircle, Pin, Square, X } from "lucide-react";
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

export interface ComposerTargetOption {
  id: string;
  label: string;
  side?: "left" | "right";
  isReference?: boolean;
  focus?: ResourceRef;
  related?: PaperRef;
}

function fitDraft(field: HTMLTextAreaElement) {
  if (!CSS.supports("field-sizing", "content")) {
    field.style.height = "auto";
    if (field.value) field.style.height = field.scrollHeight + "px";
  }
  // A shrinking visual viewport can hide the last line without a keystroke.
  // Leave middle edits and ranges to the browser's native caret scrolling.
  if (field === document.activeElement && field.selectionStart === field.value.length) {
    field.scrollTop = field.scrollHeight;
  }
}

export function WhisperBar({
  session,
  focus,
  deskId,
  deskRevision,
  reference,
  targetOptions,
  onFocusTarget,
  selection,
  viewport,
  onChangeGranularity,
  onClearSelection,
  cue,
  unified,
  speech,
  workReply,
  onWorkOpen,
  onWorkDismiss,
  chatOpen,
  researching,
  unread,
  onArrival,
  deskName,
  replyTarget,
  clearReply,
  draftPrefix,
  clearPrefix,
  autoExpand,
  openSettings,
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
  targetOptions?: readonly ComposerTargetOption[];
  onFocusTarget?(id: string): void;
  selection?: SnappedSelection;
  viewport?: ViewportExcerpt;
  onChangeGranularity?(g: SelectionGranularity): void;
  onClearSelection?(): void;
  cue: string;
  unified?: boolean;
  speech?: Utterance;
  workReply?: import("@lumio/schema").WorkReply;
  onWorkOpen?(id: string, title: string): void;
  onWorkDismiss?(id: string): void;
  chatOpen: boolean;
  researching?: number;
  unread: number;
  onArrival(id: string): void;
  deskName: string;
  replyTarget?: ReplyChoice;
  clearReply(): void;
  draftPrefix?: string;
  clearPrefix(): void;
  autoExpand: boolean;
  openSettings(): void;
  onCue(text: string): void;
  onClearCue(expected?: string): void;
  onConversationReady(id: string): void;
  onLiveChange(live?: LiveAnswer): void;
  onChatUpdated(notesChanged?: boolean): void;
  onExpandChat(at?: string): void;
  openDocument(id: string): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onTopicUpdated(follow: boolean): void;
  onDeskPlace?(action: { desk?: string; slot: "primary" | "reference"; paper: PaperRef; note?: string }): void;
  onProjectCreated(project: WorkProject): boolean;
  onRefresh(): void;
}) {
  const { client } = session;
  const [deskScopeOnly, setDeskScopeOnly] = useState(false);
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const targetMenuRef = useRef<HTMLDivElement>(null);

  const effectiveFocus = deskScopeOnly ? undefined : focus;
  const effectiveRelated = deskScopeOnly ? undefined : reference;
  const locationKey = JSON.stringify([
    deskId,
    effectiveFocus?.id ?? (deskScopeOnly ? "__desk__" : undefined),
    effectiveRelated?.id === effectiveFocus?.id ? undefined : effectiveRelated?.id,
  ]);
  const currentLocation = useRef(locationKey);
  currentLocation.current = locationKey;
  type Pinned = { key: string; label: string; focus: MainInput["focus"] };
  const [store] = useState(() => drafts());
  const [saved] = useState(() => store.read<{ text: string; pin?: Pinned }>("discussion.draft"));
  const [input, setInput] = useState(saved?.text ?? "");
  const [pin, setPin] = useState<Pinned | undefined>(saved?.pin);
  const showing = useRef(chatOpen);
  showing.current = chatOpen;

  useEffect(() => {
    setDeskScopeOnly(false);
  }, [deskId, focus?.id]);

  useEffect(() => {
    if (!targetMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!targetMenuRef.current?.contains(e.target as Node)) setTargetMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setTargetMenuOpen(false);
      targetMenuRef.current?.querySelector("button")?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [targetMenuOpen]);

  useEffect(() => {
    if (input) store.write("discussion.draft", { text: input, pin });
    else store.remove("discussion.draft");
  }, [input, pin, store]);

  useEffect(() => {
    if (draftPrefix) {
      setInput(value => draftPrefix + value);
      clearPrefix();
    }
  }, [draftPrefix]);

  const materials = useMaterials(onCue);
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

  const queue = useMainQueue(session, ensureMain);
  const { pause } = queue;
  const [reviewCue, setReviewCue] = useState<string>();
  const recovery = useRef<MainChatRecovery | undefined>(undefined);
  const [reconciling, reconcile] = useState<{ id: string; state: RecoveryState | "running" | "unknown" }>();
  const [connected, setConnected] = useState(false);
  const current = { onChatUpdated, onCue, onClearCue, onArrival, onLiveChange, onDeskPlace, desk: deskId, primary: focus?.id };
  const callbacks = useRef(current);
  callbacks.current = current;

  useEffect(() => {
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (disposed || recovery.current) return;
      void ensureMain().then(conversation => {
        if (disposed || recovery.current) return;
        recovery.current = new MainChatRecovery(
          client,
          conversation,
          (_page, recovered, target) => {
            const ui = callbacks.current;
            ui.onChatUpdated();
            if (!recovered || !target) return;
            lastStream.current = target.request_id;
            const running = target.status === "running";
            const issue = replyFailure(target.error, target.status === "unknown");
            const state = running ? "running" : target.status === "unknown" ? "unknown" : undefined;
            reconcile(state && { id: target.request_id, state });
            if (!running) pause(target.status !== "done" && !issue.resumable);
            setBusy(running);
            ui.onLiveChange(undefined);
            if (reply.current) ui.onClearCue(reply.current);
            if (target.status === "done") {
              dismissed.current = true;
              ui.onArrival(target.request_id);
            } else if (!state) {
              setReviewCue(issue.review ? issue.text : undefined);
              ui.onCue(issue.text);
            }
          },
          () => callbacks.current.onCue(lang() === "zh" ? "停止请求未确认，请查看讨论中的进度。" : "Stop not confirmed. Check the discussion."),
          (state, id) => {
            const ui = callbacks.current;
            if (reply.current) ui.onClearCue(reply.current);
            reconcile(state === "withdrawn" ? undefined : { state, id });
            if (state === "withdrawn") {
              setBusy(false);
              pause(false);
            }
          },
        );
        setConnected(true);
        if (recovery.current.requestId) reconcile({state:"checking", id:recovery.current.requestId});
        recovery.current.resume();
      }).catch(() => {
        if (!disposed) {
          clearTimeout(retry);
          retry = setTimeout(connect, 4000);
        }
      });
    };
    connect();
    window.addEventListener("online", connect);
    return () => {
      disposed = true;
      clearTimeout(retry);
      window.removeEventListener("online", connect);
      recovery.current?.close();
      recovery.current = undefined;
      streamRef.current?.abort();
    };
  }, [client, ensureMain]);

  useEffect(() => {
    if (!chatOpen || !connected) return;
    const timer = window.setInterval(() => {
      void recovery.current?.checkLatest(() => showing.current && !streamRef.current);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [chatOpen, connected]);

  const editor = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (editor.current) fitDraft(editor.current);
  }, [input]);
  useLayoutEffect(() => {
    const field = editor.current!;
    const observer = new ResizeObserver(() => fitDraft(field));
    observer.observe(field);
    return () => observer.disconnect();
  }, []);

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
  const paired = useRef(false);
  const [more, setMore] = useState(false);
  const origin = useRef(locationKey);
  const dismissed = useRef(false);

  function preview(text: string) {
    const body = text.trim().slice(0, 2000);
    reply.current = paired.current ? quickPreview(body) : body;
    setMore(paired.current && reply.current !== body);
    if (!dismissed.current && !showing.current && origin.current === currentLocation.current) onCue(reply.current);
  }

  const isReply = !!cue && cue === reply.current;
  useLayoutEffect(() => {
    if (chatOpen || origin.current !== locationKey) dismissed.current = true;
    if (!isReply) return;
    const box = bubble.current;
    if (chatOpen || origin.current !== locationKey) {
      dismissed.current = true;
      onClearCue();
    } else if (
      box &&
      !paired.current &&
      autoExpand &&
      origin.current === locationKey &&
      !dismissed.current &&
      box.scrollHeight > box.clientHeight + 1 &&
      document.visibilityState === "visible" &&
      !document.activeElement?.closest(".pd-editor-host,[contenteditable=true],[role=dialog]")
    ) {
      dismissed.current = true;
      onClearCue();
      onExpandChat();
    }
  }, [cue, isReply, chatOpen, autoExpand, locationKey, onClearCue, onExpandChat]);

  useEffect(() => {
    if (!speech || chatOpen || busy || !isReply) return;
    const timer = window.setTimeout(() => onClearCue(cue), 12000);
    return () => window.clearTimeout(timer);
  }, [speech?.id, chatOpen, busy, isReply, cue]);

  const saving = useRef(false);
  const head = queue.head;
  const lastStream = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!connected || busy || streamRef.current || queue.paused || !head || !recovery.current || recovery.current.requestId) return;
    if (head.status === "running" || head.request_id === lastStream.current) {
      recovery.current?.resume();
      return;
    }
    if (head.status === "waiting" && head.uploaded.length === head.attachments) void run(head.input);
  }, [connected, busy, head, queue.paused, reconciling]);

  function buildSnapshotFor(targetFocus: ResourceRef | undefined, targetRelated: PaperRef | undefined, useActiveSelection: boolean) {
    const section = targetFocus?.module === "knowledge" ? "knowledge" : targetFocus?.module === "work" ? "work" : "overview";
    const supportsScene = session.client.supportsDeskScene?.();
    const sel = useActiveSelection ? selection : undefined;
    const vp = useActiveSelection ? viewport : undefined;
    const selectionText = sel
      ? activeSelectionText(sel)
      : !supportsScene && vp?.excerpt
        ? `[视口可见段落] ${vp.excerpt}`
        : undefined;
    const baseFocus = targetFocus
      ? buildFocus({
          section,
          id: targetFocus.id,
          label: targetFocus.label,
          revision: targetFocus.revision,
          selection: selectionText,
        })
      : undefined;
    return supportsScene
      ? observeDesk(baseFocus, deskId, deskRevision(), targetRelated)
      : withReference(baseFocus, targetRelated);
  }

  function snapshot() {
    return buildSnapshotFor(effectiveFocus, effectiveRelated, !deskScopeOnly);
  }

  function currentPin(): Pinned {
    const label = effectiveFocus?.label ? [deskName, effectiveFocus.label].join(" · ") : deskName;
    return { key: locationKey, label, focus: snapshot() };
  }

  function chooseTarget(opt: ComposerTargetOption) {
    setTargetMenuOpen(false);
    const hasDraft = input.trim().length > 0;
    const isDeskOpt = opt.id === "desk";
    const optKey = JSON.stringify([
      deskId,
      isDeskOpt ? "__desk__" : opt.focus?.id,
      opt.related?.id === opt.focus?.id ? undefined : opt.related?.id,
    ]);
    if (hasDraft) {
      const optLabel = isDeskOpt ? deskName : [deskName, opt.label].join(" · ");
      setPin({
        key: optKey,
        label: optLabel,
        focus: buildSnapshotFor(opt.focus, opt.related, !isDeskOpt && opt.focus?.id === focus?.id),
      });
      return;
    }
    if (isDeskOpt) {
      setDeskScopeOnly(true);
    } else {
      setDeskScopeOnly(false);
      onFocusTarget?.(opt.id);
    }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const message = input.trim() ? input : materials.files.length ? t("Attachments submitted") : "";
    if (!message || saving.current) return;
    if (replyTarget?.route && materials.files.length) {
      onCue(t("Remove files or send as a new question."));
      return;
    }
    if (message.length > 50000) {
      onCue(t("Keep this message under 50,001 characters."));
      return;
    }
    if (materials.files.some(file => !file.size || file.size > 8388608)) {
      onCue(t("Choose a nonempty file up to 8 MB."));
      return;
    }
    const request_id = newRequestId("chat");
    const scoped = pin && pin.key !== locationKey ? pin.focus : snapshot();
    saving.current = true;
    try {
      await queue.enqueue({
        request_id,
        message,
        focus: scoped,
        route: replyTarget?.route,
        reply_to: replyTarget?.target,
        sent: new Date().toISOString(),
        files: materials.files,
      });
      // A previous terminal failure must not silently disable a fresh input.
      // Leave any older paused batch under explicit user control.
      if (!head && !queue.unsent.length) pause(false);
      setInput(current => (current === input ? "" : current));
      if (replyTarget) clearReply();
      setPin(undefined);
      setDeskScopeOnly(false);
      materials.clear();
    } catch {
      onCue(t("Could not save locally. Your message is still in the input."));
    } finally {
      saving.current = false;
    }
  }

  async function run(record: MainInput) {
    const { message, request_id, conversation, focus: scoped } = record;
    const sourceDesk = scoped?.scene?.desk ?? deskId;
    const sourceLocation = JSON.stringify([sourceDesk, scoped?.primary?.id, scoped?.scene?.right?.id]);
    const controller = new AbortController();
    reconcile(undefined);
    lastStream.current = request_id;
    queue.start(request_id);
    streamRef.current = controller;
    setBusy(true);
    origin.current = sourceLocation;
    dismissed.current = showing.current || sourceLocation !== currentLocation.current;
    paired.current = false;
    preview("正在思考…");
    onLiveChange({ input: record, text: "" });
    let acc = "";
    let notesChanged = false;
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
          ...(record.reply_to && { reply_to: record.reply_to }),
          workbench_receipts: true,
          keep_running: true,
        },
        controller.signal,
        true,
      )) {
        if (controller.signal.aborted) break;
        if (ev.type === "model_waiting" && ev.retry) {
          acc = "";
          onLiveChange({ input: record, text: "" });
          preview(t("Retrying model response…"));
        }
        if (!unified && ev.type === "model_waiting" && ev.parallel) paired.current = true;
        if (ev.type === "result") {
          succeeded = true;
          const last = ev.messages.findLast(m => m.role === "assistant" && m.content.trim());
          if (last) {
            if (showing.current || dismissed.current || origin.current !== currentLocation.current) onArrival(request_id);
            const hint = searched && !original ? "本轮有检索记录 · " : "";
            preview(hint + last.content);
          } else if (!dismissed.current && !showing.current && origin.current === currentLocation.current) onClearCue();
        } else if (ev.type === "tool" && ev.tool.status === "succeeded" && !ev.tool.private_read) {
          if (ev.tool.change?.capability.startsWith("knowledge.") || ev.tool.name === "writing__save") notesChanged = true;
          if (ev.tool.name === "web__search" || ev.tool.name === "knowledge__note__search") searched = true;
          if (ev.tool.name === "knowledge__original__show" && KnowledgeOriginal.safeParse(ev.tool.result).data?.body.trim())
            original = true;
          if (ev.turn === ev.tool.turn && ev.tool.name === "topic__manage") topicChanged = true;
          if (ev.turn === ev.tool.turn) project = createdProject(ev.tool) ?? project;
        } else if (ev.type === "token") {
          acc += ev.delta;
          onLiveChange({ input: record, text: acc });
          preview(acc);
        } else if (ev.type === "notice") {
          onRefresh();
        } else if (ev.type === "error") {
          // An existing running request can also return an error frame.
          // Resolve its persisted status in finish before offering any action.
          break;
        } else if (ev.type === "ui") {
          const action = ev.action;
          const receipt = (outcome: "presented" | "deferred" | "stale") =>
            client
              .recordPresentation(conversation, {
                tool: ev.tool,
                turn: ev.turn,
                client: newRequestId("display"),
                outcome,
              })
              .catch(() => {});
          if (project && action.action === "navigate" && action.target?.id === project.id) {
            const choice = projectArrival(
              currentLocation.current !== sourceLocation,
              document.visibilityState !== "visible" ||
                !document.hasFocus() ||
                !!document.activeElement?.closest(".pd-editor-host, .pd-title-input, [contenteditable=true], [role=dialog]"),
            );
            if (choice !== "open") void receipt(choice);
            else if (!onProjectCreated(project)) void receipt("deferred");
            else void confirmPresentation(project.id, "primary", session.signal, undefined, 2000).then(receipt);
            project = undefined;
            continue;
          }
          const stale =
            action.action === "desk_place"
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
          const target =
            action.action === "navigate" || action.action === "desk_place"
              ? action.target
              : action.action === "show" && action.panel.kind === "refs"
                ? action.panel.refs[0]
                : undefined;
          const paper: PaperRef | undefined =
            target?.module === "knowledge"
              ? { kind: "note", id: target.id, title: target.label }
              : target?.module === "work" && target.id.startsWith("task_")
                ? { kind: "task", id: target.id, title: target.label }
                : target?.module === "work" && target.id.startsWith("prj_")
                  ? { kind: "home", id: target.id, title: target.label }
                  : undefined;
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
        if (!streamInterrupted(cause)) onCue(replyFailure(errorText(cause)).text);
      }
    } finally {
      if (!succeeded && !controller.signal.aborted) pause(true);
      queue.finish(request_id);
      recovery.current?.finish(controller, succeeded);
      onLiveChange(undefined);
      setBusy(false);
      streamRef.current = null;
      if (topicChanged) onTopicUpdated(currentLocation.current === sourceLocation && document.visibilityState === "visible");
      onChatUpdated(notesChanged);
    }
  }

  return (
    <div ref={wrap} className="pd-whisper-wrap">
      <div className="pd-whisper-context">
        {reconciling && reconciling.state !== "checking" && (
          <div role="status" className="pd-whisper-card flex items-center gap-2">
            <span className="min-w-0 flex-1 text-[13px] text-[var(--pd-ink-2)]">
              {reconciling.state === "running" ? t("Still working")
                : reconciling.state === "waiting" ? t("Saved, awaiting reply")
                : reconciling.state === "unknown"
                  ? t("Check the operation before repeating it.")
                  : t("Checking delivery. Please don’t resend.")}
            </span>
            <button type="button" className="pd-link-btn shrink-0" onClick={() => {
              onExpandChat(reconciling.id);
              if (reconciling.state === "unknown") reconcile(undefined);
              else recovery.current?.resume();
            }}>{t("View record")}</button>
          </div>
        )}
        {speech && !chatOpen && !cue && !busy && (
          <div role="status" data-speech={speech.id} className="pd-whisper-card is-accent flex items-start gap-2.5">
            <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[var(--pd-accent)]" />
            <div className="relative min-w-0 flex-1 text-left">
              <span className="block text-[11.5px] font-semibold text-[var(--pd-accent)] mb-0.5">Lumio</span>
              <div
                inert
                className="pd-markdown pd-chat-preview line-clamp-3 break-words"
                dangerouslySetInnerHTML={{ __html: renderMarkdown(quickPreview(speech.content)) }}
              />
              <button
                type="button"
                className="absolute inset-0"
                aria-label={t("New reply") + " · " + quickPreview(speech.content)}
                onClick={() => onExpandChat(speechKey(speech))}
              />
            </div>
            {speech.typst && speech.typst !== "pending" && (
              <button
                type="button"
                className="pd-btn pd-btn-primary pd-btn-sm shrink-0"
                onClick={() => {
                  if (speech.typst && speech.typst !== "pending") openDocument(speech.typst.note);
                }}
              >
                {t("Open document")}
              </button>
            )}
            <button
              type="button"
              className="pd-icon-btn !w-7 !h-7 shrink-0"
              aria-label={lang() === "zh" ? "收起新回复" : "Dismiss new reply"}
              onClick={() => onWorkDismiss?.(speechKey(speech))}
            >
              <X size={14} strokeWidth={1.6} />
            </button>
          </div>
        )}

        {workReply && !busy && !chatOpen && (
          <div role="status" className="pd-whisper-card flex items-start gap-2.5">
            <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[var(--pd-sage)]" />
            <button
              type="button"
              className="min-w-0 flex-1 text-left space-y-0.5"
              onClick={() => onWorkOpen?.(workReply.job, workReply.title)}
            >
              <span className="block truncate text-[12px] font-semibold text-[var(--pd-ink)]">
                {workLabel(workReply, lang() === "zh")} · {workReply.title}
              </span>
              <span className="block line-clamp-2 break-words text-[12.5px] text-[var(--pd-ink-2)]">
                {quickPreview(workReply.summary ?? "")}
              </span>
            </button>
            <button
              type="button"
              className="pd-icon-btn !w-7 !h-7 shrink-0"
              aria-label={lang() === "zh" ? "收起任务回报" : "Dismiss report"}
              onClick={() => onWorkDismiss?.(workReply.job)}
            >
              <X size={14} strokeWidth={1.6} />
            </button>
          </div>
        )}

        {cue && !(chatOpen && isReply) && (
          <div
            role="status"
            className={`pd-whisper-card flex items-start gap-2.5 ${isReply ? "is-accent" : ""}`}
          >
            <span
              className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${busy ? "animate-pulse" : ""}`}
              style={{ background: isReply ? "var(--pd-accent)" : "var(--pd-ink-3)" }}
            />
            {isReply ? (
              <div
                ref={bubble}
                className="pd-markdown pd-chat-preview min-w-0 flex-1"
                onClick={event => {
                  const link = (event.target as Element).closest<HTMLElement>("[data-note],[data-resource]");
                  if (!link) return;
                  event.preventDefault();
                  const id = noteLinkTarget(link.dataset);
                  if (id) onPullRef({ kind: "note", id }, "助手对话");
                  else onExpandChat();
                }}
                dangerouslySetInnerHTML={{ __html: renderMarkdown(cue) }}
              />
            ) : (
              <span className="min-w-0 flex-1 break-words text-[13px] text-[var(--pd-ink)]">{cue}</span>
            )}
            {!isReply && cue === reviewCue && (
              <button type="button" className="pd-link-btn shrink-0" onClick={openSettings}>
                {lang() === "zh" ? "主助手设置" : "Assistant settings"}
              </button>
            )}
            {isReply && more && (
              <button type="button" className="pd-link-btn shrink-0 mt-0.5" onClick={() => onExpandChat()}>
                {t("Full reply")}
              </button>
            )}
            <button
              type="button"
              aria-label={t("Close")}
              onClick={() => {
                if (isReply) dismissed.current = true;
                onClearCue();
              }}
              className="pd-icon-btn !w-7 !h-7 shrink-0 -mr-1 -mt-0.5"
            >
              <X size={14} strokeWidth={1.6} />
            </button>
          </div>
        )}

        {selection ? (
          <div className="pd-whisper-card is-accent !py-1.5 !px-3 flex items-center justify-between gap-2 text-[12px]">
            <div className="min-w-0 flex-1 truncate text-[var(--pd-ink-2)]">
              <span className="font-semibold text-[var(--pd-accent)] mr-1.5">已选</span>
              <span>
                「{activeSelectionText(selection).slice(0, 56)}
                {activeSelectionText(selection).length > 56 ? "…" : ""}」
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <div className="pd-seg !p-0.5">
                {(["raw", "sentence", "paragraph"] as const).map(g => (
                  <button
                    key={g}
                    type="button"
                    aria-pressed={selection.granularity === g}
                    onClick={() => onChangeGranularity?.(g)}
                    className="pd-seg-btn !h-5 !px-2 !text-[11px]"
                  >
                    {g === "raw" ? "词" : g === "sentence" ? "句" : "段"}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={onClearSelection}
                aria-label="清除划线"
                className="pd-icon-btn !w-6 !h-6"
              >
                <X size={13} strokeWidth={1.6} />
              </button>
            </div>
          </div>
        ) : null}

        {!!queue.legacy.length && (
          <button type="button" className="pd-btn pd-btn-sm rounded-full shadow-[var(--pd-shadow-subtle)]" onClick={() => void queue.restore()}>
            {t("Resume previous drafts")} · {queue.legacy.length}
          </button>
        )}

        {!!(queue.queued.length || queue.unsent.length || queue.issue || (queue.paused && head)) && (
          <div role="status" className="pd-whisper-card !py-2 !px-3 text-[12px] flex items-center gap-2.5">
            {!!queue.unsent.length && <span className="pd-tag">{t("On device")} · {queue.unsent.length}</span>}
            {!!queue.queued.length && (
              <details className="min-w-0 flex-1">
                <summary className="truncate cursor-pointer font-medium text-[var(--pd-ink-2)]">
                  {t("Saved, awaiting reply")} · {queue.queued.length} · {queue.queued[0]!.input.message}
                </summary>
                <ol className="mt-2 max-h-44 overflow-y-auto divide-y divide-[var(--pd-edge)]">
                  {queue.queued.map(item => (
                    <li key={item.request_id} className="flex items-start gap-2 py-1.5">
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[var(--pd-ink)]">
                        <span className="pd-mono text-[var(--pd-ink-3)] mr-1">#{item.seq}</span>
                        {item.input.message}
                      </span>
                      {!!item.attachments && (
                        <span className="pd-mono text-[11px] text-[var(--pd-ink-3)]">
                          {item.uploaded.length}/{item.attachments}
                        </span>
                      )}
                      <button type="button" className="pd-link-btn shrink-0" onClick={() => void queue.withdraw(item)}>
                        {t("Withdraw")}
                      </button>
                    </li>
                  ))}
                </ol>
              </details>
            )}
            {head && head.uploaded.length < head.attachments && (
              <span className="pd-mono text-[11.5px] text-[var(--pd-ink-3)]">
                {t("Attachments")} {head.uploaded.length}/{head.attachments}
              </span>
            )}
            {queue.issue && (
              <span className="truncate text-[var(--pd-crimson)]" title={queue.issue}>
                {queue.issue}
              </span>
            )}
            {(queue.issue || (queue.paused && !reconciling)) && (
              <button type="button" className="pd-link-btn shrink-0" onClick={queue.retry}>
                {queue.missing ? t("Resend draft") : queue.issue ? t("Check delivery") : t("Resume sending")}
              </button>
            )}
            {queue.queued.length > 0 && (
              <button
                type="button"
                className="pd-link-btn !text-[var(--pd-ink-3)] hover:!text-[var(--pd-crimson)] shrink-0"
                onClick={() => void queue.withdraw(queue.queued.at(-1)!)}
              >
                {t("Withdraw last")}
              </button>
            )}
          </div>
        )}

        {materials.chips}

        {!!materials.files.length && (
          <span className="rounded-full bg-[var(--pd-paper)]/90 border border-[var(--pd-edge)] px-3 py-1 text-[11.5px] text-[var(--pd-ink-3)]">
            {t("The assistant can read attached text, PDFs and images.")}
          </span>
        )}

        {replyTarget && (
          <div className="pd-disc-target">
            <span>
              {replyTarget.route?.kind === "fast"
                ? t("Steer fast reply")
                : replyTarget.route?.kind === "research"
                  ? t("Steer research")
                  : replyTarget.route
                    ? t("Wait for result")
                    : t("Replying to")}{" "}
              · {replyTarget.label.slice(0, 70)}
            </span>
            <button type="button" aria-label={t("Clear reply target")} onClick={clearReply}>
              <X size={13} strokeWidth={1.6} />
            </button>
          </div>
        )}

        {pin && pin.key !== locationKey && (
          <div className="pd-disc-target">
            <span>
              {t("Send with")} · {pin.label}
            </span>
            <button type="button" onClick={() => setPin(currentPin())}>
              {t("Use current page")}
            </button>
          </div>
        )}
      </div>

      {/* Unified Centered Composer Pill */}
      <form
        onSubmit={e => void send(e)}
        className="pd-whisper-pill"
        onDragOver={e => e.preventDefault()}
        onDrop={e => {
          if (e.dataTransfer.files.length) {
            e.preventDefault();
            if (client.supportsSharedInput?.()) materials.attach(e.dataTransfer.files);
          }
        }}
        onPaste={e => {
          if (client.supportsSharedInput?.() && e.clipboardData.files.length) materials.attach(e.clipboardData.files);
        }}
      >
        {client.supportsSharedInput?.() && materials.button}
        {targetOptions && targetOptions.length > 0 && (() => {
          const isPinnedElsewhere = Boolean(pin && pin.key !== locationKey);
          const triggerLabel = isPinnedElsewhere
            ? pin!.focus?.primary?.label || pin!.label
            : deskScopeOnly
              ? deskName
              : focus?.label || deskName;
          return (
            <div ref={targetMenuRef} className="pd-target-wrap">
              <button
                type="button"
                aria-expanded={targetMenuOpen}
                aria-label={isPinnedElsewhere ? "已锁定发送目标 " + pin!.label : "发言目标 " + triggerLabel}
                aria-haspopup="menu"
                title={isPinnedElsewhere ? `已锁定发送目标：${pin!.label}（点击切换）` : `发言目标：${triggerLabel}（点击切换）`}
                onClick={() => setTargetMenuOpen(v => !v)}
                className={`pd-target-trigger ${isPinnedElsewhere ? "is-pinned" : ""}`}
              >
                {isPinnedElsewhere && <Pin size={11} strokeWidth={1.8} className="shrink-0" />}
                {!isPinnedElsewhere && <Crosshair size={16} className="pd-target-icon" />}
                <span className="truncate">{triggerLabel}</span>
                <ChevronDown size={11.5} strokeWidth={1.7} className={`shrink-0 opacity-70 transition-transform ${targetMenuOpen ? "rotate-180" : ""}`} />
              </button>
              {targetMenuOpen && (
                <div role="menu" aria-label="切换发言目标" className="pd-target-menu">
                  <div className="pd-target-menu-head">发言目标</div>
                  {isPinnedElsewhere && (
                    <button
                      type="button"
                      role="menuitem"
                      className="pd-target-item is-active"
                      onClick={() => setTargetMenuOpen(false)}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Pin size={11.5} strokeWidth={1.7} className="shrink-0 text-[var(--pd-accent)]" />
                        <span className="truncate">{pin!.label}</span>
                      </span>
                      <Check size={13} strokeWidth={1.8} className="shrink-0 text-[var(--pd-accent)]" />
                    </button>
                  )}
                  {targetOptions.map(opt => {
                    const isDeskOpt = opt.id === "desk";
                    const optKey = JSON.stringify([
                      deskId,
                      isDeskOpt ? "__desk__" : opt.focus?.id,
                      opt.related?.id === opt.focus?.id ? undefined : opt.related?.id,
                    ]);
                    const selected = isPinnedElsewhere
                      ? false
                      : isDeskOpt
                        ? deskScopeOnly || !focus
                        : !deskScopeOnly && optKey === locationKey;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="menuitem"
                        onClick={() => chooseTarget(opt)}
                        className={`pd-target-item ${selected ? "is-active" : ""}`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          {opt.side && (
                            <span className={`pd-target-side ${opt.isReference ? "is-ref" : ""}`}>
                              {opt.side === "left" ? "左" : "右"}
                            </span>
                          )}
                          <span className="truncate">{opt.label}</span>
                        </span>
                        {selected && <Check size={13} strokeWidth={1.8} className="shrink-0 text-[var(--pd-accent)]" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })()}
        <textarea
          ref={editor}
          rows={1}
          value={input}
          onKeyDown={e => {
            // Leave line breaks and IME candidate selection to the native editor.
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            e.preventDefault();
            if (!e.repeat) e.currentTarget.form?.requestSubmit();
          }}
          onChange={e => {
            const text = e.target.value;
            if (!text) setPin(undefined);
            else if (!input || !pin) setPin(currentPin());
            setInput(text);
          }}
          aria-label="提问或记录"
          placeholder={busy ? "继续输入…" : selection && !deskScopeOnly ? "围绕选段提问…" : "提问或记录…"}
          className="pd-whisper-input"
        />
        <button
          type="button"
          hidden={chatOpen}
          onClick={() => {
            void ensureMain().catch(() => {});
            onExpandChat();
          }}
          aria-label={t("Discussion") + (unread > 0 ? " " + unread : "")}
          className="pd-whisper-disc-btn"
        >
          {researching ? (
            <span className="pd-whisper-studying text-[var(--pd-accent)]">
              {t("Studying")} {researching} ·
            </span>
          ) : null}
          <MessageCircle size={16} className="pd-disc-icon" />
          <span>{t("Discussion")}</span>
          {unread > 0 ? <b className="pd-disc-count">{unread}</b> : <ArrowUpRight size={13} strokeWidth={1.6} />}
        </button>
        {busy && (!!input.trim() || !!materials.files.length) && (
          <button type="submit" className="pd-btn pd-btn-sm rounded-full shrink-0">
            排队
          </button>
        )}
        {busy ? (
          <button
            type="button"
            onClick={() => (recovery.current ? void recovery.current.stop() : streamRef.current?.abort())}
            aria-label={t("Stop")}
            className="pd-whisper-stop"
          >
            <Square size={11} strokeWidth={2} fill="currentColor" />
            <span>{t("Stop")}</span>
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim() && !materials.files.length}
            aria-label="开口"
            className="pd-whisper-send"
          >
            <ArrowUp size={14} strokeWidth={2} />
            <span>开口</span>
          </button>
        )}
      </form>
    </div>
  );
}
