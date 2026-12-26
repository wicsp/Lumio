import type { LiveSource } from "../live-data.ts";
import { useCallback, useEffect, useRef, useState } from "react";

// Undefined means an explicit desk sync, including externally edited files.
// Scoped background updates never reload the reading surface.
export function refreshTargets(sources?: readonly LiveSource[]) {
  return { notes: !sources, work: !sources || sources.some(s => s === "tasks" || s === "attention" || s === "execution" || s === "jobAttention") };
}

export interface Resource<T> {
  data?: T;
  error?: unknown;
  loading: boolean;
  replace(value: T): void;
}

/** A refresh is a request for freshness, not a reason to discard the only usable response. */
export function pollingRead<T>(read: () => Promise<T>, accept: (value: T) => void, fail: (error: unknown) => void) {
  let running = false, queued = false, closed = false, version = 0;
  async function refresh() {
    if (closed) return;
    if (running) {
      queued = true;
      return;
    }
    running = true;
    const request = version;
    try {
      const value = await read();
      if (version === request) accept(value);
    } catch (error) {
      if (version === request) fail(error);
    } finally {
      running = false;
      if (queued) {
        queued = false;
        void refresh();
      }
    }
  }
  function invalidate() { version++; queued = false; }
  return { refresh, invalidate, close() { closed = true; invalidate(); } };
}

/** Keep the last successful value during refresh and hide it immediately when the scope changes. */
export function useResource<T>(key: string | undefined, revision: number | string, load: () => Promise<T>, active = true): Resource<T> {
  const read = useRef(load);
  read.current = load;
  const reader = useRef<ReturnType<typeof pollingRead<T>> | undefined>(undefined);
  const [result, setResult] = useState<{ key: string; value?: T; error?: unknown }>();

  useEffect(() => {
    if (!active || key === undefined) return;
    const current = pollingRead(() => read.current(),
      value => setResult({ key, value }),
      error => setResult(previous => ({ key, error, ...(previous?.key === key ? { value: previous.value } : {}) })),
    );
    reader.current = current;
    return () => { current.close(); reader.current = undefined; };
  }, [active, key]);

  useEffect(() => { void reader.current?.refresh(); }, [active, key, revision]);

  const replace = useCallback((value: T) => {
    if (key === undefined) return;
    reader.current?.invalidate();
    setResult({ key, value });
  }, [key]);

  const current = result?.key === key ? result : undefined;
  return { data: current?.value, error: current?.error, loading: key !== undefined && current === undefined, replace };
}
