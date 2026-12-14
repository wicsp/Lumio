import { useCallback, useEffect, useRef, useState } from "react";

export interface Resource<T> {
  data?: T;
  error?: unknown;
  loading: boolean;
  replace(value: T): void;
}

/** Keep the last successful value during refresh and hide it immediately when the scope changes. */
export function useResource<T>(key: string | undefined, revision: number, load: () => Promise<T>, active = true): Resource<T> {
  const read = useRef(load);
  read.current = load;
  const generation = useRef(0);
  const [result, setResult] = useState<{ key: string; value?: T; error?: unknown }>();

  useEffect(() => {
    if (!active || key === undefined) return;
    const request = ++generation.current;
    const fetchValue = read.current;
    Promise.resolve().then(fetchValue).then(
      value => { if (generation.current === request) setResult({ key, value }); },
      error => {
        if (generation.current !== request) return;
        setResult(previous => ({ key, error, ...(previous?.key === key ? { value: previous.value } : {}) }));
      },
    );
    return () => { generation.current++; };
  }, [active, key, revision]);

  const replace = useCallback((value: T) => {
    if (key === undefined) return;
    generation.current++;
    setResult({ key, value });
  }, [key]);

  const current = result?.key === key ? result : undefined;
  return { data: current?.value, error: current?.error, loading: key !== undefined && current === undefined, replace };
}
