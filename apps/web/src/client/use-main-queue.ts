import { useEffect, useRef, useState } from "react";
import type { Session } from "./api.ts";
import { errorText } from "./api.ts";
import { lang } from "./i18n.ts";
import { drafts } from "./drafts.ts";
import { deliverInputs, MissingReceipt, Outbox, pendingInputs, type DraftInput, type PendingInput } from "./main-outbox.ts";

export function useMainQueue(session: Session, ensure: () => Promise<string>) {
  const [store] = useState(() => drafts());
  const [box] = useState(() => new Outbox(store.scope));
  const [local, setLocal] = useState<DraftInput[]>([]);
  const [legacy, setLegacy] = useState(() => store.read<DraftInput[]>("main-input-queue") ?? []);
  const [pending, setPending] = useState<PendingInput[]>([]);
  const [issue, setIssue] = useState("");
  const [missing, setMissing] = useState<string>();
  const manualRequest = useRef<string | undefined>(undefined);
  const [paused, pause] = useState(false);
  const [active, setActive] = useState<string>();
  const wake = useRef(() => {});
  const conversation = useRef<string | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, session.signal]);
    let working = false,
      again = false;
    let timer: ReturnType<typeof setTimeout>;
    const sync = async () => {
      if (signal.aborted) return;
      if (working) {
        again = true;
        return;
      }
      working = true;
      const manual = manualRequest.current;
      manualRequest.current = undefined;
      clearTimeout(timer);
      let sending = false;
      let retry = false,
        watch = false;
      try {
        const saved = await box.list();
        if (signal.aborted) return;
        setLocal(saved);
        sending = saved.length > 0;
        const id = (conversation.current = await ensure());
        const refresh = async () => {
          if (signal.aborted) return;
          const rows = await pendingInputs(session.client, id);
          const left = await box.list();
          if (signal.aborted) return;
          setPending(rows);
          setLocal(left);
          watch = rows.length > 0;
        };
        try {
          if (saved.length) await deliverInputs(session.client, box, id, signal, refresh, undefined, manual);
          setMissing(undefined);
          sending = false;
          setIssue("");
        } finally {
          await refresh();
        }
      } catch (cause) {
        if (!signal.aborted) {
          // A failed list poll is not a failed send. Retain the last known
          // queue and only surface actionable outbox problems.
          if (cause instanceof MissingReceipt) {
            setMissing(cause.request);
            setIssue(lang() === "zh" ? "未查到送达回执，草稿已保存在本机。" : "No delivery receipt. Draft saved on this device.");
          } else if (sending) {
            setMissing(undefined);
            setIssue(lang() === "zh" ? "消息保存在本机，等待确认送达。" : "Saved locally. Waiting for delivery confirmation.");
          }
          retry = true;
        }
      } finally {
        working = false;
        if (!signal.aborted) {
          if (again) {
            again = false;
            void sync();
          } else if (retry || watch) timer = setTimeout(sync, retry ? 8000 : 2500);
        }
      }
    };
    wake.current = () => void sync();
    void sync();
    window.addEventListener("online", sync);
    window.addEventListener("pageshow", sync);
    window.addEventListener("focus", sync);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("online", sync);
      window.removeEventListener("pageshow", sync);
      window.removeEventListener("focus", sync);
    };
  }, [box, session, ensure]);

  async function enqueue(draft: DraftInput) {
    await box.save({ ...draft, conversation: draft.conversation ?? conversation.current });
    wake.current();
  }
  async function restore() {
    try {
      for (const item of legacy) {
        await enqueue({ ...item, files: [], sent: new Date().toISOString() });
        setLegacy((items) => items.slice(1));
        store.write("main-input-queue", legacy.slice(legacy.indexOf(item) + 1));
      }
      store.remove("main-input-queue");
    } catch (e) {
      setIssue(errorText(e));
    }
  }
  async function withdraw(item: PendingInput) {
    try {
      await session.client.mainInputs({
        action: "withdraw",
        conversation: item.input.conversation,
        request_id: item.request_id,
      });
      await box.remove(item.request_id);
    } catch (e) {
      setIssue(errorText(e));
    } finally {
      wake.current();
    }
  }
  function finish(request: string) {
    setPending((items) => items.filter((r) => r.request_id !== request));
    setActive(undefined);
    wake.current();
  }
  const queued = pending.filter((r) => r.request_id !== active && r.status === "waiting");
  const unsent = local.filter((d) => !pending.some((r) => r.request_id === d.request_id));
  return {
    head: pending.find(r=>r.status==="running") ?? pending.find(r=>r.status==="waiting"),
    queued,
    unsent,
    legacy,
    restore,
    issue,
    paused,
    pause,
    enqueue,
    withdraw,
    start: setActive,
    finish,
    missing,
    retry: () => {
      if (missing) manualRequest.current = missing;
      if (!issue) pause(false);
      wake.current();
    },
  };
}
