import { type Client, errorText } from "./api.ts";
import { toast } from "./dom.ts";
import { dataUrl } from "./glance-view.ts";
import { IMAGE_UPLOAD_TYPES } from "@lumio/schema";

export type LibraryPdf = { id: string; blob: Blob; name: string };

export function saveFile(blob: Blob, name: string) {
  const anchor = document.createElement("a");
  anchor.download = name;
  anchor.href = URL.createObjectURL(blob);
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 30000);
}

// Scope requests and decoded previews to this login. No credentials in Markdown or src.
export function mountLibrary(root: HTMLElement, client: Client) {
  const pending = new Map<string, Promise<string>>();
  const load = (id: string) => client.artifactContent(id, { includePrivate: true, library: true });
  let active = true;
  const preview = (img: HTMLImageElement) => {
    const id = img.dataset.libraryImage;
    if (!id || img.hasAttribute("src")) return;
    let task = pending.get(id);
    if (!task) {
      task = load(id).then(async (res) => {
        const blob = await res.blob();
        if (!IMAGE_UPLOAD_TYPES.some((type) => type === blob.type)) throw Error();
        return dataUrl(blob);
      });
      pending.set(id, task);
      void task.finally(() => pending.delete(id)).catch(() => {});
    }
    void task
      .then((url) => {
        if (active && root.contains(img)) img.src = url;
      })
      .catch(() => {
        /* Keep the alt text and retry on click. */
      });
  };
  const visible = new IntersectionObserver(
    (entries) => {
      for (const entry of entries)
        if (entry.isIntersecting) {
          visible.unobserve(entry.target);
          preview(entry.target as HTMLImageElement);
        }
    },
    { rootMargin: "300px" },
  );
  const observe = (node: Node, added: boolean) => {
    if (!(node instanceof Element)) return;
    const selector = "img[data-library-image]";
    const visit = (element: Element) => (added ? visible.observe(element) : visible.unobserve(element));
    if (node.matches(selector)) visit(node);
    else node.querySelectorAll(selector).forEach(visit);
  };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      record.removedNodes.forEach((node) => observe(node, false));
      record.addedNodes.forEach((node) => observe(node, true));
    }
  });
  observer.observe(root, { subtree: true, childList: true });
  observe(root, true);
  const previews = new Set<HTMLDialogElement>();
  const download = async (event: MouseEvent) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-library-file]");
    const id = button?.dataset.libraryFile;
    if (!id) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      const res = await load(id);
      const blob = await res.blob();
      if (!active) return;
      const file = res.headers.get("Content-Disposition")?.split("UTF-8''")[1];
      const name = file ? decodeURIComponent(file) : id;
      const save = () => saveFile(blob, name);
      if (blob.type !== "application/pdf") return save();
      if (!root.contains(button) || button.dataset.libraryFile !== id) return;
      // Note sheets consume PDFs inline. Other surfaces keep the standalone viewer.
      if (!button.dispatchEvent(new CustomEvent<LibraryPdf>("lumio:read-pdf", {
        bubbles: true, cancelable: true, detail: { id, name, blob },
      }))) return;
      const { previewPdf } = await import("./pdf-preview.ts");
      if (!active) return;
      const dialog = previewPdf(blob, name, save);
      previews.add(dialog);
      dialog.addEventListener("close", () => previews.delete(dialog));
    } catch (cause) {
      if (active) toast(errorText(cause));
    }
  };
  root.addEventListener("click", download, true);
  return () => {
    active = false;
    for (const dialog of previews) dialog.close();
    observer.disconnect();
    visible.disconnect();
    root.removeEventListener("click", download, true);
  };
}
