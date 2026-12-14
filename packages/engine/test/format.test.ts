/**
 * The format check every object but a run object makes on its first access
 * per wake (`ensureFormat`), on synthetic rungs: the engine has none yet.
 */
import { describe, expect, it } from "vitest";
import {
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  ensureFormat,
  EngineError,
  EngineFormatError,
  type FormatMeta,
  type Migration,
} from "../src/index";

function memMeta(
  initial: number | null = null
): FormatMeta & { version: number | null; writes: number[] } {
  return {
    version: initial,
    writes: [],
    getFormatVersion() {
      return this.version;
    },
    setFormatVersion(v: number) {
      this.version = v;
      this.writes.push(v);
    },
  };
}

/**
 * A transaction that rolls `meta` back when its body throws, the way the
 * object's `transactionSync` rolls back the version row with the rest.
 */
function rollingBack(meta: { version: number | null }): {
  transaction: (apply: () => void) => void;
  count: () => number;
} {
  let count = 0;
  return {
    transaction: (apply) => {
      count++;
      const saved = meta.version;
      try {
        apply();
      } catch (err) {
        meta.version = saved;
        throw err;
      }
    },
    count: () => count,
  };
}

describe("ensureFormat migration sequence", () => {
  const ladder = (applied: number[]): Migration<null>[] => [
    { to: 2, describe: "add col", up: () => applied.push(2) },
    { to: 3, describe: "backfill", up: () => applied.push(3) },
  ];

  it("keeps one transaction and one version write per migration", () => {
    const applied: number[] = [];
    const meta = memMeta(1);
    const tx = rollingBack(meta);
    expect(ensureFormat(meta, null, ladder(applied), 3, tx.transaction)).toBe(3);
    expect(applied).toEqual([2, 3]);
    expect(meta.writes).toEqual([2, 3]);
    expect(tx.count()).toBe(2);
  });

  it("applies only migrations newer than the stored version", () => {
    const applied: number[] = [];
    const meta = memMeta(2);
    ensureFormat(meta, null, ladder(applied), 3);
    expect(applied).toEqual([3]);
  });

  it("is a no-op when already current", () => {
    const applied: number[] = [];
    const meta = memMeta(3);
    ensureFormat(meta, null, ladder(applied), 3);
    expect(applied).toEqual([]);
    expect(meta.writes).toEqual([]);
  });

  it("is a no-op at the engine's own format, which no rung leads past", () => {
    const meta = memMeta(ENGINE_FORMAT_VERSION);
    expect(ensureFormat(meta, null, DO_MIGRATIONS as unknown as Migration<null>[])).toBe(ENGINE_FORMAT_VERSION);
    expect(meta.writes).toEqual([]);
  });

  it("rejects storage written by a newer engine version, without writing", () => {
    const meta = memMeta(7);
    expect(() => ensureFormat(meta, null, ladder([]), 3)).toThrow(EngineFormatError);
    expect(meta.version).toBe(7); // untouched
    expect(meta.writes).toEqual([]);
  });

  it("rejects storage that holds no version", () => {
    const meta = memMeta(null);
    expect(() => ensureFormat(meta, null, ladder([]), 3)).toThrow(EngineError);
    expect(meta.writes).toEqual([]);
  });

  it("rejects a migration sequence with a version gap", () => {
    const broken: Migration<null>[] = [
      { to: 2, describe: "add col", up: () => {} },
      { to: 4, describe: "skipped v3!", up: () => {} },
    ];
    const stored = memMeta(1);
    expect(() => ensureFormat(stored, null, broken, 4, rollingBack(stored).transaction)).toThrow(
      EngineError
    );
    expect(stored.version).toBe(2); // stopped at the last completed step
  });

  it("resumes after the last migration completed before a crash", () => {
    const applied: number[] = [];
    let failOnce = true;
    const flaky: Migration<null>[] = [
      { to: 2, describe: "add col", up: () => applied.push(2) },
      {
        to: 3,
        describe: "flaky",
        up: () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("crash");
          }
          applied.push(3);
        },
      },
    ];
    // Each rung is its own transaction.
    const meta = memMeta(1);
    const tx = rollingBack(meta);
    expect(() => ensureFormat(meta, null, flaky, 3, tx.transaction)).toThrow("crash");
    expect(meta.version).toBe(2);
    ensureFormat(meta, null, flaky, 3, tx.transaction); // next wake
    expect(applied).toEqual([2, 3]);
    expect(meta.version).toBe(3);
  });
});

describe("the Durable Object rungs", () => {
  it("stay contiguous from format 1 to the engine format version", () => {
    expect(DO_MIGRATIONS.map((m) => m.to)).toEqual(
      Array.from({ length: ENGINE_FORMAT_VERSION - 1 }, (_, i) => i + 2)
    );
  });
});
