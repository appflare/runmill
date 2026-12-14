import { describe, expect, test } from "bun:test";
import { sideCost, type Usage } from "./cost";
import { floodMetrics, sustainedMetrics, type SegmentMetrics } from "./metrics";
import { missingSegment } from "./drive";
import { PROFILES } from "./plan";
import { computeVerdicts, countVerdict, failingCall, renderReport, verdict, type Pair } from "./verdict";

const p = (base: number, cand: number, firstSide: "base" | "cand"): Pair => ({ base, cand, firstSide });

describe("verdict", () => {
  test("a large difference in every pair and both orderings is called", () => {
    expect(verdict("completed/s", "higher", [p(100, 40, "base"), p(100, 30, "cand")], 0.1).call).toBe("worse");
    expect(verdict("completed/s", "higher", [p(100, 150, "base"), p(100, 170, "cand")], 0.1).call).toBe("better");
  });

  test("lower-is-better metrics invert the direction", () => {
    expect(verdict("e2e p95", "lower", [p(100, 300, "base"), p(100, 250, "cand")], 0.15).call).toBe("worse");
    expect(verdict("e2e p95", "lower", [p(300, 100, "base")], 0.15).call).toBe("better");
  });

  test("small differences are noise unless both orderings agree", () => {
    // +5% one way, -3% the other: noise.
    expect(verdict("accept/s", "higher", [p(100, 105, "base"), p(100, 97, "cand")], 0.1).call).toBe("within noise");
    // +5% in a single ordering: noise, drift could do that.
    expect(verdict("accept/s", "higher", [p(100, 105, "base"), p(100, 106, "base")], 0.1).call).toBe("within noise");
    // +5% and +6% in both orderings: drift cannot.
    const v = verdict("accept/s", "higher", [p(100, 105, "base"), p(100, 106, "cand")], 0.1);
    expect(v.call).toBe("better");
    expect(v.detail).toMatch(/both orderings agree/);
    expect(verdict("accept/s", "higher", [p(100, 95, "base"), p(100, 96, "cand")], 0.1).call).toBe("worse");
  });

  test("segments pointing opposite ways are inconclusive, not the louder one", () => {
    expect(verdict("accept/s", "higher", [p(100, 150, "base"), p(100, 60, "cand")], 0.1).call).toBe("inconclusive");
  });

  test("a large effect in one ordering reversed in the other is inconclusive", () => {
    // Base-first +40%, candidate-first -5%: an order effect, not a change.
    expect(verdict("accept/s", "higher", [p(100, 140, "base"), p(100, 95, "cand")], 0.1).call).toBe("inconclusive");
  });

  test("no data and zero bases are handled", () => {
    expect(verdict("x", "higher", [], 0.1).call).toBe("no data");
    expect(verdict("x", "higher", [p(Number.NaN, 1, "base")], 0.1).call).toBe("no data");
    expect(verdict("x", "lower", [p(0, 0, "base"), p(0, 0, "cand")], 0.1).call).toBe("within noise");
    expect(verdict("x", "lower", [p(0, 5, "base")], 0.1).call).toBe("worse");
  });

  test("counts use an absolute floor rather than a percentage of zero", () => {
    expect(countVerdict("errors", 0, 0).call).toBe("within noise");
    expect(countVerdict("errors", 0, 3).call).toBe("within noise");
    expect(countVerdict("errors", 0, 40).call).toBe("worse");
    expect(countVerdict("stuck runs", 500, 2).call).toBe("better");
  });
});

const seg = (label: string, side: "base" | "cand", firstSide: "base" | "cand", acceptPerSec: number, completedPerSec: number, p95: number): SegmentMetrics => ({
  label,
  side,
  firstSide,
  requested: 5000,
  accepted: 5000,
  acceptPerSec,
  completedPerSec,
  peakPending: 1000,
  e2e: { p50: p95 / 2, p95, p99: p95 * 2 },
  errors: side === "cand" ? [{ kind: "do-overloaded", count: 50 }] : [],
  stuck: 0,
  missing: 0,
});

const usage = (rowsWritten: number): Usage => ({ rowsWritten, rowsRead: 0, doRequests: 50_000, gbSeconds: 100, cpuTimeUs: 1e6, activeTimeUs: 1e6 });

describe("comparison", () => {
  const metrics = [
    seg("flat-5k", "base", "base", 400, 300, 2000),
    seg("flat-5k", "cand", "base", 410, 100, 9000),
    seg("shard8-6k", "cand", "cand", 820, 200, 8000),
    seg("shard8-6k", "base", "cand", 800, 600, 1500),
  ];

  test("pairs segments across sides and calls each metric", () => {
    const costs = { base: sideCost(usage(100_000), 11_000), cand: sideCost(usage(130_000), 11_000), settled: true, note: "settled" };
    const byMetric = Object.fromEntries(computeVerdicts(metrics, costs).map((v) => [v.metric, v.call]));
    expect(byMetric["accept/s"]).toBe("better"); // +2.5% in both orderings
    expect(byMetric["completed/s"]).toBe("worse");
    expect(byMetric["e2e p95"]).toBe("worse");
    expect(byMetric["errors"]).toBe("worse");
    expect(byMetric["stuck runs"]).toBe("within noise");
    expect(byMetric["rows written per run"]).toBe("worse");
    expect(byMetric["$ per run"]).toBe("worse");
  });

  test("unsettled analytics are labelled possibly incomplete and never make the candidate better", () => {
    // The candidate's rows are only partly in: it looks 40% cheaper.
    const partial = { base: sideCost(usage(100_000), 11_000), cand: sideCost(usage(60_000), 11_000), settled: false, note: "possibly incomplete: 1 read(s)" };
    const vs = computeVerdicts(metrics, partial);
    const rows = vs.find((v) => v.metric === "rows written per run (analytics possibly incomplete)");
    expect(rows?.call).toBe("inconclusive");
    expect(rows?.detail).toMatch(/not settled/);
    expect(vs.some((v) => v.metric.includes("analytics possibly incomplete") && v.call === "better")).toBe(false);
    // Settled, the same figures are a real improvement.
    expect(computeVerdicts(metrics, { ...partial, settled: true }).find((v) => v.metric === "rows written per run")?.call).toBe("better");
    expect(renderReport({ header: [], metrics, costs: partial, verdicts: vs })).toContain("**Analytics possibly incomplete**");
    expect(computeVerdicts(metrics).find((v) => v.metric === "$ per run")?.call).toBe("no data");
  });

  test("the report carries the table, the errors, the costs and the verdicts", () => {
    const report = renderReport({ header: ["# A/B"], metrics, verdicts: computeVerdicts(metrics) });
    expect(report).toContain("| flat-5k | base | yes |");
    expect(report).toContain("- flat-5k cand: 50 x do-overloaded");
    expect(report).toContain("Analytics unavailable");
    expect(report).toMatch(/- completed\/s: \*\*worse\*\*/);
  });
});

describe("driver output", () => {
  test("flood levels become one row per task and level", () => {
    const rows = floodMetrics(
      [{ taskId: "bench-noop", concurrency: 64, requested: 1500, accepted: 1498, acceptPerSec: 300, completedPerSec: 250, peakPending: 400, e2e: { p50: 1, p95: 2, p99: 3 }, nonTerminal: 2, errors: [{ kind: "rate-limited", count: 2 }] }],
      "cand",
      "base"
    );
    expect(rows[0]).toMatchObject({ label: "flood bench-noop c=64", side: "cand", firstSide: "base", stuck: 2, accepted: 1498 });
  });

  test("a sustained summary counts every non-completed accepted run as stuck", () => {
    const m = sustainedMetrics(
      { requested: 5000, accepted: 4990, acceptPerSec: 400, completedPerSec: 300, drainMs: 1000, peakPending: 900, e2e: { n: 4980, p50: 1, p95: 2, p99: 3 }, statuses: { completed: 4980, pending: 6 }, missingFromIndex: 4, errors: [] },
      "flat-5k",
      "base",
      "base"
    );
    expect(m.stuck).toBe(10);
    expect(m.missing).toBe(4);
    expect(m.incomplete).toBeUndefined();
    const undrained = sustainedMetrics(
      { requested: 5000, accepted: 5000, acceptPerSec: 400, peakPending: 900, e2e: { n: 0, p50: 0, p95: 0, p99: 0 }, statuses: {}, missingFromIndex: 0, errors: [] },
      "flat-5k",
      "base",
      "base"
    );
    expect(undrained.incomplete).toBe("drain not observed");
    expect(undrained.e2e).toBeUndefined();
  });
});

describe("segments that did not finish", () => {
  const step = PROFILES.quick[1]!; // shard8-6k, candidate first
  const flatBase = seg("flat-5k", "base", "base", 400, 300, 2000);
  const flatCand = seg("flat-5k", "cand", "base", 400, 300, 2000);
  const shardBase = seg("shard8-6k", "base", "cand", 800, 600, 1500);

  test("a candidate stopped at the wall ceiling is INCOMPLETE (worse), not an improvement", () => {
    // The reviewer's case: the placeholder row has NaN accept, no completion
    // rate, a backlog of 0 and 0 stuck runs, which scored as better backlog
    // and fewer stuck runs than a base that finished.
    const dead = missingSegment(step, "cand", "stopped at the wall ceiling");
    const vs = computeVerdicts([flatBase, flatCand, dead, shardBase]);
    const byMetric = Object.fromEntries(vs.map((v) => [v.metric, v]));
    expect(byMetric["segment shard8-6k"]?.call).toBe("incomplete");
    expect(byMetric["segment shard8-6k"]?.detail).toMatch(/candidate stopped at the wall ceiling/);
    // The dead pair is in no numeric verdict: only flat-5k (identical) is.
    for (const m of ["peak backlog", "stuck runs", "accept/s", "completed/s"]) expect(byMetric[m]?.call).not.toBe("better");
    expect(byMetric["peak backlog"]?.detail).toMatch(/over 1 pair/);
    expect(vs.some((v) => failingCall(v.call))).toBe(true);
    const report = renderReport({ header: [], metrics: [flatBase, flatCand, dead, shardBase], verdicts: vs });
    expect(report).toContain("- segment shard8-6k: **INCOMPLETE (worse)**");
  });

  test("a side never run, or a drain never observed, is incomplete too", () => {
    expect(computeVerdicts([flatBase]).find((v) => v.metric === "segment flat-5k")?.detail).toMatch(/candidate not run/);
    const undrained = { ...flatCand, incomplete: "drain not observed" };
    expect(computeVerdicts([flatBase, undrained]).find((v) => v.metric === "segment flat-5k")?.call).toBe("incomplete");
  });

  test("with nothing finished on both sides there is no data, never a pass", () => {
    const vs = computeVerdicts([missingSegment(step, "base", "driver exited 1"), missingSegment(step, "cand", "driver exited 1")]);
    expect(vs.find((v) => v.metric === "stuck runs")?.call).toBe("no data");
    expect(vs.filter((v) => v.call === "better" || v.call === "within noise")).toEqual([]);
    expect(vs.some((v) => failingCall(v.call))).toBe(true);
  });

  test("a clean run has no failing call", () => {
    expect(computeVerdicts([flatBase, { ...flatCand, errors: [] }]).some((v) => failingCall(v.call))).toBe(false);
  });
});
