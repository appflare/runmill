/**
 * The local compares' plumbing (Layer 1 and Layer 2 of docs/verification.md),
 * under Bun: `bun test ./test/compare.bun.test.ts` from `packages/engine`
 * (part of `bun run test`). The workerd suite excludes `*.bun.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { harnessDiff, harnessNotice } from "./compare-tree";
import { backlogFloor, backlogOf, type SimResult, type Summary } from "./sim/profile";
import { compareResults, formatComparison, formatResult, harnessWarnings, LIMITS_BANNER, medianRun } from "./sim/report";
import { compareLedgerRuns, formatComparison as formatLedgerComparison, PRICES, type Ledger, type ScenarioCost } from "./ledger/report";

describe("harness differs from base", () => {
  let dir: string;
  const put = (tree: string, file: string, text: string) => {
    mkdirSync(dirname(join(dir, tree, file)), { recursive: true });
    writeFileSync(join(dir, tree, file), text);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harness-diff-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const HARNESS = ["packages/engine/vitest.sim.config.ts", "packages/engine/test/sim"];

  test("identical harnesses differ in nothing", () => {
    for (const t of ["cand", "base"]) {
      put(t, "packages/engine/vitest.sim.config.ts", "config");
      put(t, "packages/engine/test/sim/report.ts", "thresholds 25");
    }
    expect(harnessDiff(join(dir, "cand"), join(dir, "base"), HARNESS)).toEqual([]);
    expect(harnessNotice([])).toMatch(/^harness identical/);
  });

  test("a loosened threshold, a new scenario file and a removed one are all listed", () => {
    put("cand", "packages/engine/vitest.sim.config.ts", "config");
    put("base", "packages/engine/vitest.sim.config.ts", "config");
    put("cand", "packages/engine/test/sim/report.ts", "thresholds 90");
    put("base", "packages/engine/test/sim/report.ts", "thresholds 25");
    put("cand", "packages/engine/test/sim/extra.ts", "new");
    put("base", "packages/engine/test/sim/profile.ts", "flat-slow");
    const d = harnessDiff(join(dir, "cand"), join(dir, "base"), HARNESS);
    expect(d).toEqual(["packages/engine/test/sim/extra.ts (new)", "packages/engine/test/sim/profile.ts (removed)", "packages/engine/test/sim/report.ts"]);
    expect(harnessNotice(d)).toMatch(/^harness differs from base: packages\/engine\/test\/sim\/extra\.ts \(new\), /);
  });

  test("a base without the harness at all lists every file as new", () => {
    put("cand", "packages/engine/test/sim/report.ts", "x");
    expect(harnessDiff(join(dir, "cand"), join(dir, "base"), HARNESS)).toEqual(["packages/engine/test/sim/report.ts (new)"]);
  });
});

const summary = (p50: number): Summary => ({ n: 100, p50, p90: p50 * 1.5, p99: p50 * 2, max: p50 * 3, mean: p50 });

/** A plausible result for one scenario: enough for every check and the report. */
function result(name: string): SimResult {
  return {
    scenario: { name, queue: "flat", shards: 1, slots: 200, load: { pending: 1000, preload: 1000, seconds: 15 }, compression: 10, drainSeconds: 90, seed: 1 },
    engine: "test",
    env: "e",
    wallSeconds: 20,
    offered: 2400,
    accepted: 2400,
    failed: 0,
    failures: [],
    completed: 2400,
    drained: true,
    drainSeconds: 14,
    loadSeconds: 8,
    offeredRate: 280,
    liveRunsPeak: 900,
    evicted: 2300,
    reawakened: 0,
    reawakenedBy: {},
    peakPending: 1800,
    peakInSystem: 2000,
    lostDispatchMs: 500,
    timeline: [{ t: 0, accepts: 600, completions: 100, dispatches: 200, inSystem: 500, holding: 200, pending: 300, lagMs: 0, liveRuns: 400 }],
    backlogCompletionRate: 160,
    backlogSeconds: 12,
    slotHold: summary(30),
    endToEnd: summary(9000),
    accept: summary(4000),
    requestsPerRun: { "run.start": 1, "queue.finish": 1 },
    callsPerRun: {},
    finishAttemptsPerRun: 1,
    extraStartsPerRun: 0.1,
    queueEventsPerRun: {},
    cost: { total: { rowsWritten: 9.7, rowsRead: 20, requests: 6 } } as SimResult["cost"],
    gaugePeaks: {},
    gaugeSeconds: {},
    loopLag: summary(0),
    cpuSaturated: false,
  };
}

describe("a load-simulation comparison of nothing is never a pass", () => {
  test("the same results on both sides pass", () => {
    const r = compareResults([result("flat")], [result("flat")]);
    expect(r.couldNotMeasure).toEqual([]);
    expect(r.regressions).toEqual([]);
    const md = formatComparison(r, [result("flat")], [result("flat")]);
    expect(md).toContain("**PASS**");
    // Every compare carries the measured limits above its verdict.
    expect(md.indexOf(LIMITS_BANNER[0]!)).toBeLessThan(md.indexOf("**PASS**"));
    expect(md).toContain("necessary, not sufficient");
  });

  test("no results, a scenario on one side only, or no check: could not measure", () => {
    expect(compareResults([], []).couldNotMeasure).toEqual(["no base results", "no candidate results"]);
    expect(compareResults([result("flat")], []).couldNotMeasure).toContain("flat not measured on the candidate");
    const oneSided = compareResults([result("flat"), result("shard8")], [result("flat")]);
    expect(oneSided.couldNotMeasure).toEqual(["shard8 not measured on the candidate"]);
    const md = formatComparison(oneSided, [result("flat"), result("shard8")], [result("flat")]);
    expect(md).toContain("**COULD NOT MEASURE**");
    expect(md).not.toContain("**PASS**");
    expect(compareResults([result("flat")], [result("shard8")]).couldNotMeasure).toEqual(["shard8 not measured on base", "flat not measured on the candidate", "no check ran"]);
  });

  describe("sim diff exits 2", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "sim-diff-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const diff = (from: unknown, to: unknown): number => {
      writeFileSync(join(dir, "from.json"), typeof from === "string" ? from : JSON.stringify(from));
      writeFileSync(join(dir, "to.json"), typeof to === "string" ? to : JSON.stringify(to));
      const r = spawnSync("bun", ["test/sim/cli.ts", "diff", "--from", join(dir, "from.json"), "--to", join(dir, "to.json"), "--out", join(dir, "out")], {
        cwd: join(import.meta.dir, ".."),
        encoding: "utf8",
      });
      return r.status ?? -1;
    };

    test("on empty results, a wrong file, or a scenario missing from one side", () => {
      expect(diff({ results: [] }, { results: [] })).toBe(2);
      expect(diff({}, {})).toBe(2);
      expect(diff("not json", { results: [result("flat")] })).toBe(2);
      expect(diff({ checks: [] }, { results: [result("flat")] })).toBe(2);
      expect(diff({ results: [result("flat"), result("shard8")] }, { results: [result("flat")] })).toBe(2);
    }, 30_000);

    test("and 0 on a whole comparison that passes", () => {
      expect(diff({ results: [result("flat")] }, { results: [result("flat")] })).toBe(0);
    }, 30_000);
  });
});

describe("completions a second under backlog", () => {
  const withBacklog = (name: string, seconds: number, rate: number): SimResult => ({ ...result(name), backlogSeconds: seconds, backlogCompletionRate: rate });
  const check = (b: SimResult, c: SimResult) => compareResults([b], [c]).checks.find((x) => x.name === "completions/s under backlog");

  test("is judged over a backlog of at least two seconds on both sides", () => {
    const r = check(withBacklog("flat", 12, 160), withBacklog("flat", 12, 100));
    expect(r?.verdict).toBe("fail");
  });

  test("is not judged over a backlog of a second or two, as shard8's same tree read 915 and 570", () => {
    const r = check(withBacklog("shard8", 1, 915), withBacklog("shard8", 3, 570));
    expect(r?.verdict).toBe("pass");
    expect(r?.detail).toMatch(/^not judged/);
    // Throughput is still held to base, by the figures over the whole run.
    const slow = compareResults([withBacklog("shard8", 1, 915)], [{ ...withBacklog("shard8", 3, 570), drainSeconds: 30 }]);
    expect(slow.regressions.map((x) => x.name)).toContain("drain time");
  });
});

describe("a backlog's length", () => {
  test("is taken from the times a run waited, not from whole seconds", () => {
    // Two runs wait 0.2-1.5 s and 1.0-2.1 s, one is accepted after it started.
    const b = backlogOf([[200, 1500], [1000, 2100], [3000, 2900]], [100, 1200, 1400, 2000, 2500]);
    expect(b).toEqual({ ms: 1900, completions: 3 });
  });

  test("counts only the time more runs waited than the floor, so ordinary dispatch latency is not a backlog", () => {
    // One run waits at a time (0-100, 300-400): a queue keeping up. Then up to three wait at once, 1.0-1.7 s.
    const waits: Array<[number, number]> = [[0, 100], [300, 400], [1000, 1500], [1100, 1600], [1200, 1700]];
    expect(backlogOf(waits, [150, 450, 1300, 1400, 1800], 0).ms).toBe(100 + 100 + 700);
    // More than one waiting: from the second's accept (1.1 s) to when only one is left (1.6 s).
    expect(backlogOf(waits, [150, 450, 1300, 1400, 1800], 1)).toEqual({ ms: 500, completions: 2 });
    expect(backlogFloor({ shards: 1, slots: 200 })).toBe(20);
    expect(backlogFloor({ shards: 8, slots: 200 })).toBe(160);
  });
});

describe("a sim scenario run several times a side", () => {
  const run = (seconds: number, over: Partial<SimResult> = {}): SimResult => ({ ...result("shard8"), drainSeconds: seconds, ...over });
  const drain = (b: SimResult[], c: SimResult[]) => compareResults(b, c).checks.find((x) => x.name === "drain time")!;

  test("a stray slow run on base excuses one on the candidate", () => {
    const r = compareResults([run(2.9), run(7.5), run(3)], [run(3), run(7.5), run(2.9)]);
    expect(r.regressions).toEqual([]);
    expect(drain([run(2.9), run(7.5), run(3)], [run(3), run(7.5), run(2.9)]).detail).toContain("candidate 0 of 3, base 1 of 3");
  });

  test("a candidate that collapses one run in three fails, though its median run is healthy", () => {
    const r = compareResults([run(2.9), run(3), run(3.1)], [run(3), run(7.5), run(2.9)]);
    expect(r.regressions.map((c) => c.name)).toContain("drain time");
    const d = r.regressions.find((c) => c.name === "drain time")!;
    expect(d.candidate).toStartWith("7.5 s");
    expect(d.detail).toContain("runs failing it: candidate 1 of 3, base 0 of 3");
    expect(r.runs.filter((v) => v.failed.includes("drain time")).map((v) => `${v.side} ${v.run}`)).toEqual(["candidate 2"]);
    expect(formatComparison(r, [run(2.9)], [run(3)])).toContain("| shard8 | candidate | 2 | 7.5 s | ");
  });

  test("a change that is slow every time fails", () => {
    expect(compareResults([run(2.9), run(3), run(3)], [run(7.5), run(8), run(7)]).regressions.map((c) => c.name)).toContain("drain time");
  });

  test("a check other than drain is judged on its own runs, not on the median-drain run's", () => {
    const held = { slotHold: { ...summary(30), p99: 900 } };
    // The slow-holding run is not the candidate's median by drain time.
    const r = compareResults([run(3), run(3), run(3)], [run(3), run(2.5, held), run(3.2)]);
    expect(r.regressions.map((c) => c.name)).toEqual(["slot hold p99 vs lost-dispatch interval"]);
    expect(r.regressions[0]!.candidate).toBe("900 ms");
  });

  test("the median run by drain time is what a side's section shows", () => {
    expect(medianRun([run(7.5), run(2.9), run(3)]).drainSeconds).toBe(3);
    expect(medianRun([run(2.9), run(7.5)]).drainSeconds).toBe(2.9);
  });
});

describe("the sim harness's own warnings", () => {
  const woken = (reawakened: number, by: Record<string, number>, evicted = 8000, over: Partial<SimResult> = {}): SimResult => ({
    ...result("flat"),
    evicted,
    reawakened,
    reawakenedBy: by,
    ...over,
  });
  const names = (cs: ReturnType<typeof harnessWarnings>) => cs.map((c) => c.name);

  test("none for a run with few runs woken after eviction, all by a re-dispatch", () => {
    expect(harnessWarnings(woken(55, { start: 50, checkDispatch: 5 }), "flat")).toEqual([]);
  });

  test("more than 1% of evicted runs woken warns, and says by what", () => {
    const [w, ...rest] = harnessWarnings(woken(120, { start: 120 }), "flat");
    expect(rest).toEqual([]);
    expect(w?.verdict).toBe("warn");
    expect(w?.name).toBe("no run woken after eviction");
    expect(w?.candidate).toBe("120 of 8000 evicted (start 120)");
  });

  test("a single run woken by anything but start or checkDispatch warns", () => {
    const cs = harnessWarnings(woken(3, { start: 2, getState: 1 }), "flat", "candidate");
    expect(names(cs)).toEqual(["candidate: runs woken after eviction only by a re-dispatch"]);
    expect(cs[0]!.candidate).toBe("getState 1");
  });

  test("the candidate's share well above base's warns, under 1% or not; noise like base's own does not", () => {
    const base = woken(5, { start: 5 }, 12000);
    // 0.04% against 0.7%: more than twice, and 0.66 points above.
    expect(names(harnessWarnings(woken(56, { start: 56 }), "shard8", "candidate", base))).toEqual(["candidate: runs woken after eviction near base's"]);
    // `flat`'s own range on one tree, 0.3% against 0.7%: twice, but under half a point.
    expect(harnessWarnings(woken(55, { start: 55 }), "flat", "candidate", woken(24, { start: 24 }))).toEqual([]);
    // Without base, only the absolute limit applies.
    expect(harnessWarnings(woken(56, { start: 56 }), "shard8", "candidate")).toEqual([]);
  });

  test("a compare holds the candidate's woken share to base's, never base's to the candidate's", () => {
    const b = woken(5, { start: 5 }, 12000);
    const c = woken(56, { start: 56 });
    expect(compareResults([b], [c]).checks.map((x) => x.name)).toContain("candidate: runs woken after eviction near base's");
    expect(compareResults([c], [b]).checks.map((x) => x.name)).not.toContain("base: runs woken after eviction near base's");
  });

  test("live run objects near local SQLite's limit warn", () => {
    expect(names(harnessWarnings({ ...result("flat"), liveRunsPeak: 2500 }, "flat"))).toEqual(["live run objects under 2400"]);
  });

  test("the report prints what woke the runs", () => {
    expect(formatResult(woken(7, { start: 6, checkDispatch: 1 }))).toContain("| 900 / 8000 / 7 (start 6, checkDispatch 1) |");
  });
});

describe("accept latency", () => {
  test("is not judged, and never passes 0 against 0, when a side has no sample", () => {
    const none = { ...result("shard8"), accept: { n: 0, p50: 0, p90: 0, p99: 0, max: 0, mean: 0 } };
    const checks = compareResults([none], [none]).checks.filter((x) => x.name.startsWith("accept "));
    expect(checks.map((x) => [x.name, x.verdict, x.candidate])).toEqual([
      ["accept p50", "warn", "not measured"],
      ["accept p99", "warn", "not measured"],
    ]);
    expect(formatResult(none)).toContain("| accept p50 / p99 | not measured |");
  });
});

describe("a ledger comparison over several measurements a side", () => {
  const cost = (scenario: string, rowsRead: number, requests = 4): ScenarioCost => {
    const total = { objects: 3, rowsWritten: 6, depthRowsWritten: 0, rowsRead, requests, alarmsSet: 0, alarmsDeleted: 0, kvOps: 0, callsOut: 2, workerRequests: 1 };
    return { scenario, temp: "warm", unit: "run", units: 1, total, byRole: {}, dollarsPerMillion: { rowsWritten: 6, rowsRead: 0, requests: 0.6, workerRequests: 0.3, total: 6.9 } };
  };
  const ledger = (...scenarios: ScenarioCost[]): Ledger => ({ version: 1, generatedAt: "", prices: PRICES, scenarios });
  const opts = { thresholdPct: 2 };

  test("one that repeats exactly is held to every row read", () => {
    const base = [ledger(cost("trivial run", 16)), ledger(cost("trivial run", 16))];
    const cand = [ledger(cost("trivial run", 17)), ledger(cost("trivial run", 17))];
    const r = compareLedgerRuns(base, cand, opts);
    expect(r.regressions.map((x) => `${x.key}:${x.unit}`)).toEqual(["trivial run (warm):rowsRead"]);
  });

  test("one that varies passes against itself, and fails a rise past what it varies by", () => {
    const base = [12, 16, 20, 16, 16].map((n) => ledger(cost("batch", n)));
    const same = [16, 20, 12, 16, 20].map((n) => ledger(cost("batch", n)));
    expect(compareLedgerRuns(base, same, opts).regressions).toEqual([]);
    const worse = [24, 28, 24, 26, 25].map((n) => ledger(cost("batch", n)));
    const r = compareLedgerRuns(base, worse, opts);
    expect(r.regressions.map((x) => [x.unit, x.base, x.candidate])).toEqual([["rowsRead", 20, 24]]);
    expect(formatLedgerComparison(r, base[0]!, worse[0]!)).toContain("12–20 → 24–28 (varies) **REGRESSION**");
  });

  test("measured once a side, it is the plain comparison", () => {
    const r = compareLedgerRuns([ledger(cost("flood", 16))], [ledger(cost("flood", 20))], opts);
    expect(r.regressions).toHaveLength(1);
    expect(r.newlyVaried).toEqual([]);
  });

  test("the #36 race reintroduced fails: base read 16 rows every time, the candidate 20 on most measurements", () => {
    // The queue race read 4 more rows about half the time. A scenario is only
    // measured again when its first measurement rose, so the dearer one comes first.
    const base = [16, 16, 16, 16, 16].map((n) => ledger(cost("trivial run", n)));
    const cand = [20, 16, 20, 16, 20].map((n) => ledger(cost("trivial run", n)));
    const r = compareLedgerRuns(base, cand, opts);
    expect(r.regressions.map((x) => `${x.key}:${x.unit}`)).toEqual(["trivial run (warm):rowsRead"]);
    expect(formatLedgerComparison(r, base[0]!, cand[0]!)).toContain("16 → 16–20 (varies) **REGRESSION**, median 16 → 20");
  });

  test("dearer on fewer than half the measurements against a base that never varied is a warning, not a failure", () => {
    const base = [16, 16, 16, 16, 16].map((n) => ledger(cost("trivial run", 16, n / 4)));
    const cand = [5, 4, 4, 5, 4].map((n) => ledger(cost("trivial run", 16, n)));
    const r = compareLedgerRuns(base, cand, opts);
    expect(r.regressions).toEqual([]);
    expect(r.newlyVaried.map((x) => x.unit)).toEqual(["requests"]);
    expect(formatLedgerComparison(r, base[0]!, cand[0]!)).toContain("**Warning**: varied on the candidate");
  });

  test("a candidate that is dearer every time but never varies is not listed as varied", () => {
    // +1.25%, inside the threshold: a plain change, not a new race.
    const base = [ledger(cost("flood", 16)), ledger(cost("flood", 16))];
    const cand = [ledger(cost("flood", 16.2)), ledger(cost("flood", 16.2))];
    const r = compareLedgerRuns(base, cand, opts);
    expect(r.regressions).toEqual([]);
    expect(r.newlyVaried).toEqual([]);
  });

  test("a median past the threshold inside both ranges is a warning", () => {
    const base = [12, 16, 20, 16, 16].map((n) => ledger(cost("batch", n)));
    const cand = [20, 12, 20, 20, 16].map((n) => ledger(cost("batch", n)));
    const r = compareLedgerRuns(base, cand, opts);
    expect(r.regressions).toEqual([]);
    expect(r.risen.map((x) => [x.unit, x.baseRange.median, x.candidateRange.median])).toEqual([["rowsRead", 16, 20]]);
    expect(formatLedgerComparison(r, base[0]!, cand[0]!)).toContain("12–20 → 12–20 (varies), median 16 → 20");
  });

  test("a scenario on one side only is a regression", () => {
    const r = compareLedgerRuns([ledger(cost("a", 1), cost("b", 1))], [ledger(cost("a", 1))], opts);
    expect(r.regressions.map((x) => x.unit)).toEqual(["(missing in candidate)"]);
  });
});
