import { useState } from "react";
import type { DeskTopic, WorkTask } from "@lumio/schema";
import { errorText, type Client } from "../api.ts";
import { saveFile } from "../library.ts";
import { t } from "../i18n.ts";
import type { PaperRef } from "./state.ts";
import { exportTopic, topicFiles, trashSelected, type TopicFiles } from "./topic-files.ts";

export function TopicFilesPanel({
  topic,
  papers,
  tasks,
  conversation,
  client,
  refresh,
}: {
  topic: DeskTopic;
  papers: PaperRef[];
  tasks: readonly WorkTask[];
  conversation?: string;
  client: Client;
  refresh(): void;
}) {
  const [snapshot, show] = useState<TopicFiles>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [checked, select] = useState(new Set<string>());

  async function run(action: () => Promise<void>) {
    setBusy(true);
    fail("");
    try {
      await action();
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const load = async () => {
    if (!conversation) return;
    select(new Set());
    show(undefined);
    show(await topicFiles(client, conversation, topic, papers, tasks));
  };

  const entries = snapshot && [
    ...snapshot.documents.map(d => ({ ...d, disabled: d.id === topic.home, kind: t("Note") })),
    ...snapshot.tasks.map(task => ({ ...task, disabled: task.turn.reason === "working", kind: t("Task") })),
  ];

  const remove = async () => {
    if (
      !snapshot ||
      !checked.size ||
      !window.confirm(
        t("Move {0} items to trash? Other topics may use them. You can restore them for 30 days.", checked.size),
      )
    )
      return;
    try {
      await trashSelected(client, snapshot, checked);
    } finally {
      refresh();
      select(new Set());
      show(undefined);
    }
  };

  return (
    <details className="pd-disclosure">
      <summary>{t("Export or clean up this topic")}</summary>
      <fieldset disabled={busy} className="pd-disclosure-body text-[12.5px]">
        <p className="text-[12px] text-[var(--pd-ink-3)] leading-relaxed">
          {t("Includes this desk’s discussion, linked notes, task summaries and published files. The download may contain private material.")}
        </p>
        <div>
          <button type="button" className="pd-btn pd-btn-sm" disabled={!conversation} onClick={() => void run(load)}>
            {busy ? t("Checking…") : t("Review contents")}
          </button>
        </div>
        {error && <p role="alert" className="pd-alert">{error}</p>}
        {snapshot && (
          <div className="space-y-3 pt-1">
            <p className="pd-mono text-[11.5px] text-[var(--pd-ink-2)]">
              {t(
                "{0} exchanges · {1} notes · {2} tasks · {3} files",
                snapshot.items.length,
                snapshot.documents.length,
                snapshot.tasks.length,
                snapshot.editions.size,
              )}
            </p>
            {!!snapshot.skipped.length && (
              <p role="alert" className="pd-alert">
                {t("{0} notes could not be read and will be omitted.", snapshot.skipped.length)}
              </p>
            )}
            <div>
              <button
                type="button"
                className="pd-btn pd-btn-sm"
                onClick={() => void run(async () => saveFile(await exportTopic(client, topic, snapshot), topic.id + ".tar"))}
              >
                {t("Download topic archive")}
              </button>
            </div>
            <p className="text-[12px] text-[var(--pd-ink-3)] leading-relaxed">
              {t("Select items to move to the trash. The home note, running tasks and conversation are protected.")}
            </p>
            <div className="space-y-1.5">
              {entries?.map(({ id, title, disabled, kind }) => (
                <label key={id} className={`flex items-center gap-2 text-[12.5px] ${disabled ? "opacity-50" : "cursor-pointer"}`}>
                  <input
                    type="checkbox"
                    className="pd-checkbox"
                    checked={checked.has(id)}
                    disabled={disabled}
                    onChange={e => {
                      const next = new Set(checked);
                      if (e.target.checked) next.add(id);
                      else next.delete(id);
                      select(next);
                    }}
                  />
                  <span className="truncate">
                    <span className="text-[var(--pd-ink-3)] mr-1">{kind}</span>
                    {title}
                  </span>
                </label>
              ))}
            </div>
            <div>
              <button
                type="button"
                className="pd-btn pd-btn-danger pd-btn-sm"
                disabled={!checked.size}
                onClick={() => void run(remove)}
              >
                {t("Move selected to trash ({0})", checked.size)}
              </button>
            </div>
          </div>
        )}
      </fieldset>
    </details>
  );
}
