import { ReadingSources } from "./shared-reading.tsx";
import { VersionPanel } from "./version-panel.tsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaperAnnotation } from "@lumio/schema";
import { ArrowRight, Check, Copy, ExternalLink, Sparkles, X } from "lucide-react";
import { errorText, isConflict, type Session } from "../api.ts";
import { readingText, revealQuote } from "./paper-context.ts";
import { PaperSave } from "./paper-save.ts";
import { t, translated } from "../i18n.ts";
import { noteLinkTarget, renderMarkdown, safeExternalUrl } from "../utils/markdown.ts";
import { snapSelection, type SnappedSelection, type ViewportExcerpt } from "./fuzzy-selection.ts";
import { Manuscript, useManuscript } from "./manuscript.tsx";
import { NoteBody } from "./note-body.tsx";
import { readingBody } from "./reading-body.ts";
import { maybeStartBarDrag, SheetReorderHandle, usePaneScroll, type EditMemoryEntry, type SheetReorderProps } from "./pane-chrome.tsx";
import { useResource } from "./resources.ts";
import type { PaperRef } from "./state.ts";

const noteLabels: Record<string, string> = translated({
  paper: "Paper", source: "Source", idea: "Idea", experiment: "Experiment",
  post: "Post", "ai-note": "AI note", asset: "Asset", note: "Note",
});

export function NoteSheet({
  id,
  warm = false,
  session,
  revision,
  isReference,
  isFocused = true,
  isVisible = true,
  scrollKey,
  scrollMemory,
  editMemory,
  reorder,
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
  warm?: boolean;
  session: Session;
  revision: number;
  isReference?: boolean;
  isFocused?: boolean;
  isVisible?: boolean;
  scrollKey?: string;
  scrollMemory?: Map<string, number>;
  editMemory?: Map<string, EditMemoryEntry>;
  reorder?: SheetReorderProps;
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
  const note = useResource(`pd:note:${id}`, revision, () => client.show(id, { includePrivate: true }), true);
  const links = useResource(`pd:links:${id}`, revision, () => client.links(id, { includePrivate: true }), !warm);

  const noteId = note.data?.note.id;
  const editable = Boolean(
    !warm && !isReference &&
    noteId &&
    ["paper", "source", "idea", "experiment", "post", "ai-note", "asset"].includes(note.data?.note.type ?? ""),
  );

  const reading = useResource(
    editable && typeof client.sharedReading === "function" ? `pd:sources:${noteId}` : undefined,
    revision,
    () => client.sharedReading(noteId!),
    editable && !!client.sharedReading,
  );
  const doc = useResource(editable ? `pd:doc:${noteId}` : undefined, revision, () => client.knowledgeDocument(noteId!), editable);
  const imageHosting = useResource(editable ? "pd:img-origins" : undefined, revision, () => client.imageHostingSettings(), editable);
  const annotationsRes = useResource(
    noteId && !warm && !isReference ? `pd:ann:${noteId}` : undefined,
    revision,
    () => client.deskAnnotations(noteId!),
    Boolean(noteId && !warm && !isReference),
  );

  const effectiveScrollKey = scrollKey ?? `note:${id}`;
  const [flipped, setFlipped] = useState(false);
  const [editingBody, setEditingBody] = useState(() => Boolean(editMemory?.get(effectiveScrollKey)?.editing));
  const [titleDraft, setTitleDraft] = useState("");
  const [bodyDraft, setBodyDraft] = useState<string>();
  const [saveState, setSaveState] = useState<"" | "saving" | "saved" | "error">("");
  const [saveError, setSaveError] = useState("");
  const [copied, setCopied] = useState(false);
  const [localAnns, setLocalAnns] = useState<PaperAnnotation[]>();

  useEffect(() => {
    if (annotationsRes.data) setLocalAnns(annotationsRes.data.annotations);
  }, [annotationsRes.data]);

  const annotations = localAnns ?? annotationsRes.data?.annotations ?? [];
  const aiAnnotations = useMemo(() => annotations.filter(ann => ann.author === "ai"), [annotations]);
  const marginaliaRef = useRef<HTMLElement | null>(null);

  const paper = useRef<PaperSave | undefined>(undefined);
  const callbacks = useRef({ onDirty, onTitleResolved, onRefresh });
  callbacks.current = { onDirty, onTitleResolved, onRefresh };
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLElement | null>(null);
  const proseRef = useRef<HTMLDivElement | null>(null);
  const vpTimer = useRef<number | undefined>(undefined);
  const { titleScrolledOut, handleScroll } = usePaneScroll(
    scrollRef,
    titleRef,
    effectiveScrollKey,
    // Restore against the final header and editor, not the shorter read-only placeholder.
    Boolean(note.data && (!editable || doc.error || (doc.data && bodyDraft !== undefined))),
    scrollMemory,
  );

  useEffect(() => {
    if (!editMemory) return;
    const prev = editMemory.get(effectiveScrollKey);
    if (editingBody) {
      editMemory.set(effectiveScrollKey, { ...prev, editing: true });
    } else if (prev?.editing) {
      editMemory.set(effectiveScrollKey, { ...prev, editing: false });
    }
  }, [editMemory, effectiveScrollKey, editingBody]);

  const display = doc.data?.document ?? note.data;
  const html = useMemo(
    () => renderMarkdown(readingBody(display?.body ?? "", display?.note.title)),
    [display?.body, display?.note.title],
  );
  const manuscript = useManuscript(client, scrollRef, warm ? "" : html);
  const linkContext = display && { path: display.note.path, links: links.data };
  const currentTitle = titleDraft || display?.note.title || id;

  useEffect(() => {
    if (display && !warm) callbacks.current.onTitleResolved?.(display.note.title, display.note.id);
  }, [warm, display?.note.title, display?.note.id]);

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

  useEffect(() => () => window.clearTimeout(vpTimer.current), [isVisible, isFocused]);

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
  const sourceUrl = typeof display?.frontmatter.url === "string" ? safeExternalUrl(display.frontmatter.url) : undefined;

  function captureFuzzySelection() {
    if (!noteId || !onSelectContext || !isVisible) return;
    const sel = window.getSelection();
    const raw = sel?.toString().trim() ?? "";
    if (raw.length < 2 || raw.length > 800) return;
    if (!sel?.rangeCount) return;
    const scope = sel.getRangeAt(0).commonAncestorContainer;
    const inPdf = Boolean(scrollRef.current?.querySelector(".pd-page-strip")?.contains(scope));
    if (!inPdf && !proseRef.current?.contains(scope)) return;
    const start = sel.getRangeAt(0).startContainer;
    const block = (start.nodeType === Node.ELEMENT_NODE ? start as Element : start.parentElement)?.closest("p, li, blockquote, [data-pdf-page]");
    const snapped = snapSelection(block?.textContent ?? proseRef.current?.textContent ?? "", raw);
    onSelectContext({
      docId: noteId,
      docTitle: currentTitle,
      raw: snapped.raw,
      sentence: snapped.sentence,
      paragraph: snapped.paragraph,
      granularity: inPdf ? "raw" : snapped.defaultGranularity,
    });
  }

  const captureRef = useRef(captureFuzzySelection);
  captureRef.current = captureFuzzySelection;
  useEffect(() => {
    if (!noteId || !onSelectContext || !isVisible || flipped || editingBody) return;
    let timer: number | undefined;
    const onSelectionChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => captureRef.current(), 140);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [noteId, onSelectContext, isVisible, flipped, editingBody]);

  // Viewport awareness: report the top visible paragraph(s) for whichever pane is focused (left or right).
  const reportViewport = useCallback(() => {
    if (!isFocused || !isVisible || !noteId || !onViewportContext || !scrollRef.current || !proseRef.current) return;
    if (scrollRef.current.closest("[inert]")) return;
    const containerRect = scrollRef.current.getBoundingClientRect();
    const blocks = scrollRef.current.querySelectorAll("[data-pdf-page], [data-reading] :is(p, h1, h2, h3, li, blockquote)");
    const visible: string[] = [];
    for (const el of blocks) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > containerRect.top + 36 && rect.top < containerRect.bottom - 90) {
        const text = readingText(el, containerRect).replace(/\s+/g, " ").trim();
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
  }, [isFocused, isVisible, noteId, currentTitle, onViewportContext]);

  useEffect(() => {
    if (!isFocused || !isVisible) return;
    const timer = window.setTimeout(reportViewport, 120);
    return () => window.clearTimeout(timer);
  }, [reportViewport, isFocused, isVisible, display?.body, manuscript?.id, flipped, editingBody]);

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
        handleScroll();
        if (vpTimer.current) window.clearTimeout(vpTimer.current);
        vpTimer.current = window.setTimeout(reportViewport, 180);
      }}
    >
      {/* Unified Sticky Sheet Header Bar — never repeats the big title until it scrolls out */}
      <div
        onPointerDown={e => maybeStartBarDrag(e, reorder)}
        className={`pd-sheet-bar pd-paper-actions ${titleScrolledOut && !flipped ? "is-scrolled" : ""} ${reorder && reorder.total >= 2 ? "is-draggable" : ""}`}
      >
        <div className="pd-sheet-meta">
          <SheetReorderHandle reorder={reorder} />
          {titleScrolledOut && !flipped ? (
            <span className="pd-sheet-sticky-title" title={currentTitle}>{currentTitle}</span>
          ) : (
            <>
              {isReference && sourceTitle && (
                <span className="pd-tag is-ochre truncate">参考 · {sourceTitle}</span>
              )}
              <span className="shrink-0">{noteLabels[display?.note.type ?? "note"] ?? display?.note.type}</span>
              {sourceUrl && (
                <a
                  href={sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[var(--pd-accent)] hover:underline"
                >
                  <ExternalLink size={12} strokeWidth={1.6} />
                  <span>{t("Open original link")}</span>
                </a>
              )}
            </>
          )}
        </div>

        <div className="pd-sheet-actions">
          {!isReference && !flipped && aiAnnotations.length > 0 && (
            <button
              type="button"
              onClick={() => marginaliaRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })}
              className="pd-sheet-action pd-marginalia-jump is-active"
            >
              <Sparkles size={12} strokeWidth={1.6} />
              <span>边注 {aiAnnotations.length}</span>
            </button>
          )}
          {saveState === "saving" && <span className="text-[11.5px] text-[var(--pd-ink-4)] mr-1">保存中…</span>}
          {saveState === "saved" && <span className="text-[11.5px] text-[var(--pd-sage)] mr-1">已保存</span>}
          {editable && doc.data && (
            <VersionPanel
              key={noteId}
              session={session}
              note={noteId}
              revision={doc.data.revision}
              blocked={editingBody || saveState === "saving" || !!paper.current?.writer.dirty}
              refresh={onRefresh}
            />
          )}
          {editable && doc.data && !flipped && (
            <button
              type="button"
              onClick={() => editingBody ? void finishEditing() : setEditingBody(true)}
              className={`pd-sheet-action ${editingBody ? "is-active" : ""}`}
            >
              {manuscript ? (editingBody ? t("Read document") : t("Edit notes")) : (editingBody ? t("Preview") : t("Edit"))}
            </button>
          )}
          <button
            type="button"
            onClick={() => setFlipped(v => !v)}
            className={`pd-sheet-action ${flipped ? "is-active" : ""}`}
          >
            {flipped ? "正面" : "翻面"}
          </button>
          {isReference ? (
            <>
              {onPromote && (
                <button type="button" onClick={onPromote} className="pd-sheet-action is-ochre">
                  升为主文档
                </button>
              )}
              {onCloseRef && (
                <button type="button" onClick={onCloseRef} className="pd-sheet-action" aria-label={t("Close")}>
                  <X size={14} strokeWidth={1.6} />
                </button>
              )}
            </>
          ) : (
            canPutAway && onPutAway && (
              <button
                type="button"
                onClick={onPutAway}
                title="仅移出当前桌面，不删除知识库文件"
                className="pd-sheet-action"
              >
                收离桌面
              </button>
            )
          )}
        </div>
      </div>

      {!flipped ? (
        <div className="pd-front">
          {note.loading && !display && <p className="text-[13.5px] text-[var(--pd-ink-3)]">{t("Loading…")}</p>}
          {note.error !== undefined && (
            <p role="alert" className="pd-alert mb-4">
              {errorText(note.error)}
            </p>
          )}
          {saveError && (
            <p role="alert" className="pd-alert mb-4">
              {saveError}
            </p>
          )}

          {display && (
            <>
              {editable && doc.data ? (
                <input
                  ref={el => { titleRef.current = el; }}
                  value={bodyDraft === undefined ? display.note.title : titleDraft}
                  onChange={e => {
                    const next = e.target.value;
                    paper.current?.change(next, bodyDraft ?? display.body);
                    onTitleResolved?.(next || display.note.title);
                  }}
                  onBlur={() => void paper.current?.flush()}
                  onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
                  className="pd-title-input"
                  aria-label={t("Title")}
                />
              ) : (
                <h1 ref={el => { titleRef.current = el; }} className="pd-doc-title mb-3">
                  {display.note.title}
                </h1>
              )}

              {manuscript && !editingBody && (
                <div className="mt-4" onMouseUp={captureFuzzySelection} onTouchEnd={captureFuzzySelection}>
                  <Manuscript key={manuscript.id} client={client} file={manuscript} />
                </div>
              )}

              {/* Scheme A: Fixed comfortable reading column + reserved margin whitespace -> 0px reflow */}
              <div className="pd-body-grid mt-6">
                <div className="min-w-0">
                  {editingBody && editable && noteId && bodyDraft !== undefined ? (
                    <div className="space-y-3">
                      <div className="pd-editor-host pt-2 border-t border-[var(--pd-edge)]">
                        <NoteBody
                          client={client}
                          id={noteId}
                          title={titleDraft}
                          value={bodyDraft}
                          imageOrigins={imageOrigins}
                          initialSelection={
                            editMemory?.get(effectiveScrollKey)?.anchor !== undefined
                              ? {
                                  anchor: editMemory.get(effectiveScrollKey)!.anchor!,
                                  head: editMemory.get(effectiveScrollKey)!.head ?? editMemory.get(effectiveScrollKey)!.anchor!,
                                }
                              : undefined
                          }
                          onSelectionChange={sel => {
                            if (!editMemory) return;
                            const prev = editMemory.get(effectiveScrollKey);
                            editMemory.set(effectiveScrollKey, { editing: prev?.editing ?? true, anchor: sel.anchor, head: sel.head });
                          }}
                          onChange={(next, composing) => {
                            paper.current?.change(titleDraft, next, composing);
                          }}
                          linkContext={linkContext!}
                          open={ref => onPullRef({ kind: "note", id: ref }, currentTitle)}
                          save={() => void paper.current?.flush()}
                        />
                      </div>
                      <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--pd-edge)]">
                        <button
                          type="button"
                          onClick={() => void finishEditing()}
                          className="pd-btn pd-btn-primary pd-btn-sm"
                        >
                          完成编辑
                        </button>
                      </div>
                    </div>
                  ) : display.body?.trim() ? (
                    <div
                      ref={proseRef}
                      data-reading=""
                      className="pd-markdown"
                      onDoubleClick={event => {
                        if (editable) {
                          setEditingBody(true);
                          return;
                        }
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
                      dangerouslySetInnerHTML={{ __html: html }}
                      onClick={event => {
                        const link = (event.target as Element).closest<HTMLElement>("[data-note],[data-resource]");
                        if (!link) return;
                        event.preventDefault();
                        const targetNote = noteLinkTarget(link.dataset, linkContext);
                        if (targetNote) onPullRef({ kind: "note", id: targetNote }, currentTitle);
                      }}
                    />
                  ) : editable ? (
                    <button
                      type="button"
                      onClick={() => setEditingBody(true)}
                      className="w-full py-8 text-left text-[15px] text-[var(--pd-ink-4)] hover:text-[var(--pd-ink-2)] transition-colors"
                    >
                      点击此处开始书写…
                    </button>
                  ) : (
                    <p className="text-[14px] text-[var(--pd-ink-3)]">暂无正文。</p>
                  )}

                  {!editingBody && reading.data && (
                    <ReadingSources key={noteId} data={reading.data} open={refId => onPullRef({ kind: "note", id: refId }, currentTitle)} />
                  )}

                  {annotations.some(a => a.author !== "ai") && (
                    <details className="pd-disclosure mt-8">
                      <summary>{t("Earlier annotations")}</summary>
                      <div className="pd-disclosure-body space-y-3">
                        {annotations
                          .filter(a => a.author !== "ai")
                          .map(a => (
                            <div
                              key={a.id}
                              data-pd-annotation={noteId}
                              data-pd-body={a.body}
                              className="border-l-2 border-[var(--pd-ochre)] pl-3.5 space-y-1 text-[13px]"
                            >
                              <button
                                type="button"
                                className="text-left text-[12px] text-[var(--pd-ochre)] hover:underline"
                                onClick={() => proseRef.current && revealQuote(proseRef.current, a.anchor)}
                              >
                                {a.anchor.exact}
                              </button>
                              <p className="whitespace-pre-wrap text-[var(--pd-ink)]">{a.body}</p>
                              <button
                                type="button"
                                className="text-[11.5px] text-[var(--pd-ink-3)] hover:text-[var(--pd-crimson)]"
                                onClick={() => void removeAnnotation(a.id)}
                              >
                                {t("Delete")}
                              </button>
                            </div>
                          ))}
                      </div>
                    </details>
                  )}
                </div>

                {/* Scholarly Marginalia Column */}
                {!isReference && (
                  <aside ref={marginaliaRef} className="pd-marginalia space-y-5" aria-label={t("AI suggestions")}>
                    {aiAnnotations.map(ann => (
                        <div
                          key={ann.id}
                          data-pd-annotation={noteId}
                          data-suggestion={ann.author === "ai" ? ann.id : undefined}
                          data-pd-body={ann.body}
                          className="pd-marginalia-item group space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--pd-accent)]">
                              <Sparkles size={11} strokeWidth={1.7} />
                              边注
                            </span>
                            <button
                              type="button"
                              onClick={() => void removeAnnotation(ann.id)}
                              aria-label="移除批注"
                              className="pd-touch-icon rounded-md p-0.5 text-[var(--pd-ink-4)] opacity-60 group-hover:opacity-100 hover:text-[var(--pd-crimson)] transition-opacity"
                            >
                              <X size={13} strokeWidth={1.6} />
                            </button>
                          </div>
                          <button
                            type="button"
                            className="block text-left text-[11.5px] text-[var(--pd-ink-3)] line-clamp-2 hover:text-[var(--pd-ink)] hover:underline"
                            disabled={editingBody}
                            onClick={() => {
                              if (!proseRef.current || !revealQuote(proseRef.current, ann.anchor)) {
                                onSpeak("无法唯一定位原文，摘录可能已修改或重复。");
                              }
                            }}
                          >
                            「{ann.anchor.exact}」
                          </button>
                          {ann.title && (
                            <div className="text-[12.5px] font-semibold text-[var(--pd-ink)] leading-snug">
                              {ann.title}
                            </div>
                          )}
                          <div className="text-[12.5px] text-[var(--pd-ink-2)] leading-relaxed">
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
                              className="pd-link-btn !text-[12px] !text-[var(--pd-ochre)]"
                            >
                              <span>拉出对照</span>
                              <ArrowRight size={12} strokeWidth={1.6} />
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
        /* Paper Flip Side: Clean Editorial Metadata & Backlinks */
        <div className="pd-back space-y-6">
          <div className="space-y-1">
            <div className="text-[11.5px] font-medium text-[var(--pd-ink-3)]">纸张背面 · 元信息与双链</div>
            <h2 className="pd-sheet-title">{currentTitle}</h2>
          </div>

          {display && (
            <dl className="divide-y divide-[var(--pd-edge)] border-y border-[var(--pd-edge)] text-[13px]">
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">类型</dt>
                <dd className="m-0 text-[var(--pd-ink)]">{display.note.type}</dd>
              </div>
              <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3">
                <dt className="text-[var(--pd-ink-3)]">路径</dt>
                <dd className="m-0 pd-mono text-[12px] text-[var(--pd-ink-2)] break-all">{display.note.path}</dd>
              </div>
              {noteId && (
                <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-4 py-3 items-center">
                  <dt className="text-[var(--pd-ink-3)]">稳定 ID</dt>
                  <dd className="m-0 flex flex-wrap items-center gap-2">
                    <code className="pd-mono text-[12px] text-[var(--pd-ink)]">{noteId}</code>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(noteId).then(() => {
                          setCopied(true);
                          onSpeak(`已复制笔记 ID：${noteId}`);
                          setTimeout(() => setCopied(false), 1500);
                        });
                      }}
                      className="pd-btn pd-btn-sm !h-6 !px-2 !text-[11.5px]"
                    >
                      {copied ? <Check size={12} strokeWidth={1.7} className="text-[var(--pd-sage)]" /> : <Copy size={12} strokeWidth={1.6} />}
                      <span>{copied ? "已复制" : "复制"}</span>
                    </button>
                  </dd>
                </div>
              )}
            </dl>
          )}

          {(incomingNotes.length > 0 || incomingTasks.length > 0) && (
            <section className="space-y-3">
              <div className="pd-section-label">反向链接</div>
              <div className="flex flex-wrap gap-2">
                {incomingNotes.map((link, idx) => (
                  <button
                    key={link.note.path + idx}
                    type="button"
                    onClick={() => {
                      setFlipped(false);
                      onPullRef({ kind: "note", id: link.note.id ?? link.note.path, title: link.note.title }, currentTitle);
                    }}
                    className="pd-btn pd-btn-sm rounded-full"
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
                    className="pd-btn pd-btn-sm rounded-full"
                  >
                    任务 · {link.task.title}
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
