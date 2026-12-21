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
import { backlogFloor, DEFAULT_COMPRESSION, LIVE_RUNS_WARN, SETTLED_IDLE_MS, SUSTAIN_SECONDS, type SimResult, type Summary } from "./profile";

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
   * Seconds of backlog (more runs waiting than `backlogFloor`) both sides
   * need before completions per second under backlog is judged. A rate over
   * a moment shorter than that swings with where the moment falls, and
   * completions a second overall and drain time judge throughput anyway.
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
  checks.push(...harnessWarnings(r, s));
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

/**
 * Share of evicted run objects that may be woken again before a run warns.
 * At 10x the shard re-dispatches a few runs it finds slow (an extra start a
 * run in some hundreds, see docs/verification.md), and some of those reach a
 * run already evicted: 24 to 55 of about 8,000 to 8,300 in `flat` and
 * `flat-slow` on the 21 December 2026 engine.
 */
export const REAWAKENED_WARN = 0.01;

/**
 * The methods that may wake an evicted run object without a warning: the
 * shard's re-dispatch (`start`) and its lost-dispatch question
 * (`checkDispatch`), the 10x distortion above. Any other is the engine
 * sending a completed run something, which the harness's early eviction
 * turns from a warm call into a wake from storage.
 */
export const REAWAKEN_EXPECTED = new Set(["start", "checkDispatch"]);

/**
 * How far the candidate's share of evicted runs woken again may pass base's
 * before a compare warns: more than `ratio` times base's share, and by more
 * than `points` of the evicted. Base's own share moved from 0.3 to 0.7% in
 * `flat` between runs of one tree, under both.
 */
export const REAWAKENED_VS_BASE = { ratio: 2, points: 0.005 };

const reawakenShare = (r: SimResult) => (r.reawakened ?? 0) / Math.max(1, r.evicted ?? 0);
const reawakenedBy = (r: SimResult) =>
  Object.entries(r.reawakenedBy ?? {})
    .map(([m, n]) => `${m} ${n}`)
    .join(", ");

/**
 * What makes a run's harness less trustworthy, as warnings: live run objects
 * near local SQLite's limit, and run objects woken after the harness evicted
 * them (see `SETTLED_IDLE_MS`), which a deployed object would have served
 * warm: more than `REAWAKENED_WARN` of them, any woken by a method outside
 * `REAWAKEN_EXPECTED`, or, given base's result, a share well above base's
 * (`REAWAKENED_VS_BASE`).
 */
export function harnessWarnings(r: SimResult, s: string, side?: string, base?: SimResult): Check[] {
  const checks: Check[] = [];
  const who = side ? `${side}: ` : "";
  if ((r.liveRunsPeak ?? 0) > LIVE_RUNS_WARN) {
    checks.push({
      scenario: s,
      name: `${who}live run objects under ${LIVE_RUNS_WARN}`,
      verdict: "warn",
      candidate: `peak ${r.liveRunsPeak}`,
      detail: "local SQLite gives out near 3,000 open databases in one workerd (SQLITE_NOMEM); lower the scenario's backlog",
    });
  }
  if ((r.reawakened ?? 0) > REAWAKENED_WARN * Math.max(1, r.evicted ?? 0)) {
    checks.push({
      scenario: s,
      name: `${who}no run woken after eviction`,
      verdict: "warn",
      candidate: `${r.reawakened} of ${r.evicted} evicted (${reawakenedBy(r)})`,
      detail: `more than ${REAWAKENED_WARN * 100}% of the completed runs evicted after ${SETTLED_IDLE_MS} ms idle were sent a request afterwards, which a deployed object would have served warm`,
    });
  }
  const unexpected = Object.entries(r.reawakenedBy ?? {}).filter(([m, n]) => n > 0 && !REAWAKEN_EXPECTED.has(m));
  if (unexpected.length) {
    checks.push({
      scenario: s,
      name: `${who}runs woken after eviction only by a re-dispatch`,
      verdict: "warn",
      candidate: unexpected.map(([m, n]) => `${m} ${n}`).join(", "),
      detail: `a completed run was sent something other than ${[...REAWAKEN_EXPECTED].join(" or ")} after ${SETTLED_IDLE_MS} ms idle; each woke it from storage where a deployed object would have served it warm`,
    });
  }
  if (base !== undefined) {
    const [bs, cs] = [reawakenShare(base), reawakenShare(r)];
    if (cs > REAWAKENED_VS_BASE.ratio * bs && cs - bs > REAWAKENED_VS_BASE.points) {
      checks.push({
        scenario: s,
        name: `${who}runs woken after eviction near base's`,
        verdict: "warn",
        base: `${base.reawakened ?? 0} of ${base.evicted ?? 0} (${f1(bs * 100)}%)`,
        candidate: `${r.reawakened ?? 0} of ${r.evicted ?? 0} (${f1(cs * 100)}%; ${reawakenedBy(r)})`,
        detail: `more than ${REAWAKENED_VS_BASE.ratio}x base's share and ${REAWAKENED_VS_BASE.points * 100} points above it: the candidate sends completed runs more, and the harness's early eviction makes each a wake from storage`,
      });
    }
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
    for (const q of ["p50", "p99"] as const) {
      if (bs.n === 0 || cs.n === 0) {
        // Never 0 against 0 read as a pass.
        checks.push({
          scenario: s,
          name: `${name} ${q}`,
          verdict: "warn",
          base: bs.n === 0 ? "not measured" : `${f1(bs[q])} ms`,
          candidate: cs.n === 0 ? "not measured" : `${f1(cs[q])} ms`,
          detail: "no sample on a side, so not judged",
        });
      } else checks.push(relative(s, `${name} ${q}`, bs[q], cs[q], t.latencyPct, true, " ms", t.latencyAbsMs));
    }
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
    checks.push(...harnessWarnings(r, s, side, side === "candidate" ? b : undefined));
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
 * Only what `compare.md` prints for a side; verdicts are `compareScenarioRuns`'.
 */
export function medianRun(runs: SimResult[]): SimResult {
  if (runs.length === 0) throw new Error("medianRun of no runs");
  const sorted = [...runs].sort((a, b) => a.drainSeconds - b.drainSeconds);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

/**
 * The checks `run` fails against every run of `refs` but itself: what is wrong
 * with this run whichever of base's runs it is held to. Empty when `refs`
 * holds no other run.
 */
export function failedAgainstAll(run: SimResult, refs: SimResult[], t: Thresholds = DEFAULT_THRESHOLDS): Set<string> {
  let common: Set<string> | undefined;
  for (const ref of refs) {
    if (ref === run) continue;
    const fails = new Set(compareScenario(ref, run, t).filter((c) => c.verdict === "fail").map((c) => c.name));
    common = common === undefined ? fails : new Set([...common].filter((n) => fails.has(n)));
  }
  return common ?? new Set();
}

/** One run of a scenario that was run more than once a side, and the checks it failed (see `compareScenarioRuns`). */
export interface RunVerdict {
  scenario: string;
  side: "base" | "candidate";
  /** 1-based, in the order measured. */
  run: number;
  drainSeconds: number;
  failed: string[];
}

/**
 * One scenario's checks over every run of it on each side.
 *
 * Run once a side, it is `compareScenario`. Run more often (a scenario that
 * failed is run again), each check is judged on its own runs: a candidate run
 * fails a check when it fails it against every base run, a base run when it
 * fails it against every other base run, and the check fails when more
 * candidate runs fail it than base runs. So a candidate that collapses one
 * time in five fails whenever a collapsed run is among its runs, unless base
 * fell into the same mode as often: no median can vote a bad run away. A
 * stray slow run on base excuses one on the candidate, and nothing more.
 *
 * Each row shows base's and the candidate's median runs (by drain time),
 * except a failed check, which shows the first candidate run that failed it
 * against base's median run. Every row says how many runs failed it a side.
 */
export function compareScenarioRuns(
  base: SimResult[],
  cand: SimResult[],
  t: Thresholds = DEFAULT_THRESHOLDS
): { checks: Check[]; runs: RunVerdict[] } {
  if (base.length === 1 && cand.length === 1) return { checks: compareScenario(base[0]!, cand[0]!, t), runs: [] };
  const refB = medianRun(base);
  const ref = compareScenario(refB, medianRun(cand), t);
  const candFails = cand.map((c) => failedAgainstAll(c, base, t));
  const baseFails = base.map((b) => failedAgainstAll(b, base, t));
  const names = [...new Set([...ref.map((c) => c.name), ...candFails.flatMap((f) => [...f]), ...baseFails.flatMap((f) => [...f])])];
  const checks: Check[] = [];
  for (const name of names) {
    const k = candFails.filter((f) => f.has(name)).length;
    const m = baseFails.filter((f) => f.has(name)).length;
    const tally = `runs failing it: candidate ${k} of ${cand.length}, base ${m} of ${base.length}`;
    const firstBad = cand[candFails.findIndex((f) => f.has(name))];
    const shown =
      (k > m && firstBad ? compareScenario(refB, firstBad, t).find((c) => c.name === name) : undefined) ??
      ref.find((c) => c.name === name) ??
      cand.map((c) => compareScenario(refB, c, t).find((x) => x.name === name)).find((x) => x !== undefined);
    if (!shown) continue;
    const verdict: Verdict = k > m ? "fail" : shown.verdict === "fail" ? "warn" : shown.verdict;
    checks.push({ ...shown, verdict, detail: `${shown.detail ? `${shown.detail}; ` : ""}${tally}` });
  }
  const runs: RunVerdict[] = [
    ...base.map((r, i) => ({ scenario: r.scenario.name, side: "base" as const, run: i + 1, drainSeconds: r.drainSeconds, failed: [...baseFails[i]!] })),
    ...cand.map((r, i) => ({ scenario: r.scenario.name, side: "candidate" as const, run: i + 1, drainSeconds: r.drainSeconds, failed: [...candFails[i]!] })),
  ];
  return { checks, runs };
}

export interface SimComparison {
  checks: Check[];
  regressions: Check[];
  /** Each run of a scenario run more than once a side, and what it failed. */
  runs: RunVerdict[];
  /** Why the comparison is not a full one; non-empty means it can never pass. */
  couldNotMeasure: string[];
}

/**
 * Every scenario, base against candidate. Either side may hold several runs
 * of a scenario (`compare` runs a failing one again); see `compareScenarioRuns`.
 */
export function compareResults(base: SimResult[], cand: SimResult[], t: Thresholds = DEFAULT_THRESHOLDS): SimComparison {
  const checks: Check[] = [];
  const runs: RunVerdict[] = [];
  const couldNotMeasure: string[] = [];
  if (base.length === 0) couldNotMeasure.push("no base results");
  if (cand.length === 0) couldNotMeasure.push("no candidate results");
  const names = (rs: SimResult[]) => [...new Set(rs.map((r) => r.scenario.name))];
  const of = (rs: SimResult[], name: string) => rs.filter((r) => r.scenario.name === name);
  for (const name of names(cand)) {
    const bs = of(base, name);
    if (bs.length === 0) couldNotMeasure.push(`${name} not measured on base`);
    else {
      const r = compareScenarioRuns(bs, of(cand, name), t);
      checks.push(...r.checks);
      runs.push(...r.runs);
    }
  }
  for (const name of names(base)) {
    if (of(cand, name).length === 0) couldNotMeasure.push(`${name} not measured on the candidate`);
  }
  if (checks.length === 0 && base.length > 0 && cand.length > 0) couldNotMeasure.push("no check ran");
  return { checks, regressions: checks.filter((c) => c.verdict === "fail"), runs, couldNotMeasure };
}

const mark = (v: Verdict) => (v === "fail" ? "FAIL" : v === "warn" ? "warn" : "ok");

function scenarioLine(r: SimResult): string {
  const sc = r.scenario;
  const load = `${sc.load.pending} runs kept waiting for ${sc.load.seconds} s (${r.offered} offered, ${r.offeredRate}/s), the first ${sc.load.preload} in bulk`;
  const lat = sc.latency ? `latency ${sc.latency.scale}x calibrated` : "no latency";
  return `${sc.shards} shard(s) x ${sc.slots} slots, ${load}, time compressed ${sc.compression}x, ${lat}`;
}

/** The headline figures of one result, as markdown. */
export function formatResult(r: SimResult): string {
  const lines: string[] = [];
  lines.push(`### ${r.scenario.name} (${r.engine ?? "engine"})`, "", scenarioLine(r), "");
  lines.push("| figure | value |", "|---|---|");
  const row = (k: string, v: string) => lines.push(`| ${k} | ${v} |`);
  row("completed / accepted", `${r.completed} / ${r.accepted}${r.drained ? "" : " (did not drain)"}`);
  row("drain time", `${f1(r.drainSeconds)} s (backlog held for ${f1(r.loadSeconds)} s)`);
  row("peak backlog (pending)", `${r.peakPending}, ${r.backlogSeconds} s with more than ${backlogFloor(r.scenario)} waiting`);
  row("completions/s under backlog", f1(r.backlogCompletionRate));
  row("slot hold p50 / p99 / max", `${r.slotHold.p50} / ${r.slotHold.p99} / ${r.slotHold.max} ms (interval ${r.lostDispatchMs} ms)`);
  row("end-to-end p50 / p99", `${r.endToEnd.p50} / ${r.endToEnd.p99} ms`);
  row(
    "accept p50 / p99",
    r.accept.n === 0 ? "not measured" : `${r.accept.p50} / ${r.accept.p99} ms${r.scenario.load.bulk ? ", a bulk chunk of 100 each" : ""}`
  );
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
  const by = reawakenedBy(r);
  row("run objects live, peak / evicted / woken after eviction", `${r.liveRunsPeak} / ${r.evicted} / ${r.reawakened}${by ? ` (${by})` : ""}`);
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
 * Runs a scenario offers per second of its window, lowest and highest across
 * the default scenarios (21 December 2026 engine: 4,331 in `flat-cloud` to
 * 12,300 in `shard8` over 15 s), for the banner.
 */
const RUNS_PER_WINDOW_PER_S = { min: 280, max: 820 };

/**
 * The limits of a Layer 2 result, measured (docs/verification.md, "What it
 * cannot see"). Printed at the top of every compare so nobody reads a pass
 * as clearance.
 */
export const LIMITS_BANNER = [
  "> **What this is worth.** See docs/verification.md, \"What it cannot see\".",
  "> - A scenario is run again only when its first comparison failed, so a change that goes wrong in one run out of five is caught in about one compare out of five. Compare a timing-sensitive change more than once.",
  `> - Each scenario holds its backlog for ${SUSTAIN_SECONDS} s (${SUSTAIN_SECONDS * DEFAULT_COMPRESSION} s deployed in the ${DEFAULT_COMPRESSION}x scenarios; the two cloud ones run at 1x), about ${RUNS_PER_WINDOW_PER_S.min * SUSTAIN_SECONDS} to ${RUNS_PER_WINDOW_PER_S.max * SUSTAIN_SECONDS} runs: a fault that needs longer, or more runs, to build may not show.`,
  "> - `shard8` did not reproduce the deployed eight-shard regression; there a bad candidate can look like a win.",
  "> - Effective latency is timer lateness on the one workerd thread, not the model: in `flat`, calls to runs asked about 40 ms and slept about 300 ms.",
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
  if (r.runs.length) {
    lines.push(
      "Each run of a scenario run more than once a side, and the checks it failed: a candidate run against every base run, " +
        "a base run against every other base run. A check fails when more candidate runs fail it than base runs.",
      ""
    );
    lines.push("| scenario | side | run | drain | failed |", "|---|---|---|---|---|");
    for (const v of r.runs) lines.push(`| ${v.scenario} | ${v.side} | ${v.run} | ${f1(v.drainSeconds)} s | ${v.failed.join(", ") || "none"} |`);
    lines.push("");
  }
  // One run a scenario a side: the median one where there are several (every run is in compare.json).
  const shown = (rs: SimResult[]) => [...new Set(rs.map((x) => x.scenario.name))].map((n) => medianRun(rs.filter((x) => x.scenario.name === n)));
  lines.push("## Base", "");
  for (const x of shown(base)) lines.push(formatResult(x), "");
  lines.push("## Candidate", "");
  for (const x of shown(cand)) lines.push(formatResult(x), "");
  return lines.join("\n");
}
