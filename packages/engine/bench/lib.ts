/**
 * Count SQLite rows read and written by one Durable Object, by wrapping
 * `ctx.storage.sql.exec` and summing each cursor's `rowsRead`/`rowsWritten`.
 * The cursor counters are final once the cursor is consumed, which every
 * engine statement does before returning.
 */
import { env, runInDurableObject } from "cloudflare:test";

export const ns = () => (env as unknown as { RUNMILL: DurableObjectNamespace }).RUNMILL;
export const stub = (name: string) => ns().get(ns().idFromName(name)) as any;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const sizes = (): number[] =>
  String((env as unknown as { BENCH_SIZES: string }).BENCH_SIZES)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));

export interface Counts {
  read: number;
  written: number;
  stmts: number;
  /** Rows read by statement, first 60 characters of its text, largest first. */
  top: Array<[string, number]>;
}

export async function instrument(name: string): Promise<void> {
  await runInDurableObject(stub(name), async (_i, state) => {
    const sql = state.storage.sql as any;
    if (sql.__orig) return;
    sql.__orig = sql.exec;
    sql.__cursors = [];
    sql.exec = function (...a: unknown[]) {
      const c = sql.__orig.apply(sql, a);
      sql.__cursors.push([String(a[0]).replace(/\s+/g, " ").trim().slice(0, 60), c]);
      return c;
    };
  });
}

export async function take(name: string): Promise<Counts> {
  return runInDurableObject(stub(name), async (_i, state) => {
    const sql = state.storage.sql as any;
    let read = 0;
    let written = 0;
    const by = new Map<string, number>();
    for (const [text, c] of sql.__cursors ?? []) {
      read += c.rowsRead;
      written += c.rowsWritten;
      by.set(text, (by.get(text) ?? 0) + c.rowsRead);
    }
    const stmts = (sql.__cursors ?? []).length;
    sql.__cursors = [];
    const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, 3);
    return { read, written, stmts, top };
  });
}

/** Insert `count` rows with `make(i)` values in transactions of 10,000. */
export async function seed(
  name: string,
  insert: string,
  count: number,
  make: (i: number) => unknown[]
): Promise<void> {
  await runInDurableObject(stub(name), async (_i, state) => {
    const sql = state.storage.sql as any;
    const exec = sql.__orig ?? sql.exec;
    for (let done = 0; done < count; done += 10_000) {
      state.storage.transactionSync(() => {
        for (let i = done; i < Math.min(count, done + 10_000); i++) exec.call(sql, insert, ...make(i));
      });
    }
  });
}

/** The heaviest statements of a measurement, rows read per operation. */
export const topOf = (c: Counts, per: number) =>
  c.top.map(([t, n]) => `${fmt(n / per)} "${t}"`).join(" | ");

export const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
