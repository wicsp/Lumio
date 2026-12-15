import { VersionPanel } from "./version-panel.tsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaperAnnotation } from "@lumio/schema";
import { Check, Copy, ExternalLink, Sparkles, X } from "lucide-react";
import { errorText, isConflict, type Session } from "../api.ts";
import { revealQuote } from "./paper-context.ts";
import { PaperSave } from "./paper-save.ts";
import { t } from "../i18n.ts";
import { renderMarkdown, safeExternalUrl } from "../utils/markdown.ts";
import { snapSelection, type SnappedSelection, type ViewportExcerpt } from "./fuzzy-selection.ts";
import { NoteBody } from "./note-body.tsx";
import { useResource } from "./resources.ts";
import type { PaperRef } from "./state.ts";

export function NoteSheet({
  id,
  session,
  revision,
  isReference,
  sourceTitle,
  canPutAway,
  onTitleResolved,
  onPullRef,
  onSelectContext,
  onViewportContext,
  onPutAway,
  onPromote,
  onCloseRef,
  onDirty,
  onRefresh,
  onSpeak,
}: {
  id: string;
  session: Session;
  revision: number;
  isReference?: boolean;
  sourceTitle?: string;
  canPutAway?: boolean;
  onTitleResolved?(title: string, id?: string): void;
  onPullRef(paper: PaperRef, sourceTitle: string): void;
  onSelectContext?(selection: SnappedSelection): void;
  onViewportContext?(viewport: ViewportExcerpt): void;
  onPutAway?(): void;
  onPromote?(): void;
  onCloseRef?(): void;
  onDirty?(dirty: boolean): void;
  onRefresh(): void;
  onSpeak(text: string): void;
}) {
  const { client } = session;
  const note = useResource(`pd:note:${id}`, revision, () => client.show(id), true);
  const links = useResource(`pd:links:${id}`, revision, () => client.links(id), true);

  const noteId = note.data?.note.id;
  const editable = Boolean(
    !isReference &&
    noteId &&
    note.data?.frontmatter.private !== true &&
    !note.data?.note.path.startsWith("life/") &&
    ["paper", "source", "idea", "experiment", "post", "ai-note"].includes(note.data?.note.type ?? ""),
  );

  const doc = useResource(editable ? `pd:doc:${noteId}` : undefined, revision, () => client.knowledgeDocument(noteId!), editable);
  const imageHosting = useResource(editable ? "pd:img-origins" : undefined, revision, () => client.imageHostingSettings(), editable);
  const annotationsRes = useResource(
    noteId && !isReference ? `pd:ann:${noteId}` : undefined,
    revision,
    () => client.deskAnnotations(noteId!),
    Boolean(noteId && !isReference),
  );

  const [flipped, setFlipped] = useState(false);
  const [editingBody, setEditingBody] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [bodyDraft, setBodyDraft] = useState("");
  const [saveState, setSaveState] = useState<"" | "saving" | "saved" | "error">("");
  const [saveError, setSaveError] = useState("");
  const [copied, setCopied] = useState(false);
  const [localAnns, setLocalAnns] = useState<PaperAnnotation[]>();

  useEffect(() => {
    if (annotationsRes.data) setLocalAnns(annotationsRes.data.annotations);
  }, [annotationsRes.data]);

  const annotations = localAnns ?? annotationsRes.data?.annotations ?? [];

  const paper = useRef<PaperSave | undefined>(undefined);
  const callbacks = useRef({ onDirty, onTitleResolved, onRefresh });
  callbacks.current = { onDirty, onTitleResolved, onRefresh };
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const proseRef = useRef<HTMLDivElement | null>(null);
  const vpTimer = useRef<number | undefined>(undefined);

  const display = doc.data?.document ?? note.data;
  const currentTitle = titleDraft || display?.note.title || id;

  useEffect(() => {
    if (display) callbacks.current.onTitleResolved?.(display.note.title, display.note.id);
  }, [display?.note.title, display?.note.id]);

  const docId = doc.data?.document.note.id;
  useEffect(() => {
    if (!doc.data || !docId) return;
    const handle = paper.current = PaperSave.open(session, doc.data);
    const { writer } = handle;
    let wasSaving = writer.saving;
    if (writer.dirty) setEditingBody(true);
    const unsubscribe = handle.subscribe(() => {
      setTitleDraft(writer.title);
      setBodyDraft(writer.body);
      callbacks.current.onDirty?.(writer.dirty);
      if (writer.error) {
        setSaveState("error");
        setSaveError(isConflict(writer.error) ? t("This note changed elsewhere. Reload to review.") : errorText(writer.error));
        setEditingBody(true);
      } else if (writer.saving) {
        setSaveError("");
        setSaveState("saving");
      } else if (wasSaving && !writer.dirty) {
        setSaveState("saved");
        doc.replace(writer.base);
        callbacks.current.onTitleResolved?.(writer.base.document.note.title);
        callbacks.current.onRefresh();
      } else if (writer.dirty) setSaveState("");
      wasSaving = writer.saving;
    });
    if (writer.dirty && !writer.error) void handle.flush();
    return () => {
      paper.current = undefined;
      callbacks.current.onDirty?.(false);
      unsubscribe();
    };
  }, [session, docId]);

  useEffect(() => {
    const writer = paper.current?.writer;
    if (!doc.data || !writer || writer.dirty || writer.saving || editingBody || writer.error) return;
    if (writer.base.revision !== doc.data.revision) {
      writer.base = doc.data;
      writer.change(doc.data.document.note.title, doc.data.document.body);
    }
  }, [doc.data, editingBody]);

  useEffect(() => () => window.clearTimeout(vpTimer.current), []);

  async function finishEditing() {
    if (await paper.current?.flush()) setEditingBody(false);
  }

  const imageOrigins = useMemo(() => {
    const set = new Set<string>();
    const cfg = imageHosting.data;
    if (cfg?.destination && "public_base" in cfg.destination && cfg.destination.public_base) {
      try { set.add(new URL(cfg.destination.public_base).origin); } catch { /* ignore */ }
    }
    for (const origin of cfg?.preview_origins ?? []) {
      try { set.add(new URL(origin).origin); } catch { /* ignore */ }
    }
    return set;
  }, [imageHosting.data]);

  const incomingNotes = links.data?.incoming ?? [];
  const incomingTasks = links.data?.work_incoming ?? [];
  const outgoingNotes = links.data?.outgoing ?? [];
  const hasMarginItems =
    !isReference &&
    (annotations.length > 0 || incomingNotes.length > 0 || incomingTasks.length > 0 || outgoingNotes.length > 0);
  const sourceUrl = typeof display?.frontmatter.url === "string" ? safeExternalUrl(display.frontmatter.url) : undefined;

  function captureFuzzySelection() {
    if (!noteId || !onSelectContext) return;
    const sel = window.getSelection();
    const raw = sel?.toString().trim() ?? "";
    if (raw.length < 2 || raw.length > 800) return;
    if (!sel?.rangeCount || !proseRef.current?.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
    const start = sel.getRangeAt(0).startContainer;
    const block = (start.nodeType === Node.ELEMENT_NODE ? start as Element : start.parentElement)?.closest("p, li, blockquote");
    const snapped = snapSelection(block?.textContent ?? proseRef.current.textContent ?? "", raw);
    onSelectContext({
      docId: noteId,
      docTitle: currentTitle,
      raw: snapped.raw,
      sentence: snapped.sentence,
      paragraph: snapped.paragraph,
      granularity: snapped.defaultGranularity,
    });
  }

  // Viewport awareness: report the top visible paragraph(s) so the Whisper Bar knows what the user is reading.
  const reportViewport = useCallback(() => {
    if (isReference || !noteId || !onViewportContext || !scrollRef.current || !proseRef.current) return;
    const containerRect = scrollRef.current.getBoundingClientRect();
    const blocks = proseRef.current.querySelectorAll("p, h1, h2, h3, li, blockquote");
    const visible: string[] = [];
    for (const el of blocks) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > containerRect.top + 36 && rect.top < containerRect.bottom - 90) {
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text.length >= 4) visible.push(text);
        if (visible.join(" ").length >= 260) break;
      }
    }
    if (visible.length > 0) {
      onViewportContext({
        docId: noteId,
        docTitle: currentTitle,
        excerpt: visible.join(" ").slice(0, 320),
      });
    }
  }, [isReference, noteId, currentTitle, onViewportContext]);

  useEffect(() => {
    const timer = window.setTimeout(reportViewport, 120);
    return () => window.clearTimeout(timer);
  }, [reportViewport, display?.body]);

  async function removeAnnotation(annId: string) {
    try {
      await client.deleteDeskAnnotation(annId);
      setLocalAnns(prev => (prev ?? annotations).filter(item => item.id !== annId));
    } catch (cause) {
      setSaveError(errorText(cause));
    }
  }

  return (
    <div
      ref={scrollRef}
      data-revision={doc.data?.revision ?? display?.revision}
      data-draft={paper.current?.writer.dirty ? "true" : undefined}
      data-pd-loaded={display && !flipped && !note.error ? noteId : undefined}
      className="pd-pane-content"
      onScroll={() => {
        if (vpTimer.current) window.clearTimeout(vpTimer.current);
        vpTimer.current = window.setTimeout(reportViewport, 180);
      }}
    >
      {/* Paper Top-Right Actions (never overlaps top-center HUD!) */}
      <div className="pd-paper-actions">
        {editable && doc.data && <VersionPanel key={noteId} session={session} note={noteId} revision={doc.data.revision}
          blocked={editingBody || saveState==="saving" || !!paper.current?.writer.dirty} refresh={onRefresh}/>}
        {saveState === "saving" && <span className="text-[11px] text-[var(--pd-ink-3)] mr-1">保存中…</span>}
        {saveState === "saved" && <span className="text-[11px] text-[var(--pd-sage)] mr-1">已保存</span>}
        {editable && doc.data && !flipped && (
          <button
            type="button"
            onClick={() => editingBody ? void finishEditing() : setEditingBody(true)}
            className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)] transition-colors"
          >
            {editingBody ? t("Preview") : t("Edit")}
          </button>
        )}
        <button
          type="button"
          onClick={() => setFlipped(v => !v)}
          className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)] transition-colors"
        >
          {flipped ? "正面" : "翻面"}
        </button>
        {isReference ? (
          <>
            {onPromote && (
              <button
                type="button"
                onClick={onPromote}
                className="rounded-md px-2 py-1 text-[11.5px] font-medium bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)] hover:opacity-90 transition-opacity"
              >
                升格为主文档
              </button>
            )}
            {onCloseRef && (
              <button
                type="button"
                onClick={onCloseRef}
                className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)] transition-colors"
              >
                收走 ×
              </button>
            )}
          </>
        ) : (
          canPutAway && onPutAway && (
            <button
              type="button"
              onClick={onPutAway}
              title="仅移出当前桌面，不删除知识库文件"
              className="rounded-md px-2 py-1 text-[11.5px] text-[var(--pd-ink-3)] hover:bg-black/5 hover:text-[var(--pd-ink)] transition-colors"
            >
              收离桌面
            </button>
          )
        )}
      </div>

      {!flipped ? (
        <div className="pd-front">
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--pd-ink-3)] mb-2.5">
            {isReference && sourceTitle && (
              <span className="rounded px-1.5 py-0.5 font-semibold text-[11px] bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)]">
                临时参考 · 由《{sourceTitle}》拉出
              </span>
            )}
            <span>{display?.note.type ?? "note"}</span>
            {sourceUrl && (
              <a
                href={sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[var(--pd-accent)] hover:underline"
              >
                <ExternalLink className="h-3 w-3" />
                {t("Open original link")}
              </a>
            )}
          </div>

          {note.loading && !display && <p className="text-sm text-[var(--pd-ink-3)]">{t("Loading…")}</p>}
          {note.error !== undefined && (
            <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-sm text-[var(--pd-crimson)]">
              {errorText(note.error)}
            </p>
          )}
          {saveError && (
            <p role="alert" className="mb-3 rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
              {saveError}
            </p>
          )}

          {display && (
            <>
              {editable && doc.data ? (
                <input
                  value={titleDraft}
                  onChange={e => {
                    const next = e.target.value;
                    paper.current?.change(next, bodyDraft);
                    onTitleResolved?.(next || display.note.title);
                  }}
                  onBlur={() => void paper.current?.flush()}
                  onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
                  className="pd-title-input"
                  aria-label={t("Title")}
                />
              ) : (
                <h1 className="pd-serif text-[24px] font-bold leading-snug text-[var(--pd-ink)] mb-3">
                  {display.note.title}
                </h1>
              )}

              {/* Scheme A: always keep fixed prose column width + reserved margin whitespace -> 0px reflow */}
              <div className="pd-body-grid mt-5">
                <div className="min-w-0">
                  {editingBody && editable && noteId ? (
                    <div className="space-y-2">
                      <div className="pd-editor-host rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-paper)] p-3">
                        <NoteBody
                          client={client}
                          id={noteId}
                          title={titleDraft}
                          value={bodyDraft}
                          imageOrigins={imageOrigins}
                          onChange={(next, composing) => {
                            paper.current?.change(titleDraft, next, composing);
                          }}
                          open={ref => onPullRef({ kind: "note", id: ref }, currentTitle)}
                          save={() => void paper.current?.flush()}
                        />
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            void finishEditing();
                          }}
                          className="rounded-lg bg-[var(--pd-ink)] px-3 py-1 text-xs font-medium text-[var(--pd-paper)]"
                        >
                          完成编辑
                        </button>
                      </div>
                    </div>
                  ) : display.body?.trim() ? (
                    <div
                      ref={proseRef} data-reading=""
                      className="pd-markdown"
                      onDoubleClick={event => {
                        if (editable) {
                          setEditingBody(true);
                          return;
                        }
                        // On immutable source papers, double-clicking a paragraph selects the whole paragraph into the Whisper Bar!
                        const block = (event.target as Element).closest("p, li, blockquote");
                        const text = block?.textContent?.trim();
                        if (text && noteId && onSelectContext) {
                          onSelectContext({
                            docId: noteId,
                            docTitle: currentTitle,
                            raw: text,
                            sentence: text,
                            paragraph: text,
                            granularity: "paragraph",
                          });
                        }
                      }}
                      onMouseUp={captureFuzzySelection}
                      onTouchEnd={captureFuzzySelection}
                      dangerouslySetInnerHTML={{ __html: renderMarkdown(display.body) }}
                      onClick={event => {
                        const targetNote = (event.target as Element).closest<HTMLElement>("[data-note]")?.dataset.note;
                        if (!targetNote) return;
                        event.preventDefault();
                        onPullRef({ kind: "note", id: targetNote }, currentTitle);
                      }}
                    />
                  ) : editable ? (
                    <button
                      type="button"
                      onClick={() => setEditingBody(true)}
                      className="w-full rounded-xl border border-dashed border-[var(--pd-edge-strong)] px-4 py-6 text-left text-[13.5px] text-[var(--pd-ink-3)] hover:bg-[var(--pd-back)]/60 hover:text-[var(--pd-ink-2)] transition-colors"
                    >
                      这张纸还是空白的，点击这里开始书写…
                    </button>
                  ) : (
                    <p className="text-sm text-[var(--pd-ink-3)]">暂无正文。</p>
                  )}
                </div>

                {/* Scheme A Right Margin: sits in reserved whitespace (AI margin notes & backlinks only) */}
                {!isReference && (
                  <aside className="space-y-2.5 pt-1" aria-label="AI 边注与关联">
                    {!hasMarginItems ? null : null}
                    {annotations.map(ann => (
                      <div
                        key={ann.id}
                        data-pd-annotation={noteId} data-suggestion={ann.author === "ai" ? ann.id : undefined}
                        data-pd-body={ann.body}
                        className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-2.5 hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span
                            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                              ann.author === "ai"
                                ? "bg-[var(--pd-accent-soft)] text-[var(--pd-accent)]"
                                : "bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)]"
                            }`}
                          >
                            {ann.author === "ai" && <Sparkles className="h-2.5 w-2.5" />}
                            {ann.author === "ai" ? "AI 边注" : "批注"}
                          </span>
                          <button
                            type="button"
                            onClick={() => void removeAnnotation(ann.id)}
                            aria-label="移除批注"
                            className="text-[var(--pd-ink-3)] hover:text-[var(--pd-crimson)]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                        <button
                          type="button"
                          className="text-left text-xs text-[var(--pd-ink-3)] line-clamp-2 hover:underline"
                          disabled={editingBody}
                          onClick={() => {
                            if (!proseRef.current || !revealQuote(proseRef.current, ann.anchor)) {
                              onSpeak("无法唯一定位原文，摘录可能已修改或重复。");
                            }
                          }}
                        >
                          {ann.anchor.exact}
                        </button>
                        {ann.title && (
                          <div className="text-[12px] font-semibold text-[var(--pd-ink)] leading-snug">
                            {ann.title}
                          </div>
                        )}
                        <div className="text-[12px] text-[var(--pd-ink-2)] leading-relaxed">
                          {ann.body}
                        </div>
                        {ann.target_ref && (
                          <button
                            type="button"
                            onClick={() =>
                              onPullRef(
                                {
                                  kind: ann.target_ref!.module === "knowledge" ? "note" : "task",
                                  id: ann.target_ref!.id,
                                  title: ann.target_ref!.label,
                                },
                                currentTitle,
                              )
                            }
                            className="inline-flex items-center rounded-md px-2 py-0.5 text-[11.5px] font-medium bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)] hover:opacity-90"
                          >
                            拉出对照 →
                          </button>
                        )}
                      </div>
                    ))}

                    {incomingTasks.map(link => (
                      <div
                        key={link.task.id}
                        className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-2.5 hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors"
                      >
                        <span className="inline-block rounded px-1.5 py-0.5 text-[10.5px] font-semibold bg-[var(--pd-accent-soft)] text-[var(--pd-accent)] mb-1">
                          关联任务
                        </span>
                        <div className="text-[12.5px] font-semibold text-[var(--pd-ink)] leading-snug">
                          {link.task.title}
                        </div>
                        <button
                          type="button"
                          onClick={() => onPullRef({ kind: "task", id: link.task.id, title: link.task.title }, currentTitle)}
                          className="mt-2 inline-flex items-center rounded-md px-2 py-0.5 text-[11.5px] font-medium bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)] hover:opacity-90"
                        >
                          拉出对照 →
                        </button>
                      </div>
                    ))}

                    {incomingNotes.map((link, idx) => (
                      <div
                        key={link.note.path + idx}
                        className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-2.5 hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors"
                      >
                        <span className="inline-block rounded px-1.5 py-0.5 text-[10.5px] font-semibold bg-[var(--pd-sage-soft)] text-[var(--pd-sage)] mb-1">
                          反向链接
                        </span>
                        <div className="text-[12.5px] font-semibold text-[var(--pd-ink)] leading-snug">
                          {link.note.title}
                        </div>
                        <button
                          type="button"
                          onClick={() => onPullRef({ kind: "note", id: link.note.id ?? link.note.path, title: link.note.title }, currentTitle)}
                          className="mt-2 inline-flex items-center rounded-md px-2 py-0.5 text-[11.5px] font-medium bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)] hover:opacity-90"
                        >
                          拉出对照 →
                        </button>
                      </div>
                    ))}

                    {incomingNotes.length === 0 && incomingTasks.length === 0 && outgoingNotes.slice(0, 4).map((link, idx) => (
                      <div
                        key={(link.note?.path ?? link.target) + idx}
                        className="rounded-xl border border-[var(--pd-edge)] bg-[var(--pd-back)] p-2.5 hover:bg-[var(--pd-paper)] hover:border-[var(--pd-edge-strong)] transition-colors"
                      >
                        <span className="inline-block rounded px-1.5 py-0.5 text-[10.5px] font-semibold bg-[var(--pd-accent-soft)] text-[var(--pd-accent)] mb-1">
                          文中引用
                        </span>
                        <div className="text-[12.5px] font-semibold text-[var(--pd-ink)] leading-snug">
                          {link.note?.title ?? link.target}
                        </div>
                        {link.note && (
                          <button
                            type="button"
                            onClick={() => onPullRef({ kind: "note", id: link.note!.id ?? link.note!.path, title: link.note!.title }, currentTitle)}
                            className="mt-2 inline-flex items-center rounded-md px-2 py-0.5 text-[11.5px] font-medium bg-[var(--pd-ochre-soft)] text-[var(--pd-ochre)] hover:opacity-90"
                          >
                            拉出对照 →
                          </button>
                        )}
                      </div>
                    ))}
                  </aside>
                )}
              </div>
            </>
          )}
        </div>
      ) : (
        /* Paper Flip Side: Metadata, Stable ID, Backlinks */
        <div className="pd-back space-y-6">
          <div>
            <div className="text-[11.5px] text-[var(--pd-ink-3)] mb-1">纸张背面 · 元信息与双链</div>
            <h2 className="pd-serif text-[20px] font-bold text-[var(--pd-ink)]">{currentTitle}</h2>
          </div>

          {display && (
            <dl className="grid grid-cols-[96px_1fr] gap-y-2.5 gap-x-4 text-[13px]">
              <dt className="text-[var(--pd-ink-3)]">类型</dt>
              <dd className="m-0 text-[var(--pd-ink)]">{display.note.type}</dd>
              <dt className="text-[var(--pd-ink-3)]">路径</dt>
              <dd className="m-0 pd-mono text-xs text-[var(--pd-ink-2)] break-all">{display.note.path}</dd>
              {noteId && (
                <>
                  <dt className="text-[var(--pd-ink-3)]">稳定 ID</dt>
                  <dd className="m-0 flex items-center gap-2">
                    <code className="pd-mono text-xs">{noteId}</code>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(noteId).then(() => {
                          setCopied(true);
                          onSpeak(`已复制笔记 ID：${noteId}`);
                          setTimeout(() => setCopied(false), 1500);
                        });
                      }}
                      className="inline-flex items-center gap-1 rounded border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-2 py-0.5 text-[11px]"
                    >
                      {copied ? <Check className="h-3 w-3 text-[var(--pd-sage)]" /> : <Copy className="h-3 w-3" />}
                      <span>{copied ? "已复制" : "复制"}</span>
                    </button>
                  </dd>
                </>
              )}
            </dl>
          )}

          {(incomingNotes.length > 0 || incomingTasks.length > 0) && (
            <div>
              <div className="text-[11.5px] font-semibold text-[var(--pd-ink-3)] mb-2">反向链接</div>
              <div className="flex flex-wrap gap-2">
                {incomingNotes.map((link, idx) => (
                  <button
                    key={link.note.path + idx}
                    type="button"
                    onClick={() => {
                      setFlipped(false);
                      onPullRef({ kind: "note", id: link.note.id ?? link.note.path, title: link.note.title }, currentTitle);
                    }}
                    className="rounded-full border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-3 py-1 text-xs text-[var(--pd-ink)] hover:border-[var(--pd-edge-strong)]"
                  >
                    [[{link.note.title}]]
                  </button>
                ))}
                {incomingTasks.map(link => (
                  <button
                    key={link.task.id}
                    type="button"
                    onClick={() => {
                      setFlipped(false);
                      onPullRef({ kind: "task", id: link.task.id, title: link.task.title }, currentTitle);
                    }}
                    className="rounded-full border border-[var(--pd-edge)] bg-[var(--pd-paper)] px-3 py-1 text-xs text-[var(--pd-ink)] hover:border-[var(--pd-edge-strong)]"
                  >
                    任务 · {link.task.title}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
