import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLock,
  AllowanceError,
  isSettled,
  LockError,
  pathsIn,
  pidAlive,
  readAllowance,
  readSpendLog,
  reconciledRuns,
  release,
  reserve,
  settle,
  type CloudPaths,
} from "./allowance";

let dir: string;
let paths: CloudPaths;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ab-allowance-"));
  paths = pathsIn(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const grant = (usd: number, extra: Record<string, unknown> = {}): void =>
  writeFileSync(paths.allowance, JSON.stringify({ ...extra, remainingUsd: usd }));
const remaining = (): number => JSON.parse(readFileSync(paths.allowance, "utf8")).remainingUsd;

describe("allowance", () => {
  test("a missing file is refused with a message saying only a human creates it", () => {
    expect(() => readAllowance(paths)).toThrow(AllowanceError);
    expect(() => readAllowance(paths)).toThrow(/Only a human creates or tops up/);
    expect(existsSync(paths.allowance)).toBe(false);
  });

  test("malformed or negative allowances are refused", () => {
    writeFileSync(paths.allowance, "{nope");
    expect(() => readAllowance(paths)).toThrow(/not valid JSON/);
    grant(-1);
    expect(() => readAllowance(paths)).toThrow(/non-negative/);
    writeFileSync(paths.allowance, JSON.stringify({ remainingUsd: "5" }));
    expect(() => readAllowance(paths)).toThrow(/non-negative/);
  });

  test("an estimate over the remaining allowance is refused and nothing is deducted", () => {
    grant(0.5);
    expect(() => reserve(paths, "r1", "run", 0.6)).toThrow(/exceeds the remaining allowance/);
    expect(remaining()).toBe(0.5);
    expect(readSpendLog(paths)).toEqual([]);
  });

  test("reserving deducts before anything runs and logs it, keeping other fields", () => {
    grant(5, { note: "granted by a human" });
    expect(reserve(paths, "r1", "run", 0.6)).toBeCloseTo(4.4, 10);
    expect(remaining()).toBeCloseTo(4.4, 10);
    expect(JSON.parse(readFileSync(paths.allowance, "utf8")).note).toBe("granted by a human");
    const log = readSpendLog(paths);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ runId: "r1", phase: "reserved", reservedUsd: 0.6 });
  });

  test("release gives the whole reservation back, once", () => {
    grant(5);
    reserve(paths, "r1", "run", 0.6);
    release(paths, "r1", "run", 0.6, "nothing deployed");
    release(paths, "r1", "run", 0.6, "nothing deployed");
    expect(remaining()).toBeCloseTo(5, 10);
    expect(isSettled(paths, "r1")).toBe(true);
  });

  test("settling with analytics credits back the difference, once", () => {
    grant(5);
    reserve(paths, "r1", "run", 0.6);
    settle(paths, "r1", "run", 0.6, { usd: 0.25, runs: 22_000 });
    settle(paths, "r1", "run", 0.6, { usd: 0.25, runs: 22_000 });
    expect(remaining()).toBeCloseTo(4.75, 10);
    expect(reconciledRuns(paths)).toEqual([{ runs: 22_000, actualUsd: 0.25 }]);
  });

  test("an overrun is deducted too, even past zero", () => {
    grant(0.6);
    reserve(paths, "r1", "run", 0.6);
    settle(paths, "r1", "run", 0.6, { usd: 0.9, runs: 22_000 });
    expect(remaining()).toBeCloseTo(-0.3, 10);
  });

  test("without analytics the estimate stands, and a later reconcile can still settle", () => {
    grant(5);
    reserve(paths, "r1", "run", 0.6);
    settle(paths, "r1", "run", 0.6, undefined);
    expect(remaining()).toBeCloseTo(4.4, 10);
    expect(readSpendLog(paths).at(-1)?.phase).toBe("estimate-kept");
    expect(isSettled(paths, "r1")).toBe(false);
    settle(paths, "r1", "reconcile", 0.6, { usd: 0.2, runs: 22_000 });
    expect(remaining()).toBeCloseTo(4.8, 10);
  });
});

describe("lock", () => {
  const stale = (runId = "old"): string => JSON.stringify({ pid: 999_999_999, runId, command: "run", startedAt: "then" });
  const deadOnly = (pid: number): boolean => pid !== 999_999_999;

  test("a second holder is refused while the first process is alive", () => {
    const a = acquireLock(paths, { runId: "r1", command: "run" });
    expect(() => acquireLock(paths, { runId: "r2", command: "run" })).toThrow(LockError);
    a.release();
    const b = acquireLock(paths, { runId: "r2", command: "run" });
    b.release();
    expect(existsSync(paths.lock)).toBe(false);
  });

  test("a lock whose process is gone is stale and taken over", () => {
    writeFileSync(paths.lock, stale());
    const l = acquireLock(paths, { runId: "r2", command: "run" }, deadOnly);
    expect(JSON.parse(readFileSync(paths.lock, "utf8")).runId).toBe("r2");
    l.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  test("two processes taking over the same stale lock: exactly one holds it", () => {
    // The reviewer's interleaving: A judges the lock stale; before A acts,
    // B judges it stale too, takes it over and holds it. A must then find
    // B's live lock and refuse, not delete it and take its own.
    writeFileSync(paths.lock, stale());
    let b: ReturnType<typeof acquireLock> | undefined;
    const takeA = (): unknown =>
      acquireLock(paths, { runId: "rA", command: "run" }, deadOnly, {
        beforeTakeover: () => {
          b ??= acquireLock(paths, { runId: "rB", command: "run" }, deadOnly);
        },
      });
    expect(takeA).toThrow(/another cloud A\/B holds the lock.*run rB/);
    expect(b).toBeDefined();
    expect(JSON.parse(readFileSync(paths.lock, "utf8")).runId).toBe("rB");
    // No takeover file is left behind.
    expect(readdirSync(dir)).toEqual(["cloud-ab.lock"]);
    b!.release();
    expect(existsSync(paths.lock)).toBe(false);
  });

  test("racing processes over a stale lock never both hold it", async () => {
    // Real processes, released together at a barrier, each trying to take
    // over the same stale lock and holding it briefly if they get it.
    const script = join(dir, "racer.ts");
    const allowance = join(import.meta.dir, "allowance.ts");
    writeFileSync(
      script,
      `import { acquireLock, pathsIn } from ${JSON.stringify(allowance)};
const [d, id, at] = process.argv.slice(2);
while (Date.now() < Number(at)) {}
try {
  const l = acquireLock(pathsIn(d), { runId: id, command: "run" }, (pid) => pid !== 999999999);
  const start = performance.timeOrigin + performance.now();
  const lock = require("node:fs").readFileSync(require("node:path").join(d, "cloud-ab.lock"), "utf8");
  await Bun.sleep(150);
  const end = performance.timeOrigin + performance.now();
  l.release();
  console.log(JSON.stringify({ start, end, mine: JSON.parse(lock).runId === id }));
} catch (e) { console.log("refused"); }`
    );
    for (let round = 0; round < 6; round += 1) {
      writeFileSync(paths.lock, stale(`old${round}`));
      const at = Date.now() + 600;
      const procs = Array.from({ length: 8 }, (_, i) => Bun.spawn(["bun", script, dir, `r${round}x${i}`, String(at)], { stdout: "pipe" }));
      const outs = await Promise.all(procs.map(async (p) => (await new Response(p.stdout).text()).trim()));
      const holds = outs.filter((o) => o !== "refused").map((o) => JSON.parse(o) as { start: number; end: number; mine: boolean });
      expect(holds.length).toBeGreaterThanOrEqual(1);
      expect(holds.every((h) => h.mine)).toBe(true);
      // A racer that started late may take the lock after the winner released
      // it; what must never happen is two holds overlapping.
      holds.sort((a, b) => a.start - b.start);
      for (let i = 1; i < holds.length; i += 1) expect(holds[i]!.start).toBeGreaterThanOrEqual(holds[i - 1]!.end);
      expect(existsSync(paths.lock)).toBe(false);
    }
  }, 60_000);

  test("a takeover interrupted by a crash is reported for a human, not broken", () => {
    writeFileSync(paths.lock, stale());
    writeFileSync(`${paths.lock}.takeover`, JSON.stringify({ pid: 999_999_999, at: Date.now() - 60_000 }));
    expect(() => acquireLock(paths, { runId: "r2", command: "run" }, deadOnly)).toThrow(/takeover was interrupted/);
    expect(readFileSync(paths.lock, "utf8")).toBe(stale());
  });

  test("a live holder is never broken, however old", () => {
    writeFileSync(paths.lock, JSON.stringify({ pid: 4242, runId: "old", command: "run", startedAt: "2000-01-01T00:00:00Z" }));
    expect(() => acquireLock(paths, { runId: "r2", command: "run" }, () => true)).toThrow(/pid 4242/);
    expect(JSON.parse(readFileSync(paths.lock, "utf8")).runId).toBe("old");
  });

  test("an unreadable lock is treated as stale", () => {
    writeFileSync(paths.lock, "");
    acquireLock(paths, { runId: "r2", command: "run" }).release();
  });

  test("release does not remove a lock someone else now holds", () => {
    const a = acquireLock(paths, { runId: "r1", command: "run" });
    writeFileSync(paths.lock, JSON.stringify({ pid: 4242, runId: "other", command: "run", startedAt: "now" }));
    a.release();
    expect(existsSync(paths.lock)).toBe(true);
  });

  test("pidAlive tells this process from a finished one", async () => {
    expect(pidAlive(process.pid)).toBe(true);
    const child = Bun.spawn(["true"]);
    await child.exited;
    expect(pidAlive(child.pid)).toBe(false);
    expect(pidAlive(0)).toBe(false);
  });
});
