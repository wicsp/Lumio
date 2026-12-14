import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { ResourceRef } from "@lumio/schema";
import { X } from "lucide-react";
import { errorText, type Session } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { t } from "../i18n.ts";
import { buildFocus, navigateRoute } from "../workbench-assist.ts";
import {
  activeSelectionText,
  type SelectionGranularity,
  type SnappedSelection,
  type ViewportExcerpt,
} from "./fuzzy-selection.ts";
import type { PaperRef } from "./state.ts";

export function WhisperBar({
  session,
  focus,
  deskRefs,
  selection,
  viewport,
  onChangeGranularity,
  onClearSelection,
  cue,
  onCue,
  onClearCue,
  onConversationReady,
  onLiveChange,
  onChatUpdated,
  onExpandChat,
  onPullRef,
  onDeskPlace,
  onRefresh,
}: {
  session: Session;
  focus?: ResourceRef;
  deskRefs?: readonly ResourceRef[];
  selection?: SnappedSelection;
  viewport?: ViewportExcerpt;
  onChangeGranularity?(g: SelectionGranularity): void;
  onClearSelection?(): void;
  cue: string;
  onCue(text: string): void;
  onClearCue(): void;
  onConversationReady(id: string): void;
  onLiveChange(live?: { question: string; text: string }): void;
  onChatUpdated(): void;
  onExpandChat(): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onDeskPlace?(action: { desk?: string; slot: "primary" | "reference"; paper: PaperRef; note?: string }): void;
  onRefresh(): void;
}) {
  const { client } = session;
  const [input, setInput] = useState("");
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

  useEffect(() => () => streamRef.current?.abort(), []);

  async function send(event: FormEvent) {
    event.preventDefault();
    const message = input.trim();
    if (!message || streamRef.current) return;
    setInput("");
    const controller = new AbortController();
    const request_id = newRequestId("chat");
    const section = focus?.module === "knowledge" ? "knowledge" : focus?.module === "work" ? "work" : "overview";
    const selectionText = selection
      ? activeSelectionText(selection)
      : viewport?.excerpt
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
    // 3-layer Desk Context: active paper (primary) + all other open papers on desk (selected) + fuzzy selection or viewport excerpt!
    const otherRefs = (deskRefs ?? []).filter(ref => ref.id !== focus?.id).slice(0, 10);
    const scoped = baseFocus ? { ...baseFocus, ...(otherRefs.length ? { selected: otherRefs } : {}) } : undefined;

    streamRef.current = controller;
    setBusy(true);
    onCue("正在思考…");
    onLiveChange({ question: message, text: "" });
    let acc = "";

    try {
      const conversation = await ensureMain();
      if (session.signal.aborted || controller.signal.aborted) return;
      for await (const ev of client.assistantEvents(
        {
          request_id,
          conversation,
          message,
          ...(scoped && { focus: scoped }),
          workbench_receipts: true,
        },
        controller.signal,
        true,
      )) {
        if (ev.type === "token") {
          acc += ev.delta;
          onLiveChange({ question: message, text: acc });
          // Show concise cue in the floating Jarvis pill (first ~160 chars)
          const firstLine = acc.replace(/\s+/g, " ").trim();
          onCue(firstLine.length > 180 ? firstLine.slice(0, 180) + "…（点「长讨论 ↗」看全文）" : firstLine);
        } else if (ev.type === "notice") {
          onRefresh();
        } else if (ev.type === "error") {
          onCue(ev.error);
        } else if (ev.type === "ui") {
          if (ev.action.action === "navigate") {
            const [sec, id] = navigateRoute(ev.action);
            if (id && (sec === "knowledge" || sec === "work")) {
              onPullRef({ kind: sec === "knowledge" ? "note" : "task", id }, "助手建议");
              void client.recordPresentation(conversation, {
                tool: ev.tool,
                turn: ev.turn,
                client: newRequestId("display"),
                outcome: document.visibilityState === "visible" ? "presented" : "deferred",
              }).catch(() => {});
            }
          } else if (ev.action.action === "desk_place") {
            const target = ev.action.target;
            const paper: PaperRef | undefined =
              target.module === "knowledge"
                ? { kind: "note", id: target.id, title: target.label }
                : target.module === "work" && target.id.startsWith("task_")
                  ? { kind: "task", id: target.id, title: target.label }
                  : target.module === "work" && target.id.startsWith("prj_")
                    ? { kind: "home", id: target.id, title: target.label }
                    : undefined;
            if (paper) {
              if (onDeskPlace) {
                onDeskPlace({ desk: ev.action.desk, slot: ev.action.slot, paper, note: ev.action.note });
              } else {
                onPullRef(paper, ev.action.note ?? "助手摆上桌面");
              }
              void client.recordPresentation(conversation, {
                tool: ev.tool,
                turn: ev.turn,
                client: newRequestId("display"),
                outcome: document.visibilityState === "visible" ? "presented" : "deferred",
              }).catch(() => {});
            }
          } else if (ev.action.action === "desk_annotate") {
            onRefresh();
            onCue(ev.action.title ? `已在文档旁添加边注「${ev.action.title}」。` : "已在文档旁添加一条 AI 边注。");
            void client.recordPresentation(conversation, {
              tool: ev.tool,
              turn: ev.turn,
              client: newRequestId("display"),
              outcome: document.visibilityState === "visible" ? "presented" : "deferred",
            }).catch(() => {});
          } else if (ev.action.action === "show" && ev.action.panel.kind === "refs") {
            const first = ev.action.panel.refs[0];
            if (first && (first.module === "knowledge" || (first.module === "work" && first.id.startsWith("task_")))) {
              onPullRef(
                { kind: first.module === "knowledge" ? "note" : "task", id: first.id, title: first.label },
                "助手找到的相关资料",
              );
            }
          }
        }
      }
    } catch (cause) {
      if (!session.signal.aborted) {
        onCue(controller.signal.aborted ? "已停止生成。" : errorText(cause));
      }
    } finally {
      onLiveChange(undefined);
      setBusy(false);
      streamRef.current = null;
      onChatUpdated();
    }
  }

  return (
    <div className="pd-whisper-wrap">
      {cue && (
        <div
          role="status"
          className="w-full rounded-[13px] px-3.5 py-2.5 text-[13px] leading-relaxed shadow-[var(--pd-shadow-float)] flex items-start gap-2.5"
          style={{ background: "rgba(30, 28, 25, 0.91)", color: "#f6f4ef", backdropFilter: "blur(14px)" }}
        >
          <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[#9ec5f0]" />
          <span className="min-w-0 flex-1 break-words">{cue}</span>
          <button
            type="button"
            onClick={onClearCue}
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

      <form onSubmit={e => void send(e)} className="pd-whisper-pill">
        <input
          value={input}
          onChange={e => setInput(e.target.value)}
          disabled={busy}
          placeholder={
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
        {busy ? (
          <button
            type="button"
            onClick={() => streamRef.current?.abort()}
            className="shrink-0 rounded-full bg-[var(--pd-crimson)] px-3.5 py-1.5 text-xs font-medium text-white"
          >
            {t("Stop")}
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            className="shrink-0 rounded-full bg-[var(--pd-ink)] px-3.5 py-1.5 text-xs font-medium text-[var(--pd-paper)] disabled:opacity-40 transition-opacity"
          >
            开口
          </button>
        )}
      </form>
    </div>
  );
}
