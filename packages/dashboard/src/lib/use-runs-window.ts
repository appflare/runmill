import { useCallback, useEffect, useRef, useState } from "react";
import { authStore, type RunListRow } from "./api";
import { type FetchPage, type FetchRun, loadTail, refreshWindow, type RunsWindow } from "./runs-window";

/** True while the document is hidden, and false where there is no document. */
function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** What the window is reading beyond its poll: more rows at the tail, or older ones past a cut. */
export type WindowLoad = "more" | "older";

export interface RunsWindowState {
  data?: RunsWindow<RunListRow>;
  error?: string;
  loading?: WindowLoad;
  /** Read the tail further: `LOAD_STEP` rows (`more`), or a page past a cut (`older`). */
  load: (kind: WindowLoad, limit: number) => void;
  /** Try again what failed last, or poll now. */
  refresh: () => void;
}

/**
 * The runs list's window (see `runs-window.ts`): read a page at a time from
 * where it stopped, and polled every `intervalMs` by reading the first page
 * and the live rows on screen. A change of `deps`, or of the API key, starts
 * a new window; the rows of the old one stay on screen until its first page
 * arrives. A hidden tab polls nothing, and polls at once when shown again.
 *
 * Reads never overlap: each starts from what the one before it left.
 */
export function useRunsWindow(opts: {
  fetchPage: FetchPage<RunListRow>;
  fetchRun: FetchRun<RunListRow>;
  /** Run ids of the rows on screen now. */
  onScreen: () => readonly string[];
  firstLimit: number;
  intervalMs: number;
  deps: unknown[];
}): RunsWindowState {
  const [state, setState] = useState<{ data?: RunsWindow<RunListRow>; error?: string; loading?: WindowLoad }>({});
  const live = useRef(opts);
  live.current = opts;
  const win = useRef<RunsWindow<RunListRow> | undefined>(undefined);
  const generation = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const loading = useRef<WindowLoad | undefined>(undefined);
  /** A tail read that failed, with its limit, for `refresh` to try again. */
  const failed = useRef<{ kind: WindowLoad; limit: number } | undefined>(undefined);
  const pollNow = useRef<() => void>(() => {});
  const limitOf = useRef(0);
  const [reset, setReset] = useState(0);

  useEffect(() => authStore.subscribe(() => setReset((n) => n + 1)), []);

  /** Run `step` on the window once the reads before it are done, unless a new window started. */
  const enqueue = useCallback((step: (current: RunsWindow<RunListRow> | undefined) => Promise<RunsWindow<RunListRow>>, kind?: WindowLoad) => {
    const gen = generation.current;
    const done = queue.current.then(async () => {
      if (gen !== generation.current) return;
      try {
        const next = await step(win.current);
        if (gen !== generation.current) return;
        win.current = next;
        if (kind !== undefined) loading.current = undefined;
        setState({ data: next, loading: loading.current });
      } catch (err) {
        if (gen !== generation.current) return;
        if (kind !== undefined) {
          loading.current = undefined;
          failed.current = { kind, limit: limitOf.current };
        }
        setState((s) => ({ ...s, error: err instanceof Error ? err.message : String(err), loading: loading.current }));
      }
    });
    queue.current = done;
    return done;
  }, []);

  // biome-ignore lint: deps are the caller's cache key
  useEffect(() => {
    const gen = ++generation.current;
    win.current = undefined;
    loading.current = undefined;
    failed.current = undefined;
    setState((s) => ({ data: s.data }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      const { fetchPage, fetchRun, onScreen, firstLimit } = live.current;
      void enqueue((current) =>
        current === undefined
          ? loadTail(undefined, fetchPage, firstLimit)
          : refreshWindow(current, fetchPage, fetchRun, onScreen(), firstLimit)
      ).then(() => {
        // A hidden tab schedules nothing; becoming visible polls at once.
        if (gen === generation.current && !documentHidden()) timer = setTimeout(poll, live.current.intervalMs);
      });
    };
    pollNow.current = poll;
    const onVisibility = () => {
      if (!documentHidden()) poll();
    };
    poll();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      generation.current++;
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...opts.deps, reset, enqueue]);

  const load = useCallback(
    (kind: WindowLoad, limit: number) => {
      if (loading.current !== undefined || win.current === undefined) return;
      loading.current = kind;
      limitOf.current = limit;
      failed.current = undefined;
      setState((s) => ({ ...s, error: undefined, loading: kind }));
      void enqueue((current) => loadTail(current, live.current.fetchPage, limit), kind);
    },
    [enqueue]
  );

  const refresh = useCallback(() => {
    const retry = failed.current;
    if (retry !== undefined && loading.current === undefined) load(retry.kind, retry.limit);
    else pollNow.current();
  }, [load]);

  return { ...state, load, refresh };
}
