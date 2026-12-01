import type { InstanceGitHubCommand, InstanceGitHubView } from "@lumio/schema";
import type { Client } from "./api.ts";
import { errorText } from "./api.ts";
import { clear, field, h } from "./dom.ts";
import { t } from "./i18n.ts";

export const instancePendingKey = "lumio.github-instance";
export function instanceSetupPanel(client: Client, project: string, repository: string, initial: InstanceGitHubView,
  refresh: () => void) {
  const panel = h("div", { class: "props" });
  const notice = h("div", { class: "form-error", role: "alert" });
  const owner = h("input", { value: new URL(repository).pathname.split("/")[1], required: true, maxlength: 39 });
  const slug = h("input", { required: true, placeholder: "lumio-assistant", pattern: "[a-z0-9\\-]{1,100}" });
  const clientId = h("input", { required: true, autocomplete: "off", maxlength: 256 });
  const secret = h("input", { type: "password", required: true, autocomplete: "new-password", maxlength: 256 });
  const key = h("input", { type: "file", accept: ".pem", required: true });
  let busy = false;
  const run = async (command: InstanceGitHubCommand) => {
    if (busy) return;
    busy = true;
    for (const button of panel.querySelectorAll("button")) button.disabled = true;
    clear(notice);
    try {
      const view = await client.instanceGitHub(project, command);
      if (!panel.isConnected) return;
      const state = view.registration_state ?? (view.authorize_url && new URL(view.authorize_url).searchParams.get("state"));
      if (state) {
        sessionStorage.setItem(instancePendingKey, state + "/" + project);
        if (view.authorize_url) { location.assign(view.authorize_url); return; }
        location.assign("/github-app/register?state=" + encodeURIComponent(state));
      } else refresh();
    } catch (error) {
      clear(notice, errorText(error));
      if (command.action === "retry") refresh();
    } finally {
      busy = false;
      for (const button of panel.querySelectorAll("button")) button.disabled = false;
    }
  };
  const btn = (label: string, fn: () => void, primary = false) =>
    h("button", { type: "button", class: primary ? "btn btn-primary" : "btn", onclick: fn }, label);
  const org = h("input", { type: "checkbox" });
  const edit = (existing: boolean) => {
    const settings = h("a", { href: "https://github.com/settings/apps", target: "_blank", rel: "noopener noreferrer" }, t("Open GitHub App settings"));
    const updateLink = () => {
      const base = org.checked && /^[a-z\d-]{1,39}$/i.test(owner.value)
        ? "https://github.com/organizations/" + owner.value + "/settings/apps" : "https://github.com/settings/apps";
      settings.href = /^[a-z\d-]{1,100}$/.test(slug.value) ? base + "/" + slug.value : base;
    };
    slug.oninput = org.onchange = owner.oninput = updateLink;
    updateLink();
    const form = h("form", { class: "props", autocomplete: "off", onsubmit: async (event: Event) => {
      event.preventDefault();
      if (!existing) { await run({ action: "register", owner: owner.value.trim(), organization: org.checked }); return; }
      const file = key.files?.[0];
      if (!file || file.size > 16384) { clear(notice, t("Choose a GitHub PEM file under 16 KB.")); return; }
      try {
        const pem = await file.text();
        const credentials = { slug: slug.value.trim(), client: clientId.value.trim(), secret: secret.value.trim(), pem };
        await run({ action: "import", owner: owner.value.trim(), credentials });
      } catch { clear(notice, t("Could not read the selected private key.")); }
      finally { secret.value = ""; key.value = ""; }
    } }, field(t("GitHub App owner"), owner), h("label", { class: "check-field" }, org, t("Organization account")),
    existing && field(t("App name in the GitHub URL"), slug), existing && settings,
    existing && h("details", {}, h("summary", {}, t("Callback URL and permissions")),
      h("p", {}, "Callback URL · ", location.origin + "/"),
      h("p", {}, t("Contents and Pull requests require read and write access."))),
    existing && field("Client ID", clientId), existing && field("Client secret", secret),
    existing && field(t("Private key (.pem)"), key),
    h("div", { class: "button-row" }, h("button", { class: "btn btn-primary", type: "submit" },
      existing ? t("Verify existing app") : t("Continue to GitHub")), btn(t("Back"), show)));
    clear(panel, form, notice);
  };
  const show = () => {
    const messages = {
      unconfigured: t("Connect an app to this Lumio instance."), waiting: t("Waiting for GitHub. You can restart setup here."),
      "exchange-failed": t("Registration did not return credentials. If the app exists, connect it below."),
      "verify-failed": t("App verification failed. Check its owner, credentials and repository permissions."),
      "save-pending": t("Credentials received. Retry verification and saving on this Hub."),
      configured: t("GitHub App connected."), busy: t("Verifying the GitHub App…"),
    };
    clear(panel, h("p", { role: "status" }, messages[initial.status]));
    if (initial.status === "save-pending") panel.append(btn(t("Retry saving"), () => void run({ action: "retry" }), true));
    else if (initial.status !== "busy" && initial.status !== "configured") panel.append(h("div", { class: "button-row" },
      btn(t("Connect existing app"), () => edit(true), true), btn(t("Register new app"), () => edit(false))));
    panel.append(notice);
  };
  show();
  return panel;
}
