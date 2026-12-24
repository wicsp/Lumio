import {useState} from "react";
import type {DeskTopic, WorkTask} from "@lumio/schema";
import {errorText, type Client} from "../api.ts";
import {saveFile} from "../library.ts";
import {t} from "../i18n.ts";
import type {PaperRef} from "./state.ts";
import {exportTopic, topicFiles, trashSelected, type TopicFiles} from "./topic-files.ts";

export function TopicFilesPanel({topic, papers, tasks, conversation, client, refresh}: {
  topic:DeskTopic; papers:PaperRef[]; tasks:readonly WorkTask[]; conversation?:string; client:Client; refresh():void;
}) {
  const [snapshot, show] = useState<TopicFiles>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [checked, select] = useState(new Set<string>());
  async function run(action: () => Promise<void>) {
    setBusy(true);
    fail("");
    try { await action(); } catch (e) { fail(errorText(e)); } finally { setBusy(false); }
  }
  const load = async () => {
    if (!conversation) return;
    select(new Set());
    show(undefined);
    show(await topicFiles(client, conversation, topic, papers, tasks));
  };
  const entries = snapshot && [...snapshot.documents.map(d => ({...d, disabled:d.id === topic.home, kind:t("Note")})),
    ...snapshot.tasks.map(task => ({...task, disabled:task.turn.reason === "working", kind:t("Task")}))];
  const remove = async () => {
    if (!snapshot || !checked.size || !window.confirm(t("Move {0} items to trash? Other topics may use them. You can restore them for 30 days.",checked.size))) return;
    try { await trashSelected(client,snapshot,checked); }
    finally { refresh(); select(new Set()); show(undefined); }
  };
  return <details className="mt-5 text-xs">
    <summary className="cursor-pointer">{t("Export or clean up this topic")}</summary>
    <fieldset disabled={busy} className="mt-2 space-y-2">
      <p>{t("Includes this desk’s discussion, linked notes, task summaries and published files. The download may contain private material.")}</p>
      <button className="btn btn-small" disabled={!conversation} onClick={()=>void run(load)}>{busy?t("Checking…"):t("Review contents")}</button>
      {error && <p role="alert">{error}</p>}
      {snapshot && <>
        <p>{t("{0} exchanges · {1} notes · {2} tasks · {3} files",snapshot.items.length,snapshot.documents.length,snapshot.tasks.length,snapshot.editions.size)}</p>
        {!!snapshot.skipped.length && <p role="alert">{t("{0} notes could not be read and will be omitted.",snapshot.skipped.length)}</p>}
        <button className="btn btn-small" onClick={()=>void run(async()=>saveFile(await exportTopic(client,topic,snapshot),topic.id+".tar"))}>{t("Download topic archive")}</button>
        <p>{t("Select items to move to the trash. The home note, running tasks and conversation are protected.")}</p>
        {entries?.map(({id,title,disabled,kind})=><label key={id} className="flex gap-2">
          <input type="checkbox" checked={checked.has(id)} disabled={disabled} onChange={e=>{
            const next = new Set(checked);
            if(e.target.checked) next.add(id); else next.delete(id);
            select(next);
          }}/>
          <span>{kind} · {title}</span>
        </label>)}
        <button className="btn btn-small" disabled={!checked.size} onClick={()=>void run(remove)}>{t("Move selected to trash ({0})",checked.size)}</button>
      </>}
    </fieldset>
  </details>;
}
