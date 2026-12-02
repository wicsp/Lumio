import type { GitHubAccountCommand, GitHubAccountView, WorkProject } from "@lumio/schema";
import { errorText, type Client } from "./api.ts";
import { clear, confirmDialog, h, openDialog, select } from "./dom.ts";
import { t } from "./i18n.ts";
import { instanceSetupPanel } from "./instance-github.ts";

export const githubAccountPending = "lumio.github-account";
const settingsLink = () => h("a", { href: "#settings/github", class: "btn" }, t("GitHub settings"));
const button = (label: string, action: () => void) => h("button", { type:"button", class:"btn", onclick:action },label);

export function githubSettings(client: Client) {
  const element = h("section", { class:"props" }), message = h("p",{role:"alert",class:"form-error"});
  let revision = 0;
  const load = async (command?: GitHubAccountCommand) => {
    const turn = ++revision;
    try {
      const view = await client.githubAccount(command);
      if (turn !== revision) return;
      if (view.authorize_url) {
        sessionStorage.setItem(githubAccountPending,new URL(view.authorize_url).searchParams.get("state") + "/settings");
        location.assign(view.authorize_url);
        return;
      }
      clear(message);
      const controls = h("div",{class:"button-row"});
      clear(element, controls, message);
      if (view.status === "owner-required") {
        clear(controls, t("Open GitHub settings in an authorized owner session."));
        return;
      }
      if (view.status === "setup") {
        const initial = await client.instanceGitHub("settings");
        if (turn !== revision) return;
        element.prepend(instanceSetupPanel(client,"settings","https://github.com/",initial,()=>void load()));
      } else {
        if (view.login) element.prepend(h("strong",{},view.login));
        if (view.status === "unavailable") controls.append(button(t("Retry"),()=>void load()));
        else if (view.status !== "connected") controls.append(button(t(view.status === "reconnect" ? "Reconnect GitHub" : "Connect GitHub"),()=>void load({action:"connect"})));
        if (view.install_url) controls.append(h("a",{class:"btn",href:view.install_url,target:"_blank",rel:"noopener noreferrer"},t("Manage authorized repositories")));
        if (view.repositories.length) element.insertBefore(h("ul",{},...view.repositories.map(repo=>h("li",{},repo.name))), controls);
        if (view.status === "connected" && !view.repositories.length) element.prepend(h("p",{role:"status"},t("Choose repositories on GitHub to use them in Lumio.")));
        if (view.login || view.projects.length) controls.append(button(t("Disconnect GitHub"),async()=>{
          const names = view.projects.map(project=>project.title).join("、");
          if (await confirmDialog({title:t("Disconnect GitHub"),confirm:t("Disconnect GitHub"),danger:true,
            message:names ? t("These projects will stop publishing to GitHub: {0}",names) : t("Disconnect this Lumio instance from GitHub?")}))
            void load({action:"disconnect",fingerprint:view.fingerprint!});
        }));
      }
      const invite = button(t("Authorize another browser"),()=>void load({action:"invite"}));
      element.append(invite);
      if (view.ticket) {
        const url = new URL("/", location.origin);
        url.hash = "settings/github?join=" + view.ticket;
        element.append(h("label",{class:"field"},t("Open in your other signed-in browser within 10 minutes."),h("input",{readonly:true,value:url.href})));
      }
    } catch (error) { if (turn !== revision) return; clear(message,errorText(error),button(t("Retry"),()=>void load())); if (!element.contains(message)) element.append(message); }
  };
  const refresh = () => void load();
  const onFocus = () => { if (element.isConnected && location.hash === "#settings/github" && !element.querySelector("form")) refresh(); };
  window.addEventListener("focus",onFocus);
  window.addEventListener("lumio-github-updated",refresh);
  return { element, refresh, dispose() { revision++; window.removeEventListener("focus",onFocus); window.removeEventListener("lumio-github-updated",refresh); } };
}

export async function chooseGitHubRepository(client: Client, project: WorkProject, saved: (project: WorkProject)=>void) {
  const content = h("div",{class:"props"},t("Loading…"));
  const dialog = openDialog(t("Remote repository"),content,[]);
  const message = h("p",{role:"alert",class:"form-error"});
  try {
    const view: GitHubAccountView = await client.githubAccount();
    if (!dialog.open) return;
    const link = settingsLink();
    link.addEventListener("click",()=>dialog.close());
    clear(content);
    if (view.status === "connected" && view.repositories.length) {
      const current = view.repositories.find(repo => "https://github.com/" + repo.name === project.repo);
      const picker = select("github-repository", [["",t("Select a repository")],...view.repositories.map(repo=>[String(repo.id),repo.name] as [string,string])],current ? String(current.id) : "");
      const save = button(t("Save"),async()=>{
        save.disabled = true;
        try {
          const result = await client.selectGitHubRepository(project.id,{repository_id:Number(picker.value),expected_revision:project.revision});
          if (result.kind === "project") { saved(result.project); dialog.close(); }
        } catch(error) { clear(message,errorText(error)); save.disabled = false; }
      });
      save.disabled = !picker.value;
      picker.onchange = () => { save.disabled = !picker.value; };
      content.append(picker,save);
    }
    if (project.repo) content.append(button(t("Unlink repository"),async()=>{
      try {
        const result = await client.selectGitHubRepository(project.id,{repository_id:null,expected_revision:project.revision});
        if (result.kind === "project") { saved(result.project); dialog.close(); }
      } catch(error) { clear(message,errorText(error)); }
    }));
    content.append(link,message);
  } catch(error) { clear(content,errorText(error)); }
}
