import type { PersonalProposal } from "@lumio/schema";
import { personalDateTime, personalSchedule } from "../personal-format.ts";
import { useEffect, useState } from "react";
import { History, Paperclip, X } from "lucide-react";
import type { InputItem, InputProgress } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { t } from "../i18n.ts";
import { newRequestId } from "../commands.ts";

type Upload = { file: File; index: number; request_id: string };
export function useMaterials({ client }: Session, onCue: (text: string) => void) {
  const [files, setFiles] = useState<File[]>([]);
  const [failed, setFailed] = useState<Upload[]>([]);
  const [revision, refresh] = useState(0);
  const update = () => refresh((v) => v + 1);
  function attach(list: FileList) {
    const added = Array.from(list);
    if (files.length + added.length > 8) {
      onCue(t("Attach up to eight files."));
      return;
    }
    setFiles([...files, ...added]);
  }
  async function upload(item: Upload) {
    const { file, index, request_id } = item;
    try {
      if (file.size > 8388608 || !file.size) throw new Error(t("Choose a nonempty file up to 8 MB."));
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]!);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      await client.submitMaterial({ name: file.name, data, index, request_id });
      setFailed((list) => list.filter((f) => f !== item));
    } catch (e) {
      setFailed((list) => (list.includes(item) ? list : [...list, item]));
      onCue(file.name + " · " + errorText(e));
    } finally {
      update();
    }
  }
  async function submit(request_id: string) {
    setFiles([]);
    await Promise.all(files.map((file, index) => upload({ file, index, request_id })));
  }
  const button = (
    <button
      type="button"
      title={t("Attach files")}
      aria-label={t("Attach files")}
      className="text-[var(--pd-ink-2)]"
      onClick={() => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.accept = ".md,.markdown,.txt,.html,.htm,.pdf,.png,.jpg,.jpeg";
        input.onchange = () => {
          if (input.files) attach(input.files);
        };
        input.click();
      }}
    >
      <Paperclip size={16} />
    </button>
  );
  const chips = (files.length > 0 || failed.length > 0) && (
    <div className="flex gap-2 flex-wrap max-w-full text-xs rounded-lg bg-[var(--pd-paper)] shadow-sm p-2">
      {files.map((file, i) => (
        <button
          type="button"
          key={i}
          className="truncate max-w-full"
          onClick={() => setFiles(files.filter((_, n) => n !== i))}
        >
          {file.name} ×
        </button>
      ))}
      {failed.map((item) => (
        <span key={item.request_id + item.index} className="flex gap-1 max-w-full text-[var(--pd-crimson)]">
          <button type="button" className="truncate" onClick={() => void upload(item)}>
            {item.file.name} · {t("Retry upload")}
          </button>
          <button type="button" aria-label={t("Dismiss")} onClick={() => setFailed((list) => list.filter((f) => f !== item))}>
            <X size={14} />
          </button>
        </span>
      ))}
    </div>
  );
  return { files, attach, button, chips, submit, revision, update };
}
function label(item: InputItem) {
  const kind =
    item.detail === "hypothesis"
      ? t("Hypothesis")
      : {
          file: t("File"),
          link: t("Material"),
          schedule: t("Reminder"),
          task: t("Task"),
          discussion: t("Discussion"),
          collection: t("Collection"),
          note: t("Note"),
        }[item.kind];
  const state = {
    pending: t("Processing"),
    ready: t("Saved"),
    failed: t("Failed"),
    approval: t("Awaiting approval"),
    sync: t("Sync pending"),
    conflict: t("Conflict"),
    unknown: t("Verify outcome"),
    expired: t("Expired"),
    rejected: t("Rejected"),
    stored: t("Original stored"),
  }[item.state];
  const failure = item.detail==="fetch_failed"?"抓取失败":item.detail==="timeout"?"抓取超时":
    item.detail==="extract_failed"?"解析失败":item.detail==="login_required"?"需要登录":undefined;
  const title = item.kind==="link" && item.name ? item.name.slice(0,48) : kind;
  return title + " · " + (item.state==="failed" && failure ? failure : state);
}
export function InputReceipts({
  session,
  revision,
  busy,
  open,
  chat,
  notify,
}: {
  session: Session;
  revision: number;
  busy: boolean;
  open(id: string): void;
  chat(): void;
  notify(text: string): void;
}) {
  const [review, setReview] = useState<PersonalProposal>();
  const [saving, setSaving] = useState(false);
  async function decide(decision: "approve" | "reject") {
    if (!review || saving || !session.hub.personalDecide) return;
    setSaving(true);
    try {
      await session.hub.personalDecide({ proposal: review.id, decision });
      setReview(undefined);
      reload((v) => v + 1);
    } catch (e) {
      notify(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  const [groups, setGroups] = useState<InputProgress>([]);
  const [expanded, setExpanded] = useState(false);
  const [counter, reload] = useState(0);
  const { client } = session;
  useEffect(() => {
    if (!client.inputProgress) return;
    let disposed = false,
      timer: number;
    const load = async () => {
      let pending = false;
      try {
        const rows = await client.inputProgress();
        if (disposed) return;
        setGroups(rows);
        pending = rows.some((g) => g.items.some((i) => ["pending", "sync"].includes(i.state)));
      } catch {
        /* Older Hubs have no projection. */
      }
      if (!disposed && (expanded || busy || pending)) timer = window.setTimeout(load, busy ? 2100 : 7000);
    };
    const refresh = () => reload((v) => v + 1);
    void load();
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [client, revision, busy, expanded, counter]);
  async function act(id: string, item: InputItem, download = false) {
    try {
      if (item.proposal && session.hub.personalView) {
        const pending = (await session.hub.personalView())?.proposals.find(
          (p) => p.id === item.proposal && p.status === "pending",
        );
        setReview(pending);
        document.querySelector(".pd-input-list")?.scrollTo(0, 0);
        reload((v) => v + 1);
        return;
      }
      if (download && item.file !== undefined) {
        const file = await client.deskFile(id, item.file);
        const url = URL.createObjectURL(
          new Blob([Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0))], { type: "application/octet-stream" }),
        );
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        return;
      }
      if (item.state === "failed" && item.capture) {
        const current = await client.getCapture(item.capture);
        if (current.state === "failed")
          await client.captureCommand(item.capture, {
            request_id: newRequestId("retry"),
            expected_revision: current.revision,
            action: { op: "retry" },
          });
      } else if (item.state === "failed" && item.collection) await client.retryCollection(item.collection);
      else if (item.note) open(item.note);
      else chat();
      reload((v) => v + 1);
    } catch (e) {
      notify(errorText(e));
    }
  }
  const operation = review?.operation.args.operation;
  const args = operation?.args;
  const first = groups[0];
  if (!first) return null;
  const summary = first.items
    .filter((i) => i.kind !== "discussion" || first.items.length === 1)
    .map(label)
    .join("  ·  ");
  return (
    <div className="max-w-full text-xs rounded-xl bg-[var(--pd-paper)] border border-[var(--pd-edge)] text-[var(--pd-ink-2)] shadow-sm">
      <button
        type="button"
        className="flex items-center max-w-full px-3 py-1.5 gap-2"
        aria-expanded={expanded}
        title={t("Recent inputs")}
        onClick={() => {
          setReview(undefined);
          setExpanded(!expanded);
        }}
      >
        <History size={13} className="shrink-0" />
        <span className="truncate" aria-live="polite">
          {summary}
        </span>
        <span>{expanded ? "⌄" : "⌃"}</span>
      </button>
      {expanded && (
        <div className="pd-input-list px-3 pb-2 overflow-y-auto max-h-[32vh] divide-y divide-[var(--pd-edge)]">
          {review && args && (
            <div className="sticky top-0 bg-[var(--pd-paper)] p-2 space-y-2">
              <strong>{"title" in args ? args.title : "content" in args ? args.content : operation?.op}</strong>
              <div>
                {"schedule" in args && args.schedule
                  ? personalSchedule(args.schedule)
                  : "due" in args && args.due
                    ? personalDateTime(args.due)
                    : ""}
              </div>
              <details>
                <summary>{t("Details")}</summary>
                <pre className="whitespace-pre-wrap break-all">{JSON.stringify(operation, null, 2)}</pre>
              </details>
              <div className="flex gap-5">
                <button type="button" disabled={saving} onClick={() => void decide("approve")}>
                  {t("Approve")}
                </button>
                <button type="button" disabled={saving} onClick={() => void decide("reject")}>
                  {t("Reject")}
                </button>
                <button type="button" onClick={() => setReview(undefined)}>
                  {t("Close")}
                </button>
              </div>
            </div>
          )}
          {groups.map((g) => (
            <div key={g.request_id} className="py-2 space-y-1">
              <time className="text-[var(--pd-ink-3)]">{new Date(g.created).toLocaleString()}</time>
              {g.items.map((i, k) => (
                <div className="flex items-center gap-2" key={k}>
                  <button
                    type="button"
                    className="text-left flex-1 hover:underline break-words"
                    onClick={() => void act(g.request_id, i)}
                  >
                    {i.name && i.name + " · "}
                    {label(i)} {i.state === "failed" && (i.capture || i.collection) ? t("Retry") : i.note ? "↗" : ""}
                  </button>
                  {i.file !== undefined && (
                    <button type="button" onClick={() => void act(g.request_id, i, true)}>
                      {t("Download")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
