/**
 * The human allowance, the spend log, and the global lock.
 *
 * Only a human creates or tops up the allowance file. The tool reads it,
 * refuses when an estimate does not fit, deducts the estimate before it
 * deploys anything (so a crash mid-run cannot spend money nobody accounted
 * for), and settles against analytics afterwards. Every movement is appended
 * to a spend log next to it.
 *
 * The lock lives next to the allowance too, so two agents on one machine
 * cannot run concurrently and cannot sweep each other's live Workers.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Reconciled } from "./plan";

export interface CloudPaths {
  dir: string;
  allowance: string;
  spendLog: string;
  lock: string;
}

/**
 * Fixed under the home directory on purpose. No flag or environment variable
 * points the tool at a different allowance: a file an agent could choose is a
 * file an agent could create.
 */
export function defaultPaths(): CloudPaths {
  return pathsIn(join(homedir(), ".config", "runmill"));
}

export function pathsIn(dir: string): CloudPaths {
  return {
    dir,
    allowance: join(dir, "cloud-allowance.json"),
    spendLog: join(dir, "cloud-spend.jsonl"),
    lock: join(dir, "cloud-ab.lock"),
  };
}

export class AllowanceError extends Error {}

export function missingAllowanceMessage(paths: CloudPaths): string {
  return [
    `no allowance file at ${paths.allowance}.`,
    "",
    "This tool deploys to Cloudflare and spends real money, so it only runs against",
    "an allowance a human has granted. Only a human creates or tops up that file:",
    "an agent must not create it, edit it, or ask for it to be raised without the",
    "user's explicit approval in the conversation. The format is",
    "",
    '  { "remainingUsd": 5 }',
  ].join("\n");
}

export interface Allowance {
  remainingUsd: number;
  /** Every other field in the file, kept as written. */
  rest: Record<string, unknown>;
}

export function readAllowance(paths: CloudPaths): Allowance {
  if (!existsSync(paths.allowance)) throw new AllowanceError(missingAllowanceMessage(paths));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.allowance, "utf8"));
  } catch (err) {
    throw new AllowanceError(`allowance file ${paths.allowance} is not valid JSON: ${String(err)}`);
  }
  const obj = parsed as Record<string, unknown>;
  const remaining = obj?.remainingUsd;
  if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0) {
    throw new AllowanceError(`allowance file ${paths.allowance} needs a non-negative number "remainingUsd"`);
  }
  const { remainingUsd: _, ...rest } = obj;
  return { remainingUsd: remaining, rest };
}

function writeAllowance(paths: CloudPaths, a: Allowance): void {
  const tmp = `${paths.allowance}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...a.rest, remainingUsd: round2(a.remainingUsd) }, null, 2)}\n`);
  renameSync(tmp, paths.allowance);
}

const round2 = (n: number): number => Math.round(n * 1e4) / 1e4;

export type SpendPhase = "reserved" | "released" | "reconciled" | "estimate-kept";

export interface SpendEntry {
  at: string;
  runId: string;
  command: string;
  phase: SpendPhase;
  /** What was reserved for this run. */
  reservedUsd: number;
  /** What analytics says it cost, when it had caught up. */
  actualUsd?: number;
  /** Runs both sides accepted, for calibrating the next estimate. */
  runs?: number;
  /** The allowance after this entry. */
  remainingUsd: number;
  note?: string;
}

function appendSpend(paths: CloudPaths, entry: SpendEntry): void {
  appendFileSync(paths.spendLog, `${JSON.stringify(entry)}\n`);
}

export function readSpendLog(paths: CloudPaths): SpendEntry[] {
  if (!existsSync(paths.spendLog)) return [];
  return readFileSync(paths.spendLog, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as SpendEntry];
      } catch {
        return [];
      }
    });
}

/** Reconciled runs, oldest first, for `calibratedUsdPerMillion`. */
export function reconciledRuns(paths: CloudPaths): Reconciled[] {
  return readSpendLog(paths)
    .filter((e) => e.phase === "reconciled" && e.actualUsd !== undefined && (e.runs ?? 0) > 0)
    .map((e) => ({ runs: e.runs!, actualUsd: e.actualUsd! }));
}

/** True once a run's reservation has been released or reconciled, so it is never credited twice. */
export function isSettled(paths: CloudPaths, runId: string): boolean {
  return readSpendLog(paths).some((e) => e.runId === runId && (e.phase === "released" || e.phase === "reconciled"));
}

/**
 * Deduct `amountUsd` before anything is deployed, or refuse. Returns the
 * allowance left afterwards.
 */
export function reserve(paths: CloudPaths, runId: string, command: string, amountUsd: number): number {
  const a = readAllowance(paths);
  if (amountUsd > a.remainingUsd) {
    throw new AllowanceError(
      `estimate $${amountUsd.toFixed(2)} exceeds the remaining allowance $${a.remainingUsd.toFixed(2)} in ${paths.allowance}. ` +
        "Only a human tops it up; ask the user before trying again."
    );
  }
  const remainingUsd = a.remainingUsd - amountUsd;
  writeAllowance(paths, { ...a, remainingUsd });
  appendSpend(paths, { at: new Date().toISOString(), runId, command, phase: "reserved", reservedUsd: amountUsd, remainingUsd: round2(remainingUsd) });
  return remainingUsd;
}

/** Give the whole reservation back: nothing reached Cloudflare. */
export function release(paths: CloudPaths, runId: string, command: string, reservedUsd: number, note: string): number {
  if (isSettled(paths, runId)) return readAllowance(paths).remainingUsd;
  const a = readAllowance(paths);
  const remainingUsd = a.remainingUsd + reservedUsd;
  writeAllowance(paths, { ...a, remainingUsd });
  appendSpend(paths, { at: new Date().toISOString(), runId, command, phase: "released", reservedUsd, remainingUsd: round2(remainingUsd), note });
  return remainingUsd;
}

/**
 * Settle a reservation. With an analytics figure the difference is credited
 * back (or, if the run overran its estimate, the overrun is deducted, even
 * past zero, because the money is spent either way). Without one the estimate
 * stands and the entry says so, so a later `reconcile` can still settle it.
 */
export function settle(
  paths: CloudPaths,
  runId: string,
  command: string,
  reservedUsd: number,
  actual: { usd: number; runs: number } | undefined,
  note?: string
): number {
  const a = readAllowance(paths);
  if (isSettled(paths, runId)) return a.remainingUsd;
  if (actual === undefined) {
    appendSpend(paths, {
      at: new Date().toISOString(),
      runId,
      command,
      phase: "estimate-kept",
      reservedUsd,
      remainingUsd: round2(a.remainingUsd),
      note: note ?? "analytics not caught up; the estimate stands",
    });
    return a.remainingUsd;
  }
  const remainingUsd = a.remainingUsd + reservedUsd - actual.usd;
  writeAllowance(paths, { ...a, remainingUsd });
  appendSpend(paths, {
    at: new Date().toISOString(),
    runId,
    command,
    phase: "reconciled",
    reservedUsd,
    actualUsd: round2(actual.usd),
    runs: actual.runs,
    remainingUsd: round2(remainingUsd),
    ...(note === undefined ? {} : { note }),
  });
  return remainingUsd;
}

export class LockError extends Error {}

export interface LockInfo {
  pid: number;
  runId: string;
  command: string;
  startedAt: string;
}

export interface Lock {
  info: LockInfo;
  release(): void;
}

/** Whether a process exists. EPERM means it exists and belongs to someone else. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (code(err) === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Create `path` holding `text`, or return false if it exists. The text is
 * written to a private file first and hard-linked into place, which fails if
 * the name is taken, so the lock never exists empty or half written.
 */
function createExclusive(path: string, text: string): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if (code(err) === "EEXIST") return false;
    throw err;
  } finally {
    unlinkSync(tmp);
  }
}

/** Test seam: runs after a lock is judged stale and before it is taken over. */
export interface LockHooks {
  beforeTakeover?: () => void;
}

const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Take the global lock or refuse. A lock whose process is gone is stale and
 * is taken over; a lock whose process is alive is never broken, whatever its
 * age, because breaking it would let a sweep delete a live run's Workers.
 *
 * Breaking a stale lock happens only while holding a second, short-lived
 * file (`<lock>.takeover`), and only if the lock still holds the exact text
 * judged stale. Without that, two processes that both read the dead holder
 * could each delete the lock and create their own, the second deleting the
 * first's fresh lock, and both would believe they held it. A fresh lock is
 * never deleted by anyone but its holder: its text names a live process.
 */
export function acquireLock(
  paths: CloudPaths,
  who: { runId: string; command: string },
  alive: (pid: number) => boolean = pidAlive,
  hooks: LockHooks = {}
): Lock {
  mkdirSync(paths.dir, { recursive: true });
  const info: LockInfo = { pid: process.pid, runId: who.runId, command: who.command, startedAt: new Date().toISOString() };
  const text = JSON.stringify(info);
  const takeover = `${paths.lock}.takeover`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (createExclusive(paths.lock, text)) {
      return {
        info,
        release: () => {
          try {
            if (readText(paths.lock) === text) unlinkSync(paths.lock);
          } catch {
            // Already gone.
          }
        },
      };
    }
    const heldText = readText(paths.lock);
    if (heldText === undefined) continue;
    let holder: Partial<LockInfo> = {};
    try {
      holder = JSON.parse(heldText) as LockInfo;
    } catch {
      // Unreadable. Creation is a hard link of a complete file, so this is
      // not a writer mid-write: treat it as stale.
    }
    if (holder.pid !== undefined && alive(holder.pid)) {
      throw new LockError(
        `another cloud A/B holds the lock ${paths.lock}: pid ${holder.pid}, ${holder.command ?? "?"} run ${holder.runId ?? "?"} since ${holder.startedAt ?? "?"}. ` +
          "Wait for it to finish; never delete the lock while that process is alive."
      );
    }
    hooks.beforeTakeover?.();
    if (!createExclusive(takeover, JSON.stringify({ pid: process.pid, at: Date.now() }))) {
      // Someone else is breaking it this instant; their takeover lasts
      // microseconds. One whose process died mid-takeover blocks every later
      // one, and only a human can tell it apart from a live one for sure.
      const t = readText(takeover);
      let by: { pid?: number; at?: number } = {};
      try {
        by = t === undefined ? {} : (JSON.parse(t) as typeof by);
      } catch {
        // Treated as dead below.
      }
      if (t !== undefined && !(by.pid !== undefined && alive(by.pid)) && Date.now() - (by.at ?? 0) > 5_000) {
        throw new LockError(
          `a stale-lock takeover was interrupted (${takeover}, pid ${by.pid ?? "?"} is gone). ` +
            `Check that no cloud A/B is running, then delete ${takeover} and ${paths.lock}.`
        );
      }
      pause(10);
      continue;
    }
    try {
      // Only the stale text is deleted: if another process broke it first and
      // took the lock, the file now names that live process and stays.
      if (readText(paths.lock) === heldText) unlinkSync(paths.lock);
    } finally {
      unlinkSync(takeover);
    }
  }
  throw new LockError(`could not take the lock ${paths.lock}`);
}
