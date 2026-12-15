/**
 * Turning paired numbers into a call per metric, and the report around it.
 *
 * Deployed throughput moves by several percent between two identical runs, so
 * a difference under the noise threshold is called noise, unless it shows up
 * in the same direction in both orderings (base first and candidate first),
 * which is the one thing drift cannot fake. A large difference is only called
 * when every segment and both orderings point the same way; when they
 * disagree the call is "inconclusive", never the louder of the two.
 *
 * A segment that did not finish on either side (stopped at the wall
 * ceiling, a driver crash, no drain observed) is not a number to compare:
 * its placeholder row has no throughput, no backlog and no stuck runs, which
 * would read as an improvement. Such a pair is left out of every numeric
 * verdict and called "INCOMPLETE (worse)" on its own.
 */
import type { Costs, SideCost } from "./cost";
import { errorTotal, type SegmentMetrics } from "./metrics";
import type { Side } from "./plan";
import { round, table } from "../lib/stats";

export type Direction = "higher" | "lower";

export interface Pair {
  base: number;
  cand: number;
  firstSide: Side;
}

export type Call = "better" | "worse" | "within noise" | "inconclusive" | "no data" | "incomplete";

/** How a call is printed; an incomplete segment counts as worse. */
export const callText = (c: Call): string => (c === "incomplete" ? "INCOMPLETE (worse)" : c);

/** A run whose verdicts include this fails: exit non-zero. */
export const failingCall = (c: Call): boolean => c === "worse" || c === "incomplete";

export interface Verdict {
  metric: string;
  call: Call;
  detail: string;
}

export const NOISE = { throughput: 0.1, latency: 0.15, backlog: 0.15, cost: 0.1 } as const;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** Relative change from base to candidate. */
function change(p: Pair): number {
  if (p.base === 0) return p.cand === 0 ? 0 : p.cand > 0 ? Infinity : -Infinity;
  return (p.cand - p.base) / Math.abs(p.base);
}

export const fmtChange = (x: number): string =>
  Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${round(x * 100)}%` : x > 0 ? "+inf" : "-inf";

export function verdict(metric: string, direction: Direction, pairs: Pair[], noise: number): Verdict {
  const valid = pairs.filter((p) => Number.isFinite(p.base) && Number.isFinite(p.cand));
  if (valid.length === 0) return { metric, call: "no data", detail: "no paired measurement" };

  // Positive is an improvement whichever way the metric points.
  const gain = (p: Pair): number => (direction === "higher" ? change(p) : -change(p));
  const gains = valid.map(gain);
  const byOrder = (side: Side): number[] => valid.filter((p) => p.firstSide === side).map(gain);
  const baseFirst = byOrder("base");
  const candFirst = byOrder("cand");
  const bothOrders = baseFirst.length > 0 && candFirst.length > 0;

  const med = median(valid.map(change));
  const orderNote = bothOrders
    ? ` (base first ${fmtChange(median(valid.filter((p) => p.firstSide === "base").map(change)))}, candidate first ${fmtChange(median(valid.filter((p) => p.firstSide === "cand").map(change)))})`
    : "";
  const detail = `candidate vs base ${fmtChange(med)} median over ${valid.length} pair(s)${orderNote}`;

  const large = gains.filter((g) => Math.abs(g) >= noise);
  if (large.length === 0) {
    if (bothOrders && gains.every((g) => g > 0)) return { metric, call: "better", detail: `${detail}; small, but both orderings agree` };
    if (bothOrders && gains.every((g) => g < 0)) return { metric, call: "worse", detail: `${detail}; small, but both orderings agree` };
    return { metric, call: "within noise", detail: `${detail}; under ${round(noise * 100)}%` };
  }
  if (large.some((g) => g > 0) && large.some((g) => g < 0)) {
    return { metric, call: "inconclusive", detail: `${detail}; segments disagree` };
  }
  if (bothOrders && Math.sign(median(baseFirst)) !== Math.sign(median(candFirst))) {
    return { metric, call: "inconclusive", detail: `${detail}; orderings disagree` };
  }
  return { metric, call: large[0]! > 0 ? "better" : "worse", detail };
}

/** Counts (errors, stuck runs) where zero is the goal and a percentage of zero means nothing. */
export function countVerdict(metric: string, base: number, cand: number): Verdict {
  const detail = `base ${base}, candidate ${cand}`;
  if (base === cand) return { metric, call: "within noise", detail: `${detail}; identical` };
  if (Math.abs(cand - base) <= Math.max(5, 0.1 * Math.max(base, cand))) return { metric, call: "within noise", detail };
  return { metric, call: cand < base ? "better" : "worse", detail };
}

export interface PairedRow {
  label: string;
  base?: SegmentMetrics;
  cand?: SegmentMetrics;
}

export function pairRows(metrics: SegmentMetrics[]): PairedRow[] {
  const rows = new Map<string, PairedRow>();
  for (const m of metrics) {
    const row = rows.get(m.label) ?? { label: m.label };
    row[m.side] = m;
    rows.set(m.label, row);
  }
  return [...rows.values()];
}

function pairsOf(rows: PairedRow[], pick: (m: SegmentMetrics) => number | undefined): Pair[] {
  const out: Pair[] = [];
  for (const r of rows) {
    if (r.base === undefined || r.cand === undefined) continue;
    const base = pick(r.base);
    const cand = pick(r.cand);
    if (base === undefined || cand === undefined) continue;
    out.push({ base, cand, firstSide: r.base.firstSide });
  }
  return out;
}

/** Why a pair cannot be compared, or undefined when both sides finished. */
export function incompleteReason(r: PairedRow): string | undefined {
  const why = (side: "base" | "cand"): string | undefined => {
    const m = r[side];
    if (m === undefined) return "not run";
    return m.incomplete;
  };
  const b = why("base");
  const c = why("cand");
  if (b === undefined && c === undefined) return undefined;
  return [b === undefined ? undefined : `base ${b}`, c === undefined ? undefined : `candidate ${c}`].filter(Boolean).join("; ");
}

export function computeVerdicts(metrics: SegmentMetrics[], costs?: Costs): Verdict[] {
  const all = pairRows(metrics);
  const rows = all.filter((r) => incompleteReason(r) === undefined);
  const out: Verdict[] = all.flatMap((r) => {
    const why = incompleteReason(r);
    return why === undefined ? [] : [{ metric: `segment ${r.label}`, call: "incomplete" as const, detail: `${why}; left out of every figure below` }];
  });
  out.push(
    verdict("accept/s", "higher", pairsOf(rows, (m) => m.acceptPerSec), NOISE.throughput),
    verdict("completed/s", "higher", pairsOf(rows, (m) => m.completedPerSec), NOISE.throughput),
    verdict("peak backlog", "lower", pairsOf(rows, (m) => m.peakPending), NOISE.backlog),
    verdict("e2e p50", "lower", pairsOf(rows, (m) => m.e2e?.p50), NOISE.latency),
    verdict("e2e p95", "lower", pairsOf(rows, (m) => m.e2e?.p95), NOISE.latency),
    verdict("e2e p99", "lower", pairsOf(rows, (m) => m.e2e?.p99), NOISE.latency)
  );
  const sum = (side: Side, f: (m: SegmentMetrics) => number): number => rows.reduce((a, r) => a + f(r[side]!), 0);
  const count = (metric: string, f: (m: SegmentMetrics) => number): Verdict =>
    rows.length === 0 ? { metric, call: "no data", detail: "no segment finished on both sides" } : countVerdict(metric, sum("base", f), sum("cand", f));
  out.push(count("errors", errorTotal));
  out.push(count("stuck runs", (m) => m.stuck));

  const b = costs?.base;
  const c = costs?.cand;
  const costPair = (f: (s: SideCost) => number): Pair[] => (b && c ? [{ base: f(b), cand: f(c), firstSide: "base" }] : []);
  const settled = costs?.settled === true;
  const label = b && c && !settled ? " (meter possibly incomplete)" : "";
  // Rows not yet reported look exactly like a cheaper candidate, so a figure
  // that has not settled never earns "better".
  const costVerdict = (metric: string, f: (s: SideCost) => number): Verdict => {
    const v = verdict(`${metric}${label}`, "lower", costPair(f), NOISE.cost);
    if (settled || v.call !== "better") return v;
    return { ...v, call: "inconclusive", detail: `${v.detail}; lower, but the meter had not settled, so it may be points not yet reported` };
  };
  out.push(costVerdict("$ per run", (s) => s.perRun.usdPerMillion));
  out.push(costVerdict("rows written per run", (s) => s.perRun.rowsWritten));
  out.push(costVerdict("DO requests per run", (s) => s.perRun.doRequests));
  return out;
}

const n = (x: number | undefined, places = 0): string | number => (x === undefined ? "n/a" : round(x, places));

export function renderReport(input: {
  header: string[];
  metrics: SegmentMetrics[];
  costs?: Costs;
  verdicts: Verdict[];
}): string {
  const rows = pairRows(input.metrics);
  const perf = table(
    ["segment", "side", "first", "accepted", "accept/s", "completed/s", "peak backlog", "e2e p50", "e2e p95", "e2e p99", "errors", "stuck", "missing", "note"],
    rows.flatMap((r) =>
      (["base", "cand"] as const).flatMap((side) => {
        const m = r[side];
        if (m === undefined) return [[r.label, side, "", "not run", "", "", "", "", "", "", "", "", "", ""]];
        return [[
          r.label,
          side,
          m.firstSide === side ? "yes" : "",
          `${m.accepted}/${m.requested}`,
          n(m.acceptPerSec),
          n(m.completedPerSec),
          m.peakPending,
          n(m.e2e?.p50),
          n(m.e2e?.p95),
          n(m.e2e?.p99),
          errorTotal(m),
          m.stuck,
          m.missing,
          m.incomplete ?? "",
        ]];
      })
    )
  );

  const errorLines = input.metrics
    .flatMap((m) => m.errors.map((e) => `- ${m.label} ${m.side}: ${e.count} x ${e.kind}`))
    .join("\n") || "- none";

  const costLines: string[] = [];
  const b = input.costs?.base;
  const c = input.costs?.cand;
  if (b || c) {
    const col = (s: SideCost | undefined, f: (s: SideCost) => number | string): string | number => (s ? f(s) : "n/a");
    costLines.push(
      input.costs?.settled
        ? `Meter ${input.costs.note}.`
        : `**Meter possibly incomplete** (${input.costs?.note ?? "not read"}): every figure below may be missing points, so a lower candidate figure is not called better.`,
      "",
      table(
        ["", "base", "candidate"],
        [
          ["runs accepted", col(b, (s) => s.runs), col(c, (s) => s.runs)],
          ["rows written / run", col(b, (s) => round(s.perRun.rowsWritten, 2)), col(c, (s) => round(s.perRun.rowsWritten, 2))],
          ["rows read / run", col(b, (s) => round(s.perRun.rowsRead, 2)), col(c, (s) => round(s.perRun.rowsRead, 2))],
          ["DO requests / run", col(b, (s) => round(s.perRun.doRequests, 2)), col(c, (s) => round(s.perRun.doRequests, 2))],
          ["Worker requests / run", col(b, (s) => round(s.perRun.workerRequests, 2)), col(c, (s) => round(s.perRun.workerRequests, 2))],
          ["GB-s / run (approx.)", col(b, (s) => round(s.perRun.gbSeconds, 4)), col(c, (s) => round(s.perRun.gbSeconds, 4))],
          ["$ / million runs", col(b, (s) => round(s.perRun.usdPerMillion, 2)), col(c, (s) => round(s.perRun.usdPerMillion, 2))],
          ["meter points kept", col(b, (s) => s.usage.points), col(c, (s) => s.usage.points)],
          ["$ total", col(b, (s) => round(s.usd.total, 4)), col(c, (s) => round(s.usd.total, 4))],
        ]
      ),
      "",
      "Counted by each side's own meter (Analytics Engine, sample-weighted), counting as Layer 1 does; GB-s is active request time at 128 MB, an approximation of billed duration, priced but given no verdict. Analytics Engine samples heavy writers; few points kept means a noisier figure. List prices, no free tier."
    );
  } else {
    costLines.push(`Meter unavailable (${input.costs?.note ?? "not read"}). It never affects the allowance, which keeps the pre-flight estimate.`);
  }

  return [
    ...input.header,
    "",
    "## Performance",
    "",
    perf,
    "",
    "## Errors by kind",
    "",
    errorLines,
    "",
    "## Cost (fixture meter)",
    "",
    ...costLines,
    "",
    "## Verdict (candidate against base)",
    "",
    ...input.verdicts.map((v) => `- ${v.metric}: **${callText(v.call)}**, ${v.detail}`),
    "",
  ].join("\n");
}
