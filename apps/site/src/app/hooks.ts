import { useCallback, useEffect, useRef, useState } from "react";
import type { StreamMessage } from "../live/api/types.ts";
import { useLive } from "./context.ts";

type Loaded<T> = { data: T | null; error: unknown; loading: boolean };

/**
 * Runs `load` when `deps` change (clearing the previous data), every `refreshMs` if given, and on
 * `reload()`. Refreshes keep the last data; a failed refresh sets `error` beside it. Results of a
 * superseded run are dropped, and its signal is aborted.
 */
export function useApi<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  opts: { refreshMs?: number } = {},
): Loaded<T> & { reload(): void } {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null, loading: true });
  const loadRef = useRef(load);
  loadRef.current = load;
  const runRef = useRef<() => void>(() => {});
  const refreshMs = opts.refreshMs;

  // The caller owns the dependency list (plus refreshMs).
  useEffect(() => {
    let ctrl: AbortController | null = null;
    let alive = true;
    const run = () => {
      ctrl?.abort();
      const c = new AbortController();
      ctrl = c;
      setState((s) => (s.loading ? s : { ...s, loading: true }));
      loadRef.current(c.signal).then(
        (data) => {
          if (alive && ctrl === c) setState({ data, error: null, loading: false });
        },
        (error: unknown) => {
          if (alive && ctrl === c) setState((s) => ({ data: s.data, error, loading: false }));
        },
      );
    };
    setState({ data: null, error: null, loading: true });
    runRef.current = run;
    run();
    const timer = refreshMs ? setInterval(run, refreshMs) : null;
    return () => {
      alive = false;
      ctrl?.abort();
      if (timer) clearInterval(timer);
      runRef.current = () => {};
    };
  }, [...deps, refreshMs]);

  const reload = useCallback(() => runRef.current(), []);
  return { ...state, reload };
}

/** Subscribes to one stream channel while mounted; `null` subscribes to nothing. */
export function useStreamChannel(
  channel: string | null,
  onMessage: (m: StreamMessage) => void,
): void {
  const { stream } = useLive();
  const cb = useRef(onMessage);
  cb.current = onMessage;
  useEffect(() => {
    if (!channel) return;
    return stream.subscribe(channel, (m) => cb.current(m));
  }, [stream, channel]);
}

const BLOCK_TIME_MS = 5_000;

/** The latest block timestamp in seconds (protocol time), refreshed every 5 s; null until read. */
export function useBlockTime(): number | null {
  const { reader } = useLive();
  const [ts, setTs] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => {
      reader.getBlock({ blockTag: "latest" }).then(
        (b) => {
          if (alive) setTs(Number(b.timestamp));
        },
        () => {
          // keep the last value; the next tick tries again
        },
      );
    };
    read();
    const timer = setInterval(read, BLOCK_TIME_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [reader]);
  return ts;
}

/** The current pathname, following the site router (which dispatches popstate on navigation). */
export function usePath(): string {
  const [path, setPath] = useState(() => location.pathname);
  useEffect(() => {
    const sync = () => setPath(location.pathname);
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  return path;
}
