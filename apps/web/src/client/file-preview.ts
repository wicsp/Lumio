import { FileCitation } from "@lumio/schema";
import type { Client } from "./api.ts";
import { h, openDialog } from "./dom.ts";
import { t } from "./i18n.ts";

export async function readFilePreview(client: Pick<Client, "deviceFiles">, ref: string) {
  if (!ref.startsWith("file:") || !FileCitation.safeParse(ref).success) return;
  const [, device, key, revision] = ref.split(":") as [string, string, string, string];
  const result = await client.deviceFiles({ op: "read", device, key, revision });
  const state = result.coverage.find(item => item.device === device)?.state;
  if (state !== "ok") return { state };
  const file = result.files.find(f => f.ref === ref && f.key === key && f.revision === revision);
  return file && { state, file };
}

/** Never navigate to a file URL. Only a user click requests version-checked, read-only text. */
export async function previewFile(client: Client, ref: string, label: string) {
  const status = h("p", { role: "status" }, t("Loading…"));
  const content = h("pre", { class: "device-file-text", hidden: true });
  const dialog = openDialog(label, h("div", {}, status, content), [], { wide: true });
  const result = await readFilePreview(client, ref).catch(() => undefined);
  if (!dialog.open) return;
  const file = result?.file;
  if (!file) {
    status.textContent = result?.state === "offline" ? t("Source device is offline.")
      : result?.state === "changed" ? t("The source file has changed since it was cited.")
      : result?.state === "missing" ? t("The cited file is no longer at this source.")
      : t("File unavailable or changed");
    return;
  }
  const info = [file.source + " / " + file.name, file.bytes + " B", file.modified];
  if (file.text == null) info.push(t("Metadata only"));
  else {
    if (file.partial) info.push(t("Partial preview"));
    content.textContent = file.text;
    content.hidden = false;
  }
  status.textContent = info.join(" · ");
}
