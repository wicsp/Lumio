import { useEffect, useState } from "react";
import type { DeskTopic, TopicCommand, WorkTask } from "@lumio/schema";
import { errorText, type Client } from "../api.ts";
import { t } from "../i18n.ts";
import { saveFile } from "../library.ts";
import type { PaperRef } from "./state.ts";
import { exportTopic, topicFiles } from "./topic-files.ts";

type Change = (action: TopicCommand["action"]) => Promise<void>;

export function useTopicActions({ client, conversation, tasks, change, open, dirty }: {
  client: Client;
  conversation?: string;
  tasks: readonly WorkTask[];
  change: Change;
  open: boolean;
  dirty: ReadonlySet<string>;
}) {
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [undoId, setUndoId] = useState<string>();

  useEffect(() => {
    if (!open) {
      setError("");
      setUndoId(undefined);
    }
  }, [open]);

  async function run(id: string, action: () => Promise<void>) {
    if (pending) return;
    setPending(id);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(undefined);
    }
  }

  return {
    pending, error, undoId,
    canExport: !!conversation,
    download(topic: DeskTopic, papers: PaperRef[]) {
      if (!conversation) return;
      return run(topic.id, async () => {
        const snapshot = await topicFiles(client, conversation, topic, papers, tasks);
        saveFile(await exportTopic(client, topic, snapshot), topic.id + ".tar");
        if (snapshot.skipped.length) setError(t("{0} notes could not be read and will be omitted.", snapshot.skipped.length));
      });
    },
    archive(id: string, archived: boolean, onSuccess?: () => void) {
      if (dirty.size) return setError(t("Save your edits first."));
      return run(id, async () => {
        await change({ op: "archive", id, archived });
        setUndoId(archived ? id : undefined);
        onSuccess?.();
      });
    },
    close(topic: DeskTopic) {
      if (dirty.size) return setError(t("Save your edits first."));
      const message = t(
        "Close “{0}”? Its layout, watch settings and brief will be removed permanently. Notes, tasks and run history will be kept.",
        topic.title,
      );
      if (!window.confirm(message)) return;
      return run(topic.id, () => change({ op: "close", id: topic.id }));
    },
  };
}

export type TopicControls = ReturnType<typeof useTopicActions>;

export function TopicActions({ topic, papers, actions, disabled }: {
  topic: DeskTopic;
  papers: PaperRef[];
  actions: TopicControls;
  disabled?: boolean;
}) {
  const busy = !!actions.pending || disabled;
  return (
    <div className="pd-topic-actions" role="group" aria-label={topic.title} aria-busy={actions.pending === topic.id}>
      <button
        type="button"
        disabled={busy || !actions.canExport}
        title={t("Includes this desk’s discussion, linked notes, task summaries and published files. The download may contain private material.")}
        onClick={() => void actions.download(topic, papers)}
      >
        {t("Export")}
      </button>
      <button
        type="button"
        disabled={busy}
        title={t("Exclude this discussion from recall and automatic notes. Keep messages, shared notes and running tasks. Restore from the free desk.")}
        onClick={() => void actions.archive(topic.id, true)}
      >
        {t("Archive")}
      </button>
      <button type="button" disabled={busy} className="pd-topic-close" onClick={() => void actions.close(topic)}>
        {t("Close")}
      </button>
    </div>
  );
}
