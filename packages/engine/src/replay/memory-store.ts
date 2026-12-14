import type { MemoEntry, MemoStore } from "./types";

/** In-memory memo storage for core tests and the `runmill/test` harness. */
export class MemoryMemoStore implements MemoStore {
  private entries = new Map<string, MemoEntry>();

  all(): MemoEntry[] {
    return [...this.entries.values()].sort((a, b) => a.seq - b.seq).map((e) => ({ ...e }));
  }

  put(entry: MemoEntry): void {
    this.entries.set(entry.key, { ...entry });
  }

  get(key: string): MemoEntry | undefined {
    const e = this.entries.get(key);
    return e ? { ...e } : undefined;
  }
}

/**
 * Complete a pending waitpoint by its external token id. Returns false when
 * the token is complete, timed out, or does not exist.
 * `resultJson` is the SuperJSON-encoded completion payload.
 */
export function completeToken(
  store: MemoStore,
  tokenId: string,
  resultJson: string,
  /** Complete only the entry under this memo key. */
  key?: string
): boolean {
  const entry = store
    .all()
    .find(
      (e) =>
        e.kind === "token" &&
        e.tokenId === tokenId &&
        e.status === "pending" &&
        (key === undefined || e.key === key)
    );
  if (!entry) return false;
  store.put({ ...entry, status: "completed", result: resultJson, resumeAt: undefined });
  return true;
}
