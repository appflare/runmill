/**
 * The load simulation's verdicts and reports: everything about a result
 * that does not need the local runtime, so the CLI (`cli.ts`) can read,
 * print and compare results under Bun. Measuring is `sim.measure.ts`.
 *
 * A verdict is one of:
 * - `fail`: a regression against base beyond the noise threshold (or, for a
 *   lone run, a limit broken outright). The CLI exits 1.
 * - `warn`: something that makes the measurement less trustworthy (the one
 *   workerd thread saturated, calls that bypassed the latency seam), or a
 *   change worth reading that is inside the noise.
 * - `pass`.
 *
 * A comparison that could not be made in full (no results on a side, a
 * scenario measured on one side only, no check run at all) is never a pass:
 * `couldNotMeasure` says why, and the CLI exits 2.
 */
import type { SimResult, Summary } from "./profile";

export type Verdict = "pass" | "warn" | "fail";

export interface Check {
  scenario: string;
  name: string;
  verdict: Verdict;
  base?: string;
  candidate: string;
  detail: string;
}

/** Noise thresholds. Defaults from base-against-base runs; see docs/verification.md. */
export interface Thresholds {
  /** Completions per second under backlog, and drain time: relative. */
  throughputPct: number;
  /**
   * Seconds of backlog both sides need before completions per second under
   * backlog is judged. `shard8` drains its burst in about a second, and a
   * rate over a moment that short swings with where the moment falls (see
   * `backlogOf`).
   */
  minBacklogSeconds: number;
  /** Rows written per run under load: relative. */
  rowsWrittenPct: number;
  /** Durable Object requests per run under load: relative. */
  requestsPct: number;
  /** Extra work per run (a method's calls, finish attempts, extra starts): this much absolute *and* `dupPct` relative. */
  dupAbs: number;
  dupPct: number;
  /** End-to-end and accept latency, p50 and p99: relative, and at least `latencyAbsMs` worse. */
  latencyPct: number;
  latencyAbsMs: number;
  /** An in-memory collection may hold this many entries per slot of its shard before it counts as unbounded. */
  gaugePerSlot: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  throughputPct: 25,
  minBacklogSeconds: 2,
  rowsWrittenPct: 10,
  requestsPct: 15,
  dupAbs: 0.1,
  dupPct: 25,
  latencyPct: 50,
  latencyAbsMs: 500,
  gaugePerSlot: 2,
};

/** The methods whose count per run is held to base: the ones a lost or repeated finish multiplies. */
export const DUP_METHODS = ["run.start", "run.checkDispatch", "run.resume", "queue.finish", "index.upsertIndexRun"];

const f1 = (n: number) => (Number.isFinite(n) ? (Math.round(n * 10) / 10).toString() : String(n));
const f3 = (n: number) => (Math.round(n * 1000) / 1000).toString();
const pct = (a: number, b: number) => (b === 0 ? (a === 0 ? 0 : Infinity) : ((a - b) / b) * 100);
const signed = (p: number) => (Number.isFinite(p) ? `${p >= 0 ? "+" : ""}${Math.round(p)}%` : "new");

/** Largest peak of each gauge across the scenario's objects. */
export function gaugeMax(r: SimResult): Record<string, { peak: number; object: string }> {
  const out: Record<string, { peak: number; object: string }> = {};
  for (const [object, g] of Object.entries(r.gaugePeaks)) {
    for (const [name, peak] of Object.entries(g)) {
      if (peak > (out[name]?.peak ?? -1)) out[name] = { peak, object };
    }
  }
  return out;
}

/** Pearson correlation of a gauge's per-second peak with the scenario's backlog, over seconds it was noted. */
export function backlogCorrelation(r: SimResult, gauge: string): number | undefined {
  const xs = r.gaugeSeconds[gauge];
  if (!xs) return undefined;
  const pairs: Array<[number, number]> = [];
  for (const s of r.timeline) if ((xs[s.t] ?? 0) > 0) pairs.push([xs[s.t]!, s.inSystem]);
  if (pairs.length < 3) return undefined;
  const mean = (k: 0 | 1) => pairs.reduce((a, p) => a + p[k], 0) / pairs.length;
  const [mx, my] = [mean(0), mean(1)];
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (const [x, y] of pairs) {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? undefined : sxy / Math.sqrt(sxx * syy);
}

/** Limits a lone run is held to, base or not: the run drained, held slots briefly, kept memory bounded. */
export function absoluteChecks(r: SimResult, t: Thresholds = DEFAULT_THRESHOLDS): Check[] {
  const s = r.scenario.name;
  const checks: Check[] = [];
  checks.push({
    scenario: s,
    name: "drained",
    verdict: r.drained && r.failed === 0 ? "pass" : "fail",
    candidate: `${r.completed}/${r.accepted} completed, ${r.failed} failed triggers, ${f1(r.drainSeconds)} s`,
    detail: r.failures.length ? r.failures.slice(0, 2).join(" | ") : r.drained ? "" : `not drained within ${r.scenario.drainSeconds} s of the load ending`,
  });
  checks.push({
    scenario: s,
    name: "slot hold p99 < lost-dispatch interval",
    verdict: r.slotHold.p99 < r.lostDispatchMs ? "pass" : "fail",
    candidate: `${f1(r.slotHold.p99)} ms`,
    detail: `interval ${r.lostDispatchMs} ms (lease / 12, compressed ${r.scenario.compression}x). A finished run that holds its slot past it is read again by the lost-dispatch sweep.`,
  });
  const bound = t.gaugePerSlot * r.scenario.slots;
  for (const [name, { peak, object }] of Object.entries(gaugeMax(r))) {
    const corr = backlogCorrelation(r, name);
    checks.push({
      scenario: s,
      name: `gauge ${name} bounded`,
      verdict: peak <= bound ? "pass" : "fail",
      candidate: `peak ${peak} on ${object}`,
      detail: `bound ${bound} (${t.gaugePerSlot} per slot)${corr === undefined ? "" : `; correlation with backlog ${f3(corr)}`}`,
    });
  }
  if (r.cpuSaturated) {
    checks.push({
      scenario: s,
      name: "workerd thread not saturated",
      verdict: "warn",
      candidate: `loop lag p50 ${r.loopLag.p50} ms, p90 ${r.loopLag.p90} ms`,
      detail: "timers ran late: every latency and interval was longer than asked; lower the offered load",
    });
  }
  if (r.latency && r.latency.coverage < 0.99) {
    checks.push({
      scenario: s,
      name: "every cross-object call delayed",
      verdict: "warn",
      candidate: `coverage ${r.latency.coverage}`,
      detail: "some calls bypassed #stubFor, so they paid no latency",
    });
  }
  return checks;
}

function relative(
  s: string,
  name: string,
  base: number,
  cand: number,
  limitPct: number,
  worseIsHigher: boolean,
  unit = "",
  absFloor = 0
): Check {
  const p = pct(cand, base);
  const worse = worseIsHigher ? p : -p;
  const beyond = worse > limitPct && Math.abs(cand - base) > absFloor;
  return {
    scenario: s,
    name,
    verdict: beyond ? "fail" : worse > limitPct / 2 && Math.abs(cand - base) > absFloor ? "warn" : "pass",
    base: `${f1(base)}${unit}`,
    candidate: `${f1(cand)}${unit} (${signed(p)})`,
    detail: `fails past ${worseIsHigher ? "+" : "-"}${limitPct}%${absFloor ? ` and ${absFloor}${unit}` : ""}`,
  };
}

/** The candidate's result against base's for one scenario. */
export function compareScenario(b: SimResult, c: SimResult, t: Thresholds = DEFAULT_THRESHOLDS): Check[] {
  const s = c.scenario.name;
  const checks: Check[] = [];
  checks.push({
    scenario: s,
    name: "drained",
    verdict: c.drained && c.failed === 0 ? "pass" : b.drained && b.failed === 0 ? "fail" : "warn",
    base: `${b.completed}/${b.accepted}, ${b.failed} failed`,
    candidate: `${c.completed}/${c.accepted}, ${c.failed} failed`,
    detail: c.failures.slice(0, 2).join(" | "),
  });
  if (b.backlogSeconds >= t.minBacklogSeconds && c.backlogSeconds >= t.minBacklogSeconds) {
    checks.push(relative(s, "completions/s under backlog", b.backlogCompletionRate, c.backlogCompletionRate, t.throughputPct, false));
  } else if (b.backlogSeconds > 0 || c.backlogSeconds > 0) {
    checks.push({
      scenario: s,
      name: "completions/s under backlog",
      verdict: "pass",
      base: `${f1(b.backlogCompletionRate)} over ${b.backlogSeconds} s`,
      candidate: `${f1(c.backlogCompletionRate)} over ${c.backlogSeconds} s`,
      detail: `not judged: a backlog under ${t.minBacklogSeconds} s on a side is too short for a mean a second; completions/s overall and drain time judge throughput here`,
    });
  }
  const overallRate = (r: SimResult) => r.completed / Math.max(0.001, r.drainSeconds);
  checks.push(relative(s, "completions/s overall", overallRate(b), overallRate(c), t.throughputPct, false));
  checks.push(relative(s, "drain time", b.drainSeconds, c.drainSeconds, t.throughputPct, true, " s", 1));
  // Slot hold: past the interval where base is not, or far past base where both are.
  const interval = c.lostDispatchMs;
  const holdFail =
    c.slotHold.p99 >= interval && (b.slotHold.p99 < interval || c.slotHold.p99 > 2 * b.slotHold.p99);
  checks.push({
    scenario: s,
    name: "slot hold p99 vs lost-dispatch interval",
    verdict: holdFail ? "fail" : c.slotHold.p99 >= interval / 2 && c.slotHold.p99 > 2 * b.slotHold.p99 ? "warn" : "pass",
    base: `${f1(b.slotHold.p99)} ms`,
    candidate: `${f1(c.slotHold.p99)} ms`,
    detail: `interval ${interval} ms; p50 ${f1(b.slotHold.p50)} -> ${f1(c.slotHold.p50)} ms, max ${f1(b.slotHold.max)} -> ${f1(c.slotHold.max)} ms`,
  });
  // Duplicate and extra work per run, all observed by the harness.
  const dup = (name: string, bv: number, cv: number) => {
    const p = pct(cv, bv);
    const beyond = cv - bv > t.dupAbs && p > t.dupPct;
    checks.push({
      scenario: s,
      name: `${name} per run`,
      verdict: beyond ? "fail" : cv - bv > t.dupAbs / 2 && p > t.dupPct / 2 ? "warn" : "pass",
      base: f3(bv),
      candidate: `${f3(cv)} (${signed(p)})`,
      detail: `fails past +${t.dupAbs} and +${t.dupPct}%`,
    });
  };
  dup("finish attempts (queue_item deletes)", b.finishAttemptsPerRun, c.finishAttemptsPerRun);
  dup("extra starts", b.extraStartsPerRun, c.extraStartsPerRun);
  for (const m of DUP_METHODS) {
    const bv = b.requestsPerRun[m] ?? 0;
    const cv = c.requestsPerRun[m] ?? 0;
    if (bv === 0 && cv === 0) continue;
    // A method the candidate stopped calling (its work moved into a reply) is not a regression.
    dup(m, bv, cv);
  }
  for (const k of new Set([...Object.keys(b.queueEventsPerRun), ...Object.keys(c.queueEventsPerRun)])) {
    if (!/^(stale-lease|lost-dispatch)/.test(k)) continue;
    dup(`queue event ${k}`, b.queueEventsPerRun[k] ?? 0, c.queueEventsPerRun[k] ?? 0);
  }
  // Memory: a collection bounded by its concurrency on base must stay so.
  const bound = t.gaugePerSlot * c.scenario.slots;
  const bg = gaugeMax(b);
  for (const [name, { peak, object }] of Object.entries(gaugeMax(c))) {
    const basePeak = bg[name]?.peak;
    const corr = backlogCorrelation(c, name);
    const grew = peak > bound && (basePeak === undefined || peak > 2 * basePeak);
    checks.push({
      scenario: s,
      name: `gauge ${name} peak`,
      verdict: grew ? "fail" : "pass",
      base: basePeak === undefined ? "none" : String(basePeak),
      candidate: `${peak} on ${object}`,
      detail: `bound ${bound} (${t.gaugePerSlot} per slot)${corr === undefined ? "" : `; correlation with backlog ${f3(corr)}`}`,
    });
  }
  // Cost under load, in Layer 1's units.
  checks.push(relative(s, "rows written per run (under load)", b.cost.total.rowsWritten, c.cost.total.rowsWritten, t.rowsWrittenPct, true));
  checks.push(relative(s, "DO requests per run (under load)", b.cost.total.requests, c.cost.total.requests, t.requestsPct, true));
  // Latency.
  const lat = (name: string, bs: Summary, cs: Summary) => {
    checks.push(relative(s, `${name} p50`, bs.p50, cs.p50, t.latencyPct, true, " ms", t.latencyAbsMs));
    checks.push(relative(s, `${name} p99`, bs.p99, cs.p99, t.latencyPct, true, " ms", t.latencyAbsMs));
  };
  lat("end-to-end", b.endToEnd, c.endToEnd);
  lat("accept", b.accept, c.accept);
  for (const [side, r] of [
    ["base", b],
    ["candidate", c],
  ] as const) {
    if (r.cpuSaturated) {
      checks.push({
        scenario: s,
        name: `${side}: workerd thread not saturated`,
        verdict: "warn",
        candidate: `loop lag p50 ${r.loopLag.p50} ms, p90 ${r.loopLag.p90} ms`,
        detail: "timers ran late; the comparison is weaker",
      });
    }
    if (r.latency && r.latency.coverage < 0.99) {
      checks.push({
        scenario: s,
        name: `${side}: every cross-object call delayed`,
        verdict: "warn",
        candidate: `coverage ${r.latency.coverage}`,
        detail: "some calls bypassed #stubFor and paid no latency",
      });
    }
  }
  return checks;
}

/**
 * Of several runs of one scenario on one side, the one with the median drain
 * time (the faster middle one of an even count). The whole run is kept, not
 * a median of each figure, so its figures stay consistent with one another.
 */
export function medianRun(runs: SimResult[]): SimResult {
  if (runs.length === 0) throw new Error("medianRun of no runs");
  const sorted = [...runs].sort((a, b) => a.drainSeconds - b.drainSeconds);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

export interface SimComparison {
  checks: Check[];
  regressions: Check[];
  /** Why the comparison is not a full one; non-empty means it can never pass. */
  couldNotMeasure: string[];
}

export function compareResults(base: SimResult[], cand: SimResult[], t: Thresholds = DEFAULT_THRESHOLDS): SimComparison {
  const checks: Check[] = [];
  const couldNotMeasure: string[] = [];
  if (base.length === 0) couldNotMeasure.push("no base results");
  if (cand.length === 0) couldNotMeasure.push("no candidate results");
  for (const c of cand) {
    const b = base.find((x) => x.scenario.name === c.scenario.name);
    if (!b) couldNotMeasure.push(`${c.scenario.name} not measured on base`);
    else checks.push(...compareScenario(b, c, t));
  }
  for (const b of base) {
    if (!cand.some((x) => x.scenario.name === b.scenario.name)) couldNotMeasure.push(`${b.scenario.name} not measured on the candidate`);
  }
  if (checks.length === 0 && base.length > 0 && cand.length > 0) couldNotMeasure.push("no check ran");
  return { checks, regressions: checks.filter((c) => c.verdict === "fail"), couldNotMeasure };
}

const mark = (v: Verdict) => (v === "fail" ? "FAIL" : v === "warn" ? "warn" : "ok");

function scenarioLine(r: SimResult): string {
  const sc = r.scenario;
  const load =
    sc.load.mode === "open"
      ? `open loop ${sc.load.rate}/s (achieved ${r.offeredRate}/s)`
      : `closed loop, ${sc.load.concurrency} in flight (${r.offeredRate}/s)`;
  const lat = sc.latency ? `latency ${sc.latency.scale}x calibrated` : "no latency";
  return `${sc.shards} shard(s) x ${sc.slots} slots, ${load}, burst ${sc.load.preload}, ${sc.load.runs} runs, time compressed ${sc.compression}x, ${lat}`;
}

/** The headline figures of one result, as markdown. */
export function formatResult(r: SimResult): string {
  const lines: string[] = [];
  lines.push(`### ${r.scenario.name} (${r.engine ?? "engine"})`, "", scenarioLine(r), "");
  lines.push("| figure | value |", "|---|---|");
  const row = (k: string, v: string) => lines.push(`| ${k} | ${v} |`);
  row("completed / accepted", `${r.completed} / ${r.accepted}${r.drained ? "" : " (did not drain)"}`);
  row("drain time", `${f1(r.drainSeconds)} s (load offered over ${f1(r.loadSeconds)} s)`);
  row("peak backlog (pending)", `${r.peakPending}, ${r.backlogSeconds} s with a backlog`);
  row("completions/s under backlog", f1(r.backlogCompletionRate));
  row("slot hold p50 / p99 / max", `${r.slotHold.p50} / ${r.slotHold.p99} / ${r.slotHold.max} ms (interval ${r.lostDispatchMs} ms)`);
  row("end-to-end p50 / p99", `${r.endToEnd.p50} / ${r.endToEnd.p99} ms`);
  row("accept p50 / p99", `${r.accept.p50} / ${r.accept.p99} ms`);
  row("rows written / read per run", `${r.cost.total.rowsWritten} / ${r.cost.total.rowsRead}`);
  row("DO requests per run", String(r.cost.total.requests));
  row("finish attempts / extra starts per run", `${r.finishAttemptsPerRun} / ${r.extraStartsPerRun}`);
  const g = Object.entries(gaugeMax(r))
    .map(([n, { peak, object }]) => `${n} ${peak} (${object})`)
    .join(", ");
  row("gauge peaks", g || "none noted");
  if (r.latency) {
    const byRole = Object.entries(r.latency.byRole)
      .map(([role, v]) => `to ${role} ${v.wantedMeanMs} -> ${v.realizedMeanMs}`)
      .join("; ");
    row(
      "injected latency, asked -> slept (mean ms)",
      `${r.latency.wantedMeanMs} -> ${r.latency.realizedMeanMs}; late p50 ${r.latency.late.p50}, p99 ${r.latency.late.p99}; ${byRole}`
    );
  }
  row("event-loop lag p50 / p99", `${r.loopLag.p50} / ${r.loopLag.p99} ms${r.cpuSaturated ? " (SATURATED)" : ""}`);
  lines.push("", "Requests per run by callee:", "");
  lines.push(
    Object.entries(r.requestsPerRun)
      .map(([k, v]) => `\`${k}\` ${v}`)
      .join(", ")
  );
  lines.push("", "Per second (accepts / completions / pending / slots held):", "", "```");
  lines.push(
    r.timeline
      .filter((x) => x.accepts || x.completions || x.inSystem)
      .map((x) => `${String(x.t).padStart(3)}s ${String(x.accepts).padStart(5)} ${String(x.completions).padStart(5)} ${String(x.pending).padStart(6)} ${String(x.holding).padStart(4)}`)
      .join("\n")
  );
  lines.push("```");
  return lines.join("\n");
}

/**
 * The limits of a Layer 2 result, measured (docs/verification.md, "What it
 * cannot see"). Printed at the top of every compare so nobody reads a pass
 * as clearance.
 */
export const LIMITS_BANNER = [
  "> **What this is worth.** Measured 14 December 2026, one laptop; see docs/verification.md, \"What it cannot see\".",
  "> - The incident's candidate collapsed here in `flat-slow` 5 of 5 times, in `flat` 1 of 5. Base against base, `flat-slow` still failed 4 of 20 pairings (accept latency, `checkDispatch`, requests per run): a `flat-slow` failure on only those may be noise.",
  "> - `shard8` did not reproduce the deployed eight-shard regression; there a bad candidate can look like a win.",
  "> - Effective latency is timer lateness on the one workerd thread, not the model: calls to runs asked about 9 ms and slept about 350 ms, and 800 triggers a second offered achieved about 280.",
  "> - A pass is necessary, not sufficient. Layer 3 (`packages/runmill/bench/ab.ts`, only with the user's approval) is the final word for anything going to main.",
];

export function formatRun(results: SimResult[], checks: Check[]): string {
  const lines = ["# Load simulation (Layer 2), one engine", ""];
  lines.push(
    "Local, in one workerd thread: a proxy for deployed behaviour, not a measurement of it. See docs/verification.md.",
    ""
  );
  lines.push(...checkTable(checks), "");
  for (const r of results) lines.push(formatResult(r), "");
  return lines.join("\n");
}

function checkTable(checks: Check[], withBase = false): string[] {
  const head = withBase ? "| scenario | check | | base | candidate | note |" : "| scenario | check | | value | note |";
  const sep = withBase ? "|---|---|---|---|---|---|" : "|---|---|---|---|---|";
  return [
    head,
    sep,
    ...checks.map((c) =>
      withBase
        ? `| ${c.scenario} | ${c.name} | ${mark(c.verdict)} | ${c.base ?? ""} | ${c.candidate} | ${c.detail} |`
        : `| ${c.scenario} | ${c.name} | ${mark(c.verdict)} | ${c.candidate} | ${c.detail} |`
    ),
  ];
}

export function formatComparison(r: SimComparison, base: SimResult[], cand: SimResult[]): string {
  const lines = ["# Load simulation (Layer 2): base against candidate", "", ...LIMITS_BANNER, ""];
  lines.push(
    `Base ${base[0]?.engine ?? "?"}, candidate ${cand[0]?.engine ?? "?"}. Local, in one workerd thread: a proxy for deployed behaviour. ` +
      "A pass here does not clear a change for production; Layer 3 (packages/runmill/bench/ab.ts) is the final word, run only with approval.",
    ""
  );
  if (r.regressions.length) {
    lines.push(`**REGRESSION**: ${r.regressions.length} check(s) failed: ${[...new Set(r.regressions.map((c) => `${c.scenario}: ${c.name}`))].join("; ")}.`, "");
  }
  if (r.couldNotMeasure.length) {
    lines.push(`**COULD NOT MEASURE**: ${r.couldNotMeasure.join("; ")}. Not a pass, whatever the checks below say.`, "");
  }
  if (!r.regressions.length && !r.couldNotMeasure.length) lines.push("**PASS**: no check beyond its noise threshold.", "");
  lines.push(...checkTable(r.checks, true), "");
  lines.push("## Base", "");
  for (const x of base) lines.push(formatResult(x), "");
  lines.push("## Candidate", "");
  for (const x of cand) lines.push(formatResult(x), "");
  return lines.join("\n");
}
