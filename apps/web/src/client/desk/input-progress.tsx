import type { PersonalProposal } from "@lumio/schema";
import { personalDateTime, personalSchedule } from "../personal-format.ts";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, History, Paperclip, X } from "lucide-react";
import type { InputItem, InputProgress } from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { t } from "../i18n.ts";
import { newRequestId } from "../commands.ts";

export function useMaterials(onCue: (text: string) => void) {
  const [files, setFiles] = useState<File[]>([]);

  function attach(list: FileList) {
    const added = Array.from(list);
    if (files.length + added.length > 8) {
      onCue(t("Attach up to eight files."));
      return;
    }
    setFiles([...files, ...added]);
  }

  const button = (
    <button
      type="button"
      title={t("Attach files")}
      aria-label={t("Attach files")}
      className="pd-icon-btn !w-8 !h-8 rounded-full"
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
      <Paperclip size={16} strokeWidth={1.6} />
    </button>
  );

  const chips = files.length > 0 && (
    <div className="pd-whisper-card !py-2 !px-2.5 flex gap-1.5 flex-wrap max-w-full">
      {files.map((file, i) => (
        <button
          type="button"
          key={i}
          className="pd-tag max-w-full hover:bg-[var(--pd-active)] transition-colors"
          onClick={() => setFiles(files.filter((_, n) => n !== i))}
        >
          <span className="truncate">{file.name}</span>
          <X size={11} strokeWidth={1.7} className="shrink-0" />
        </button>
      ))}
    </div>
  );

  return {
    files,
    attach,
    button,
    chips,
    clear: () => setFiles(list => list.filter(f => !files.includes(f))),
  };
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
  const failure =
    item.detail === "fetch_failed"
      ? "抓取失败"
      : item.detail === "timeout"
        ? "抓取超时"
        : item.detail === "extract_failed"
          ? "解析失败"
          : item.detail === "login_required"
            ? "需要登录"
            : undefined;
  return (item.name ?? kind) + " · " + (item.state === "failed" && failure ? failure : state);
}

export function receiptStatus(group?: InputProgress[number]) {
  const items = group?.items.filter(i => i.kind !== "discussion");
  if (!items?.length) return;
  if (items.some(i => ["failed", "unknown", "conflict", "approval"].includes(i.state))) return "attention";
  if (items.every(i => i.state === "ready" || i.state === "stored")) return "saved";
}

export function useInputHistory({ client }: Session, revision: number, request: string | undefined, trayOpen: boolean) {
  const [saved, setSaved] = useState(false);
  const latest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (request || trayOpen) {
      latest.current = trayOpen ? undefined : request;
      setSaved(false);
    }
  }, [request, trayOpen]);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 2400);
    return () => window.clearTimeout(timer);
  }, [saved]);
  const [groups, setGroups] = useState<InputProgress>([]);
  const [counter, reload] = useState(0);
  const busy = !!request;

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
        const status = receiptStatus(rows.find(g => g.request_id === latest.current));
        if (!busy && status) {
          latest.current = undefined;
          setSaved(status === "saved" && !document.hidden);
        }
        pending = rows.some(g => g.items.some(i => ["pending", "sync"].includes(i.state)));
      } catch {
        /* Older Hubs have no projection. */
      }
      if (!disposed && (trayOpen || busy || pending)) timer = window.setTimeout(load, busy ? 2100 : 7000);
    };
    const refresh = () => reload(v => v + 1);
    void load();
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [client, revision, request, trayOpen, counter]);

  const issues = groups.filter(g => receiptStatus(g) === "attention");
  return { groups, issues, saved, refresh: () => reload(v => v + 1) };
}

export function InputReceipts({
  session,
  groups,
  refresh,
  open,
  chat,
  notify,
}: {
  session: Session;
  groups: InputProgress;
  refresh(): void;
  open(id: string): void;
  chat(): void;
  notify(text: string): void;
}) {
  const { client } = session;
  const [expanded, setExpanded] = useState(false);
  const [review, setReview] = useState<PersonalProposal>();
  const [saving, setSaving] = useState(false);

  async function decide(decision: "approve" | "reject") {
    if (!review || saving || !session.hub.personalDecide) return;
    setSaving(true);
    try {
      await session.hub.personalDecide({ proposal: review.id, decision });
      setReview(undefined);
      refresh();
    } catch (e) {
      notify(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  async function act(id: string, item: InputItem, download = false) {
    try {
      if (item.proposal && session.hub.personalView) {
        const pending = (await session.hub.personalView())?.proposals.find(
          p => p.id === item.proposal && p.status === "pending",
        );
        setReview(pending);
        document.querySelector(".pd-input-list")?.scrollTo(0, 0);
        refresh();
        return;
      }
      if (download && item.file !== undefined) {
        const file = await client.deskFile(id, item.file);
        const url = URL.createObjectURL(
          new Blob([Uint8Array.from(atob(file.data), c => c.charCodeAt(0))], { type: "application/octet-stream" }),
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
      refresh();
    } catch (e) {
      notify(errorText(e));
    }
  }

  const operation = review?.operation.args.operation;
  const args = operation?.args;
  if (!groups.length) return null;

  return (
    <div className="rounded-xl text-[12px] border border-[var(--pd-edge)] text-[var(--pd-ink-2)]">
      <button
        type="button"
        className="flex items-center w-full max-w-full px-3 py-1.5 gap-2 text-left"
        aria-expanded={expanded}
        title={t("Recent inputs")}
        onClick={() => {
          setReview(undefined);
          setExpanded(!expanded);
        }}
      >
        <History size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-3)]" />
        <span className="truncate flex-1" aria-live="polite">
          {t("Recent inputs")}
        </span>
        {expanded ? (
          <ChevronUp size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-3)]" />
        ) : (
          <ChevronDown size={13} strokeWidth={1.6} className="shrink-0 text-[var(--pd-ink-3)]" />
        )}
      </button>

      {expanded && (
        <div className="pd-input-list border-t border-[var(--pd-edge)] px-3.5 pb-2.5 overflow-y-auto max-h-[min(32dvh,calc(var(--viewport-height,100dvh)-180px))] divide-y divide-[var(--pd-edge)]">
          {review && args && (
            <div className="sticky top-0 bg-[var(--pd-paper)] py-3 space-y-2 border-b border-[var(--pd-edge)]">
              <strong className="block text-[13px] text-[var(--pd-ink)]">
                {"title" in args ? args.title : "content" in args ? args.content : operation?.op}
              </strong>
              <div className="text-[12px] text-[var(--pd-ink-2)]">
                {"schedule" in args && args.schedule
                  ? personalSchedule(args.schedule)
                  : "due" in args && args.due
                    ? personalDateTime(args.due)
                    : ""}
              </div>
              <details className="text-[11.5px] text-[var(--pd-ink-3)]">
                <summary className="cursor-pointer">{t("Details")}</summary>
                <pre className="mt-1.5 whitespace-pre-wrap break-all rounded-lg bg-[var(--pd-surface-2)] p-2.5 pd-mono text-[11px]">
                  {JSON.stringify(operation, null, 2)}
                </pre>
              </details>
              <div className="flex items-center gap-2 pt-1">
                <button type="button" className="pd-btn pd-btn-primary pd-btn-sm" disabled={saving} onClick={() => void decide("approve")}>
                  {t("Approve")}
                </button>
                <button type="button" className="pd-btn pd-btn-danger pd-btn-sm" disabled={saving} onClick={() => void decide("reject")}>
                  {t("Reject")}
                </button>
                <button type="button" className="pd-btn pd-btn-ghost pd-btn-sm" onClick={() => setReview(undefined)}>
                  {t("Close")}
                </button>
              </div>
            </div>
          )}

          {groups.map(g => (
            <div key={g.request_id} className="py-2.5 space-y-1.5">
              <time className="block pd-mono text-[11px] text-[var(--pd-ink-4)]">{new Date(g.created).toLocaleString()}</time>
              {g.items.map((i, k) => (
                <div className="flex items-center gap-2" key={k}>
                  <button
                    type="button"
                    className="text-left flex-1 text-[12.5px] text-[var(--pd-ink)] hover:text-[var(--pd-accent)] break-words transition-colors"
                    onClick={() => void act(g.request_id, i)}
                  >
                    {label(i)} {i.state === "failed" && (i.capture || i.collection) ? t("Retry") : i.note ? "↗" : ""}
                  </button>
                  {i.file !== undefined && (
                    <button type="button" className="pd-link-btn shrink-0" onClick={() => void act(g.request_id, i, true)}>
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
