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
import type { SimResult, Summary } from "./sim/profile";
import { compareResults, formatComparison, LIMITS_BANNER } from "./sim/report";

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
    scenario: { name, queue: "flat", shards: 1, slots: 200, load: { mode: "open", rate: 800, preload: 600, runs: 2400, seconds: 30 }, compression: 10, drainSeconds: 90, seed: 1 },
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
    peakPending: 1800,
    peakInSystem: 2000,
    lostDispatchMs: 500,
    timeline: [{ t: 0, accepts: 600, completions: 100, dispatches: 200, inSystem: 500, holding: 200, pending: 300, lagMs: 0 }],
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
