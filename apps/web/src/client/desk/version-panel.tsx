import { newRequestId } from "../commands.ts";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { History, X } from "lucide-react";
import type {
  MemoryCatalog,
  MemoryPolicy,
  NoteVersion,
  RevisionCommand,
  RevisionResult,
  VersionPage,
} from "@lumio/schema";
import { errorText, type Session } from "../api.ts";
import { t } from "../i18n.ts";

export function VersionPanel({
  session,
  note,
  revision,
  blocked,
  refresh,
  openNote,
}: {
  session: Session;
  note?: string;
  revision?: string;
  blocked?: boolean;
  refresh?(): void;
  openNote?(id: string, title: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<VersionPage>();
  const [catalog, setCatalog] = useState<MemoryCatalog>();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ seq: number; item: RevisionResult["items"][number] }>();
  const [memory, setMemory] = useState(!note);
  const dialog = useRef<HTMLDialogElement>(null);
  const { client } = session;
  const title = note ? t("History and memory") : t("Working notes");
  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    let live = true;
    setError("");
    setStatus("");
    setPreview(undefined);
    setPage(undefined);
    setCatalog(undefined);
    const report = (cause: unknown) => {
      if (live) setError(errorText(cause));
    };
    void client.noteMemory().then((value) => {
      if (live) setCatalog(value);
    }, report);
    if (note)
      void client.noteVersions(note).then((value) => {
        if (live) setPage(value);
      }, report);
    return () => {
      live = false;
    };
  }, [open, note, client, revision]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  function execute(command: RevisionCommand) {
    if (
      command.op !== "preview" &&
      (blocked ||
        !window.confirm(t("Apply these changes? Later edits may cause conflicts. A new version will be saved.")))
    )
      return;
    void run(async () => {
      const result = await client.revisionCommand(command);
      if (command.op === "preview") {
        setPreview({ seq: command.seq, item: result.items[0]! });
        return;
      }
      refresh?.();
      setPreview(undefined);
      if (result.items.some((i) => i.state === "trashed")) {
        setOpen(false);
        return;
      }
      if (result.items.some((i) => i.state === "conflict"))
        setError(
          t("Later edits kept. Review the conflicting files.") +
            " " +
            result.items
              .filter((i) => i.state === "conflict")
              .map((i) => i.note)
              .join(", "),
        );
      if (note) setPage(await client.noteVersions(note));
    });
  }
  const rule = catalog?.rules.find((r) => r.note === note);
  function entry(row: NoteVersion) {
    const labels = { human: t("Human edit"), ai: t("AI edit"), external: t("External edit"), capture: t("Import") };
    const snapshot = (side: "before" | "after") => {
      const image = row[side];
      if (!image) return null;
      return (
        <section>
          <h4>
            {side === "before" ? t("Before change") : t("After change")} · {image.title}
          </h4>
          <pre>{image.body}</pre>
          <button
            disabled={busy || blocked || !revision}
            onClick={() =>
              execute({
                op: "restore",
                request_id: newRequestId(),
                seq: row.seq,
                side,
                revision: row.original ? page!.versions.find((v) => v.original)!.after.revision : revision!,
              })
            }
          >
            {t("Restore this version")}
          </button>
        </section>
      );
    };
    return (
      <details key={row.seq}>
        <summary>
          {labels[row.writer]} {row.original && t("Original text")} · {new Date(row.at).toLocaleString()}
        </summary>
        <small>{[row.model ?? row.actor, row.group].filter(Boolean).join(" · ")}</small>
        {row.contribution && (
          <section>
            <strong>
              {row.writer === "human" ? "手写改动" : "外部改动，作者未知"} · 第 {row.contribution.line} 行
            </strong>
            {row.contribution.title_before !== row.contribution.title_after && (
              <p>
                {row.contribution.title_before} → {row.contribution.title_after}
              </p>
            )}
            <pre>{row.contribution.prefix}</pre>
            <pre>
              <del>{row.contribution.before}</del>
            </pre>
            <pre>
              <ins>{row.contribution.after}</ins>
            </pre>
            <pre>{row.contribution.suffix}</pre>
          </section>
        )}
        {row.gap && <p>{t("Source unavailable")}</p>}
        {row.evidence.map((e) => (
          <section key={e.id}>
            <small>
              {e.id} {e.revision} {e.page}
            </small>
            {e.text && <blockquote>{e.text}</blockquote>}
            {e.excerpt && (
              <p>
                {t("Page excerpt")} · {e.excerpt}
              </p>
            )}
          </section>
        ))}
        <div className="pd-version-pair">
          {snapshot("before")}
          {snapshot("after")}
        </div>
        {row.can_undo && (row.before || !row.original) && (
          <button
            disabled={busy || blocked}
            onClick={() => execute({ op: "undo", group: row.group, request_id: newRequestId() })}
          >
            {row.before ? t("Undo change group") : t("Move to trash")}
          </button>
        )}
        {!row.original && (row.writer === "human" || row.evidence.length > 0) && (
          <button disabled={busy} onClick={() => execute({ op: "preview", seq: row.seq, evidence: true })}>
            按原始依据预览重写
          </button>
        )}
        {preview?.seq === row.seq && preview.item.before && preview.item.after && (
          <section>
            <h4>{t("Current and proposed text")}</h4>
            <div className="pd-version-pair">
              <pre>{preview.item.before.body}</pre>
              <pre>{preview.item.after.body}</pre>
            </div>
            <button
              disabled={busy || blocked}
              onClick={() =>
                execute({
                  op: "apply",
                  basis: row.seq,
                  evidence_hash: preview.item.evidence_hash,
                  request_id: newRequestId(),
                  changes: [
                    {
                      note: row.note,
                      revision: preview.item.before!.revision,
                      title: preview.item.before!.title,
                      body: preview.item.after!.body,
                    },
                  ],
                })
              }
            >
              {t("Apply rewrite")}
            </button>
          </section>
        )}
      </details>
    );
  }
  return (
    <>
      <button
        type="button"
        aria-label={title}
        title={title}
        className={note ? "pd-sheet-action !px-2" : "pd-btn pd-btn-sm"}
        onClick={() => {
          setMemory(!note);
          setOpen(true);
        }}
      >
        {note ? <History size={14} strokeWidth={1.6} /> : title}
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            className="pd-versions"
            aria-label={title}
            onClose={() => setOpen(false)}
            onKeyDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              if (e.target === e.currentTarget) setOpen(false);
            }}
          >
            <header>
              <strong>{title}</strong>
              <button aria-label={t("Close")} onClick={() => setOpen(false)}>
                <X size={16} />
              </button>
            </header>
            {note && (
              <nav>
                <button aria-pressed={!memory} onClick={() => setMemory(false)}>
                  依据与修改记录
                </button>
                <button aria-pressed={memory} onClick={() => setMemory(true)}>
                  {t("Working notes")}
                </button>
              </nav>
            )}
            {error && <p role="alert">{error}</p>}
            {status && <p role="status">{status}</p>}
            {blocked && <p>{t("Finish editing before restoring a version.")}</p>}
            {!memory && page && (
              <>
                {page.gap && <p>{t("Some earlier versions or sources are unavailable.")}</p>}
                {page.versions.some((r) => r.contribution || r.evidence.some((e) => e.text)) && (
                  <section>
                    <h4>原话与改动</h4>
                    {page.versions.map((row) => (
                      <div key={row.seq}>
                        {row.evidence
                          .filter((e) => e.text)
                          .map((e) => (
                            <blockquote key={e.id}>{e.text}</blockquote>
                          ))}
                        {row.contribution && (
                          <p>
                            {row.writer === "human" ? "手写" : "作者未知"} ·{" "}
                            <del>{row.contribution.before.slice(0, 180)}</del>{" "}
                            <ins>{row.contribution.after.slice(0, 180)}</ins>
                          </p>
                        )}
                      </div>
                    ))}
                  </section>
                )}
                {page.versions.map(entry)}
                {page.older && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const next = await client.noteVersions(note!, page.older);
                        setPage({ ...next, versions: [...page.versions, ...next.versions] });
                      })
                    }
                  >
                    {t("Older versions")}
                  </button>
                )}
              </>
            )}
            {memory && catalog && (
              <>
                {!catalog.enabled && <p>{t("Automatic memory is paused.")}</p>}
                {note && (
                  <form
                    key={rule?.revision}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const data = new FormData(e.currentTarget);
                      const list = (name: string) =>
                        String(data.get(name) ?? "")
                          .split(/[,，]/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                      void run(async () => {
                        setCatalog(
                          await client.setNoteMemory({
                            note,
                            revision: revision!,
                            mode: data.get("mode") as MemoryPolicy["mode"],
                            topics: list("topics"),
                            resources: list("resources"),
                            priority: Number(data.get("priority")),
                            locked: true,
                            until: rule?.until,
                          }),
                        );
                        setStatus(t("Loading preference saved."));
                      });
                    }}
                  >
                    <label>
                      {t("Load this note")}
                      <select name="mode" defaultValue={rule?.mode ?? "off"}>
                        <option value="off">{t("Only when requested")}</option>
                        <option value="always">{t("Always")}</option>
                        <option value="conditional">{t("When relevant")}</option>
                        <option value="index">{t("Title only")}</option>
                      </select>
                    </label>
                    <label>
                      {t("Topics, separated by commas")}
                      <input name="topics" defaultValue={rule?.topics.join(", ")} />
                    </label>
                    <label>
                      {t("Limit to project or resource IDs")}
                      <input name="resources" defaultValue={rule?.resources.join(", ")} />
                    </label>
                    <label>
                      {t("Priority (0–100)")}
                      <input name="priority" type="number" min="0" max="100" defaultValue={rule?.priority ?? 50} />
                    </label>
                    <button disabled={busy || blocked || !revision}>{t("Save loading preference")}</button>
                  </form>
                )}
                {!note && !catalog.rules.length && <p>{t("No working notes yet.")}</p>}
                {!note &&
                  catalog.rules.map((r) => (
                    <section key={r.note}>
                      <button
                        onClick={() => {
                          setOpen(false);
                          openNote?.(r.note, r.title);
                        }}
                      >
                        {r.title}
                      </button>
                      <small>
                        {
                          {
                            always: t("Always"),
                            conditional: t("When relevant"),
                            off: t("Only when requested"),
                            index: t("Title only"),
                          }[r.mode]
                        }{" "}
                        · {r.priority} · {r.topics.join(", ")}
                      </small>
                    </section>
                  ))}
              </>
            )}
          </dialog>,
          document.body,
        )}
    </>
  );
}
