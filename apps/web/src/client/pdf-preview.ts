import { h, openDialog } from "./dom.ts";
import { t } from "./i18n.ts";

export const pdfText = (value: string) => value.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();

export async function loadPdf(blob: Blob) {
  const { getDocument } = await import("unpdf/pdfjs");
  return getDocument({
    data: new Uint8Array(await blob.arrayBuffer()),
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    maxImageSize: 8000000,
  });
}

export type Pdf = Awaited<Awaited<ReturnType<typeof loadPdf>>["promise"]>;

export function pageViewport(page: Awaited<ReturnType<Pdf["getPage"]>>) {
  const base = page.getViewport({ scale: 1 });
  return page.getViewport({
    scale: Math.min(2400 / base.width, 3000 / base.height, Math.sqrt(3200000 / (base.width * base.height))),
  });
}

export function previewPdf(blob: Blob, name: string, save: () => void) {
  const canvas = h("canvas", { "aria-label": name });
  const status = h("span", { "aria-live": "polite" }, "…");
  const search = h("input", { type: "search", placeholder: t("Find in PDF"), "aria-label": t("Find in PDF") });
  const previous = h("button", { type: "button", class: "btn" }, t("Previous page"));
  const next = h("button", { type: "button", class: "btn" }, t("Next page"));
  const download = h("button", { type: "button", class: "btn btn-primary", onclick: save }, t("Download"));
  const dialog = openDialog(
    name,
    h("div", {}, h("div", { class: "pdf-tools" }, previous, status, next, search), canvas),
    [download],
    { wide: true },
  );
  dialog.classList.add("pdf-preview");
  if (document.fullscreenEnabled && canvas.requestFullscreen) {
    const present = h("button", { type:"button", class:"btn", onclick: () => {
      canvas.tabIndex = -1;
      canvas.focus();
      void canvas.requestFullscreen().catch(() => canvas.focus());
    } }, t("Full screen"));
    search.before(present);
  }
  let busy = true;
  const lock = () => {
    search.disabled = previous.disabled = next.disabled = busy = true;
  };
  lock();
  const load = async () => {
    if (!dialog.open) return;
    const task = await loadPdf(blob);
    const dispose = () => {
      void task.destroy().catch(() => {});
      canvas.width = 0;
    };
    if (!dialog.open) return dispose();
    dialog.addEventListener("close", dispose, { once: true });
    const pdf = await task.promise;
    let page = 1;
    const render = async (n: number) => {
      const p = await pdf.getPage(n);
      const viewport = pageViewport(p);
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await p.render({ canvas, viewport }).promise;
      p.cleanup();
      page = n;
      status.textContent = n + " / " + pdf.numPages;
      canvas.parentElement?.parentElement?.scrollTo(0, 0);
    };
    const find = async () => {
      const needle = pdfText(search.value);
      if (!needle) return;
      for (let i = 1; i <= pdf.numPages && dialog.open; i++) {
        const n = ((page + i - 1) % pdf.numPages) + 1;
        const p = await pdf.getPage(n);
        const text = (await p.getTextContent()).items.map((item) => ("str" in item ? item.str : "")).join("");
        p.cleanup();
        if (pdfText(text).includes(needle)) return render(n);
      }
      status.textContent = t("No matching page") + " · " + page + " / " + pdf.numPages;
    };
    const show = async (change: number | null) => {
      lock();
      try {
        if (change === null) await find();
        else await render(page + change);
      } catch {
        fail();
      } finally {
        busy = search.disabled = false;
        previous.disabled = page <= 1;
        next.disabled = page >= pdf.numPages;
      }
    };
    previous.onclick = () => void show(-1);
    next.onclick = () => void show(1);
    dialog.addEventListener("keydown", (e) => {
      // Keep Escape native to the modal and shortcuts out of the desk underneath.
      e.stopPropagation();
      if (busy) return;
      if (e.target === search) {
        if (e.key === "Enter") {
          e.preventDefault();
          void show(null);
        }
        return;
      }
      if (e.key === "ArrowRight") next.click();
      if (e.key === "ArrowLeft") previous.click();
    });
    await show(0);
  };
  const fail = () => {
    status.textContent = t("Cannot preview this PDF. Download it to open locally.");
  };
  void load().catch(fail);
  return dialog;
}
