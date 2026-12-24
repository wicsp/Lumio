import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Client } from "../api.ts";
import { t } from "../i18n.ts";
import { saveFile, type LibraryPdf } from "../library.ts";
import { loadPdf, pageViewport, previewPdf, type Pdf } from "../pdf-preview.ts";
import { useResource } from "./resources.ts";

// Only a ready, adjacent namesake can be offered as this edition's source.
async function sourceFor(client: Pick<Client, "artifact">, name: string, next?: string) {
  if (!next || !name.endsWith(".pdf")) return;
  const source = await client.artifact(next, { includePrivate: true }).catch(() => undefined);
  if (source?.status === "ready" && source.owner.module === "library" &&
      source.owner.name === name.slice(0, -4) + ".zip") return next;
}

export async function firstEdition(client: Pick<Client, "artifact">, ids: string[]) {
  for (const [index, id] of ids.entries()) {
    const file = await client.artifact(id, { includePrivate: true }).catch(() => undefined);
    if (file?.status !== "ready" || file.owner.module !== "library" || file.media_type !== "application/pdf") continue;
    const name = file.owner.name;
    return { id, name, source: await sourceFor(client, name, ids[index+1]) };
  }
}

export function useManuscript(client: Client, pane: RefObject<HTMLDivElement | null>, html: string) {
  const { ids, auto } = useMemo(() => {
    if (!html.includes("data-library-file=")) return {ids: [], auto: false};
    const template = document.createElement("template");
    template.innerHTML = html;
    const files = template.content.querySelectorAll<HTMLButtonElement>("button[data-library-file]");
    const links = Array.from(files).filter(el => !el.querySelector("img"));
    // A PDF cited in ordinary prose should remain a link until explicitly opened.
    const ids = links.map(el => el.dataset.libraryFile!);
    return { ids, auto: ids.length > 1 || template.content.textContent?.trim() === links[0]?.textContent?.trim() };
  }, [html]);
  const [picked, pick] = useState<LibraryPdf>();
  const selected = picked && ids.includes(picked.id) ? picked : undefined;
  const key = selected ? "pick/" + selected.id + "/" + ids[ids.indexOf(selected.id)+1] : auto ? ids.join("/") : "";
  const latest = useResource(key || undefined, 0, async () => selected
    ? { ...selected, source: await sourceFor(client, selected.name, ids[ids.indexOf(selected.id)+1]) }
    : firstEdition(client, ids), !!key);
  useEffect(() => {
    const node = pane.current;
    if (!node) return;
    const open = (event: Event) => {
      event.preventDefault();
      pick((event as CustomEvent<LibraryPdf>).detail);
      node.scrollTop = 0;
    };
    node.addEventListener("lumio:read-pdf", open);
    return () => node.removeEventListener("lumio:read-pdf", open);
  }, [pane]);
  useEffect(() => { pick(undefined); }, [ids[0]]);
  return latest.data ?? selected;
}

type Page = Awaited<ReturnType<Pdf["getPage"]>>;

// Keep PDF.js in charge of the exact appearance. SVG provides a selectable
// text layer in the same coordinates, including when a desk column resizes.
async function selectableText(page: Page) {
  const { Util } = await import("unpdf/pdfjs");
  const viewport = page.getViewport({ scale: 1 });
  const ns = "http://www.w3.org/2000/svg";
  const layer = document.createElementNS(ns, "svg");
  layer.setAttribute("viewBox", "0 0 " + viewport.width + " " + viewport.height);
  const { items } = await page.getTextContent();
  for (const item of items) {
    if (!("str" in item)) continue;
    if (!item.str || !item.width) {
      if (item.hasEOL) layer.append("\n");
      continue;
    }
    const [a, b, c, d, x, y] = Util.transform(viewport.transform, item.transform);
    const run = document.createElementNS(ns, "text");
    run.setAttribute("transform", "translate(" + x + " " + y + ") rotate(" + Math.atan2(b,a)*180/Math.PI + ")");
    run.setAttribute("textLength", String(item.width * viewport.scale));
    run.setAttribute("lengthAdjust", "spacingAndGlyphs");
    run.setAttribute("font-size", String(Math.hypot(c,d)));
    run.textContent = item.str + (item.hasEOL ? "\n" : "");
    layer.append(run);
  }
  return layer;
}

// The sheet owns the only vertical scrollbar. Keep page dimensions when
// evicting distant canvases, and serialize paints during a fast scroll.
export async function continuousPages(host: HTMLElement, pdf: Pdf, signal: AbortSignal) {
  const base = (await pdf.getPage(1)).getViewport({ scale: 1 });
  if (signal.aborted) return;
  const visible = new Set<HTMLElement>();
  const queue = new Set<HTMLElement>();
  let painting = false;
  let render: ReturnType<Page["render"]> | undefined;
  const paint = async () => {
    if (painting) return;
    painting = true;
    for (const slot of queue) {
      queue.delete(slot);
      let page: Page | undefined;
      try {
        page = await pdf.getPage(Number(slot.dataset.pdfPage));
        if (!visible.has(slot)) continue;
        const viewport = pageViewport(page);
        slot.style.aspectRatio = viewport.width + " / " + viewport.height;
        const canvas = document.createElement("canvas");
        canvas.setAttribute("aria-hidden", "true");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        render = page.render({ canvas, viewport });
        await render.promise;
        if (!visible.has(slot)) continue;
        slot.replaceChildren(canvas);
        const text = await selectableText(page).catch(() => undefined);
        if (text && visible.has(slot)) slot.append(text);
      } catch {
        if (visible.has(slot)) slot.textContent = t("This page could not be rendered.");
      } finally {
        render = undefined;
        page?.cleanup();
      }
    }
    painting = false;
  };
  const observer = new IntersectionObserver(entries => {
    if (signal.aborted) return;
    for (const entry of entries) {
      const slot = entry.target as HTMLElement;
      if (entry.isIntersecting) {
        visible.add(slot);
        queue.add(slot);
      } else {
        visible.delete(slot);
        queue.delete(slot);
        const canvas = slot.querySelector("canvas");
        if (canvas) canvas.width = 0;
        slot.replaceChildren();
      }
    }
    void paint();
  }, { root: host.closest(".pd-pane-content"), rootMargin: "480px 0px" });
  signal.addEventListener("abort", () => {
    observer.disconnect();
    queue.clear();
    visible.clear();
    render?.cancel();
    host.replaceChildren();
  }, { once: true });
  const pages = document.createDocumentFragment();
  for (let n = 1; n <= pdf.numPages; n++) {
    const slot = document.createElement("section");
    slot.dataset.pdfPage = String(n);
    slot.setAttribute("aria-label", t("Page {0} of {1}", n, pdf.numPages));
    slot.style.aspectRatio = base.width + " / " + base.height;
    pages.append(slot);
    observer.observe(slot);
  }
  host.replaceChildren(pages);
}

export function Manuscript({ client, file }: {
  client: Client;
  file: { id: string; name: string; source?: string; blob?: Blob };
}) {
  const host = useRef<HTMLDivElement>(null);
  const presentation = useRef<HTMLDialogElement | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  const [blob, setBlob] = useState<Blob>();
  const [failed, fail] = useState(false);
  const [loading, setLoading] = useState(true);
  const [zoom, setZoom] = useState(100);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let task: Awaited<ReturnType<typeof loadPdf>> | undefined;
    const read = async () => {
      const bytes = file.blob ?? await (await client.artifactContent(file.id, { includePrivate: true, library: true })).blob();
      if (signal.aborted) return;
      if (bytes.type !== "application/pdf") throw Error();
      setBlob(bytes);
      task = await loadPdf(bytes);
      if (signal.aborted) return task.destroy();
      const pdf = await task.promise;
      if (signal.aborted) return;
      await continuousPages(host.current!, pdf, signal);
      if (!signal.aborted) setLoading(false);
    };
    fail(false);
    setLoading(true);
    void read().catch(() => { if (!signal.aborted) fail(true); });
    return () => {
      controller.abort();
      presentation.current?.close();
      void task?.destroy().catch(() => {});
    };
  }, [client, file.id, file.blob, retry]);

  const save = () => { if (blob) saveFile(blob, file.name); };
  return <section className="pd-manuscript" aria-label={file.name}>
    <div className="pd-document-tools">
      <span title={file.name}>{file.name}</span>
      <button type="button" aria-label={t("Zoom out")} disabled={zoom <= 100} onClick={() => setZoom(zoom - 25)}>−</button>
      <button type="button" disabled={zoom === 100} onClick={() => setZoom(100)}>{zoom}%</button>
      <button type="button" aria-label={t("Zoom in")} disabled={zoom >= 250} onClick={() => setZoom(zoom + 25)}>+</button>
      <button type="button" disabled={!blob} onClick={() => {
        if (blob) presentation.current = previewPdf(blob, file.name, save);
      }}>{t("Present")}</button>
      <button type="button" disabled={!blob} onClick={save}>{t("Download PDF")}</button>
      {file.source && <button type="button" data-library-file={file.source}>{t("Download source")}</button>}
    </div>
    {loading && !failed && <div role="status">{t("Loading…")}</div>}
    {failed && <div role="alert">{t("Cannot preview this PDF. Download it to open locally.")}
      <button type="button" onClick={() => setRetry(v => v + 1)}>{t("Retry")}</button></div>}
    <div className="pd-page-strip"><div ref={host} style={{ width: zoom + "%" }} /></div>
  </section>;
}
