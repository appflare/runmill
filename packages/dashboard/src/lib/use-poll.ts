import { useCallback, useEffect, useRef, useState } from "react";
import { authStore } from "./api";

export interface PollState<T> {
  data?: T;
  error?: string;
  loading: boolean;
  refresh: () => void;
}

/** True while the document is hidden, and false where there is no document. */
function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/**
 * Poll an async source for list pages. Run detail uses a WebSocket instead.
 * An API key change refreshes every active poll.
 *
 * A hidden tab stops polling: the next round is not scheduled while the
 * document is hidden, and becoming visible again fetches immediately, so a
 * backgrounded dashboard costs nothing and a foregrounded one is never stale.
 */
export function usePoll<T>(
  fn: () => Promise<T>,
  deps: unknown[],
  /** Time between rounds. `null` fetches once per change of `deps` and on `refresh`. */
  intervalMs: number | null = 5000
): PollState<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => authStore.subscribe(() => setTick((t) => t + 1)), []);

  // Reconnect the loop on the first visible frame after a hidden stretch. A
  // one-shot fetch has no loop to reconnect.
  useEffect(() => {
    if (typeof document === "undefined" || intervalMs === null) return;
    const onVisibility = () => {
      if (!documentHidden()) setTick((t) => t + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [intervalMs]);

  // biome-ignore lint: deps are the caller's cache key
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const value = await fnRef.current();
        if (cancelled) return;
        setData(value);
        setError(undefined);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) {
          setLoading(false);
          // A hidden tab schedules nothing; visibilitychange restarts the loop.
          if (intervalMs !== null && !documentHidden()) timer = setTimeout(load, intervalMs);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, intervalMs]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, refresh };
}

/**
 * True while the document is visible, which is exactly when `usePoll` keeps
 * fetching. Screens that claim to be live read this so the claim is only made
 * while it holds.
 */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => !documentHidden());

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => setVisible(!documentHidden());
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  return visible;
}
