/**
 * The cost ledger's types, prices and reports: everything about a ledger
 * that does not need the local runtime, so the CLI (`cli.ts`) can read,
 * print and compare ledgers under Bun. Measuring is `ledger.ts`.
 */

/** List prices, US dollars per million units (Workers Paid, no free allowance). */
export const PRICES = {
  rowsWritten: 1.0,
  rowsRead: 0.001,
  requests: 0.15,
  workerRequests: 0.3,
  /** Per million GB-s. Not measured locally: see README.md. */
  durationGbS: 12.5,
} as const;

/** Rounded to three places, so a mean over several runs prints and compares stably. */
export const round = (n: number) => Math.round(n * 1000) / 1000;

/** Units a change is held to, in `budget.json` and by `compare.ts`. */
export const BILLED_UNITS = ["rowsWritten", "rowsRead", "requests", "workerRequests"] as const;
export type BilledUnit = (typeof BILLED_UNITS)[number];

export interface RoleCost {
  /** Objects of the role the scenario touched. */
  objects: number;
  /** Rows written as billed: cursors and key-value writes, no alarm, no depth sample. */
  rowsWritten: number;
  /** Rows the depth sample wrote: paced by the minute, not by runs. */
  depthRowsWritten: number;
  rowsRead: number;
  /** Durable Object requests: entries into an object, by RPC method or `alarm`. */
  requests: number;
  requestsByMethod: Record<string, number>;
  alarmsSet: number;
  alarmsDeleted: number;
  /** Key-value operations: `put`, `delete`, `get`, `list`. */
  kvOps: number;
  /** Calls the role's objects made on other objects, by `role.method` of the callee. */
  callsOut: number;
  callsOutByTarget: Record<string, number>;
}

export interface ScenarioCost {
  scenario: string;
  temp: "cold" | "warm";
  /** What one unit of `perUnit` is. */
  unit: string;
  /** Units the measurement covered; every figure below is divided by it. */
  units: number;
  total: Omit<RoleCost, "requestsByMethod" | "callsOutByTarget" | "objects"> & {
    objects: number;
    /** Calls into the scenario's objects from outside them: the harness, standing in for the Worker. */
    workerRequests: number;
  };
  byRole: Record<string, RoleCost>;
  /** Dollars per million units at list price, by unit, duration excluded. */
  dollarsPerMillion: Record<BilledUnit | "total", number>;
}

export interface Ledger {
  version: 1;
  generatedAt: string;
  /** `git describe` of the engine measured, filled in by the CLI. */
  engine?: string;
  prices: typeof PRICES;
  scenarios: ScenarioCost[];
}

/** Dollars per million units at list price. The depth sample's rows are billed too, so they count here. */
export function dollars(t: ScenarioCost["total"]): ScenarioCost["dollarsPerMillion"] {
  const d = {
    rowsWritten: round((t.rowsWritten + t.depthRowsWritten) * PRICES.rowsWritten),
    rowsRead: round(t.rowsRead * PRICES.rowsRead),
    requests: round(t.requests * PRICES.requests),
    workerRequests: round(t.workerRequests * PRICES.workerRequests),
  };
  return { ...d, total: round(d.rowsWritten + d.rowsRead + d.requests + d.workerRequests) };
}

/** A scenario's key in budgets and comparisons: `name (temp)`. */
export const keyOf = (s: Pick<ScenarioCost, "scenario" | "temp">) => `${s.scenario} (${s.temp})`;

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ""));

/** The ledger as markdown: a summary, the dollar prediction, then each scenario by role. */
export function formatLedger(l: Ledger): string {
  const out: string[] = [];
  out.push(`# Cost ledger${l.engine ? ` of ${l.engine}` : ""}`, "");
  out.push(
    "Per unit (see each scenario's unit). Rows written exclude alarms and the depth sample, shown apart. " +
      "Worker requests are the harness's calls in, one per client call a deployment would make.",
    ""
  );
  out.push("| scenario | temp | rows written | rows read | DO requests | Worker req | alarms set | KV ops | calls out | depth rows |");
  out.push("|---|---|--:|--:|--:|--:|--:|--:|--:|--:|");
  for (const s of l.scenarios) {
    const t = s.total;
    out.push(
      `| ${s.scenario} | ${s.temp} | ${fmt(t.rowsWritten)} | ${fmt(t.rowsRead)} | ${fmt(t.requests)} | ${fmt(t.workerRequests)} | ` +
        `${fmt(t.alarmsSet)} | ${fmt(t.kvOps)} | ${fmt(t.callsOut)} | ${fmt(t.depthRowsWritten)} |`
    );
  }
  out.push("", "## Prediction: dollars per million units at list price", "");
  out.push(
    `Rows written $${PRICES.rowsWritten}/M (depth rows included), rows read $${PRICES.rowsRead}/M, ` +
      `DO requests $${PRICES.requests}/M, Worker requests $${PRICES.workerRequests}/M. ` +
      `Duration ($${PRICES.durationGbS}/M GB-s) is not measured and not included.`,
    ""
  );
  out.push("| scenario | temp | rows written | rows read | DO requests | Worker req | total $/M |");
  out.push("|---|---|--:|--:|--:|--:|--:|");
  for (const s of l.scenarios) {
    const d = s.dollarsPerMillion;
    out.push(
      `| ${s.scenario} | ${s.temp} | ${d.rowsWritten.toFixed(2)} | ${d.rowsRead.toFixed(3)} | ${d.requests.toFixed(2)} | ` +
        `${d.workerRequests.toFixed(2)} | ${d.total.toFixed(2)} |`
    );
  }
  out.push("", "## By role", "");
  for (const s of l.scenarios) {
    out.push(`### ${s.scenario} (${s.temp}), per ${s.unit}${s.units > 1 ? `, mean of ${s.units}` : ""}`, "");
    out.push("| role | objects | rows written | rows read | DO requests | alarms set/deleted | KV ops | calls out | requests by method | calls out by target |");
    out.push("|---|--:|--:|--:|--:|--:|--:|--:|---|---|");
    for (const [name, c] of Object.entries(s.byRole)) {
      const methods = Object.entries(c.requestsByMethod).map(([k, n]) => `${k} ${fmt(n)}`).join(", ");
      const targets = Object.entries(c.callsOutByTarget).map(([k, n]) => `${k} ${fmt(n)}`).join(", ");
      out.push(
        `| ${name} | ${c.objects} | ${fmt(c.rowsWritten)}${c.depthRowsWritten ? ` (+${fmt(c.depthRowsWritten)} depth)` : ""} | ${fmt(c.rowsRead)} | ` +
          `${fmt(c.requests)} | ${fmt(c.alarmsSet)}/${fmt(c.alarmsDeleted)} | ${fmt(c.kvOps)} | ${fmt(c.callsOut)} | ${methods} | ${targets} |`
      );
    }
    out.push("");
  }
  return out.join("\n");
}

/**
 * Of two measurements of the same code, each scenario's cheaper one. A run
 * can cost a request more when a timer races the work it backs up (a run
 * arms an alarm 200 ms out while its duties are in flight, and on a slow
 * machine it fires); never less. So the cheaper of two is the code's cost.
 */
export function cheaper(a: Ledger, b: Ledger): Ledger {
  const other = new Map(b.scenarios.map((s) => [keyOf(s), s]));
  const scenarios = a.scenarios.map((s) => {
    const o = other.get(keyOf(s));
    return o && o.dollarsPerMillion.total < s.dollarsPerMillion.total ? o : s;
  });
  return { ...a, scenarios };
}

// Comparison

/** Units shown beside the billed ones when they change; never a regression on their own. */
export const INFO_UNITS = ["alarmsSet", "kvOps", "callsOut", "depthRowsWritten"] as const;

/** What one unit of a scenario measured on one side, over every measurement of it. */
export interface Range {
  lo: number;
  hi: number;
  /** The middle measurement; of an even count, the mean of the middle two. */
  median: number;
  /** Measurements. */
  n: number;
}

export interface Change {
  /** `scenario (temp)`. */
  key: string;
  scenario: string;
  unit: string;
  /** Base's highest measurement: the single one when it was measured once. */
  base: number;
  /** The candidate's lowest measurement: the single one when it was measured once. */
  candidate: number;
  baseRange: Range;
  candidateRange: Range;
  /** Percent change from `base` to `candidate`, or `null` from a base of 0. */
  pct: number | null;
  /**
   * A billed unit that rose by more than the threshold: the candidate's
   * lowest above base's highest, or, where base measured the same every
   * time, the candidate's median above it.
   */
  regression: boolean;
  /** A regression the allowlist lets through. */
  allowed: boolean;
}

export interface Comparison {
  thresholdPct: number;
  changes: Change[];
  /** Regressions not allowed, and scenarios one side measured and the other did not. */
  regressions: Change[];
  /**
   * Billed units base measured the same every time (more than once) and the
   * candidate did not, reaching above base: a race the candidate may have
   * added, on fewer than half its measurements, or it would be a regression.
   */
  newlyVaried: Change[];
  /**
   * Billed units, not regressions, whose candidate median is above base's by
   * more than the threshold: within the ranges both sides vary by, but dearer
   * in the middle. A warning, never a failure.
   */
  risen: Change[];
}

const NO_RANGE: Range = { lo: 0, hi: 0, median: 0, n: 0 };

const medianOf = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

const pctOver = (from: number, to: number): number | null => (from === 0 ? (to === 0 ? 0 : null) : round(((to - from) / from) * 100));
const above = (from: number, to: number, thresholdPct: number) => {
  const p = pctOver(from, to);
  return to > from && (p === null || p > thresholdPct);
};

/**
 * Each unit of each scenario, base against candidate, over every ledger each
 * side measured (the first measures every scenario; later ones, from
 * `compare`'s confirmation, only some). A billed unit (see `BILLED_UNITS`)
 * regresses when the candidate's lowest measurement is above base's highest
 * by more than `thresholdPct` percent, or above a base of 0 at all. Where
 * base measured a unit the same every time (more than once), it also
 * regresses when the candidate's median is above that by the threshold: a
 * race the candidate added, dearer on half its measurements or more, cannot
 * hide behind its one cheap measurement. (The race #36 fixed read 4 more rows
 * about half the time.)
 *
 * A scenario whose cost depends on a race or on a random id (see README.md,
 * "What repeats and what does not") measures differently from one run to the
 * next, so one measurement a side is not enough to call a rise. Measured
 * several times, the rule holds a change to the noise its own scenario shows:
 * one that repeats exactly is held to every row, one that varies to a rise
 * past what it varies by. With one measurement a side it is the plain
 * comparison.
 *
 * An `allow` entry lets a regression through: a unit (`requests`), a scenario
 * (`5 steps`, or `5 steps (warm)` for one temperature), or both
 * (`5 steps (warm):requests`).
 */
export function compareLedgerRuns(
  base: Ledger[],
  candidate: Ledger[],
  opts: { thresholdPct: number; allow?: string[] }
): Comparison {
  const allow = new Set(opts.allow ?? []);
  const byKey = (ls: Ledger[]) => {
    const m = new Map<string, ScenarioCost[]>();
    for (const l of ls) for (const s of l.scenarios) m.set(keyOf(s), [...(m.get(keyOf(s)) ?? []), s]);
    return m;
  };
  const b = byKey(base);
  const c = byKey(candidate);
  const range = (ss: ScenarioCost[], unit: BilledUnit | (typeof INFO_UNITS)[number]): Range => {
    const xs = ss.map((s) => s.total[unit]);
    return { lo: Math.min(...xs), hi: Math.max(...xs), median: medianOf(xs), n: xs.length };
  };
  const changes: Change[] = [];
  const regressions: Change[] = [];
  const newlyVaried: Change[] = [];
  const risen: Change[] = [];
  for (const key of new Set([...b.keys(), ...c.keys()])) {
    const bs = b.get(key);
    const cs = c.get(key);
    if (!bs || !cs) {
      const scenario = (bs ?? cs)![0]!.scenario;
      regressions.push({
        key,
        scenario,
        unit: bs ? "(missing in candidate)" : "(missing in base)",
        base: 0,
        candidate: 0,
        baseRange: NO_RANGE,
        candidateRange: NO_RANGE,
        pct: null,
        regression: true,
        allowed: false,
      });
      continue;
    }
    const scenario = bs[0]!.scenario;
    for (const unit of [...BILLED_UNITS, ...INFO_UNITS]) {
      const baseRange = range(bs, unit);
      const candidateRange = range(cs, unit);
      const bv = baseRange.hi;
      const cv = candidateRange.lo;
      const billed = (BILLED_UNITS as readonly string[]).includes(unit);
      const baseConstant = baseRange.n > 1 && baseRange.lo === baseRange.hi;
      const regression =
        billed && (above(bv, cv, opts.thresholdPct) || (baseConstant && above(bv, candidateRange.median, opts.thresholdPct)));
      const allowed =
        regression && [unit, key, scenario, `${key}:${unit}`, `${scenario}:${unit}`].some((a) => allow.has(a));
      const change = { key, scenario, unit, base: bv, candidate: cv, baseRange, candidateRange, pct: pctOver(bv, cv), regression, allowed };
      changes.push(change);
      if (regression && !allowed) regressions.push(change);
      if (!billed || regression) continue;
      if (baseConstant && candidateRange.lo < candidateRange.hi && candidateRange.hi > baseRange.hi) newlyVaried.push(change);
      else if (above(baseRange.median, candidateRange.median, opts.thresholdPct)) risen.push(change);
    }
  }
  return { thresholdPct: opts.thresholdPct, changes, regressions, newlyVaried, risen };
}

/** Two ledgers measured once each: `compareLedgerRuns` with one a side. */
export const compareLedgers = (base: Ledger, candidate: Ledger, opts: { thresholdPct: number; allow?: string[] }) =>
  compareLedgerRuns([base], [candidate], opts);

const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : fmt(n));

const varied = (ch: Change) => ch.baseRange.lo !== ch.baseRange.hi || ch.candidateRange.lo !== ch.candidateRange.hi;
const medians = (ch: Change) => `median ${fmt(ch.baseRange.median)} → ${fmt(ch.candidateRange.median)}`;
const span = (r: Range) => (r.lo === r.hi ? fmt(r.lo) : `${fmt(r.lo)}–${fmt(r.hi)}`);

function cell(ch: Change | undefined): string {
  if (!ch) return "";
  if (varied(ch)) {
    // Compared: the candidate's lowest against base's highest (see `compareLedgerRuns`).
    const flag = ch.regression ? (ch.allowed ? " (allowed)" : " **REGRESSION**") : "";
    return `${span(ch.baseRange)} → ${span(ch.candidateRange)} (varies)${flag}`;
  }
  if (ch.base === ch.candidate) return fmt(ch.base);
  const pct = ch.pct === null ? "new" : `${signed(ch.pct)}%`;
  const flag = ch.regression ? (ch.allowed ? " (allowed)" : " **REGRESSION**") : "";
  return `${fmt(ch.base)} → ${fmt(ch.candidate)} (${signed(round(ch.candidate - ch.base))}, ${pct})${flag}`;
}

/** The comparison as markdown: billed units, the dollar prediction, other units, and the roles behind each change. */
export function formatComparison(r: Comparison, base: Ledger, candidate: Ledger): string {
  const out: string[] = [];
  out.push(`# Cost ledger: ${base.engine ?? "base"} → ${candidate.engine ?? "candidate"}`, "");
  out.push(
    `Per unit, as in the ledger. A billed unit that rises by more than ${r.thresholdPct}% is a regression. ` +
      "Rows written exclude alarms and the depth sample.",
    ""
  );
  const byKey = new Map<string, Map<string, Change>>();
  for (const ch of r.changes) {
    let m = byKey.get(ch.key);
    if (!m) byKey.set(ch.key, (m = new Map()));
    m.set(ch.unit, ch);
  }
  const b = new Map(base.scenarios.map((s) => [keyOf(s), s]));
  const c = new Map(candidate.scenarios.map((s) => [keyOf(s), s]));
  out.push("| scenario | rows written | rows read | DO requests | Worker req | $/M (prediction) |");
  out.push("|---|---|---|---|---|---|");
  for (const [key, m] of byKey) {
    const bd = b.get(key)!.dollarsPerMillion.total;
    const cd = c.get(key)!.dollarsPerMillion.total;
    const usd = bd === cd ? bd.toFixed(2) : `${bd.toFixed(2)} → ${cd.toFixed(2)} (${signed(round(((cd - bd) / (bd || 1)) * 100))}%)`;
    out.push(`| ${key} | ${BILLED_UNITS.map((u) => cell(m.get(u))).join(" | ")} | ${usd} |`);
  }
  const info = [...byKey].filter(([, m]) => INFO_UNITS.some((u) => m.get(u)!.base !== m.get(u)!.candidate));
  if (info.length) {
    out.push("", "Other units (not gated):", "");
    out.push("| scenario | alarms set | KV ops | calls out | depth rows |");
    out.push("|---|---|---|---|---|");
    for (const [key, m] of info) out.push(`| ${key} | ${INFO_UNITS.map((u) => cell(m.get(u))).join(" | ")} |`);
  }
  // Where a change comes from: each role's rows written and requests.
  const moved = [...byKey].filter(([, m]) => BILLED_UNITS.some((u) => m.get(u)!.base !== m.get(u)!.candidate));
  if (moved.length) {
    out.push("", "By role, for each scenario that changed:", "");
    out.push("| scenario | role | rows written | rows read | DO requests | requests by method |");
    out.push("|---|---|---|---|---|---|");
    for (const [key] of moved) {
      const bs = b.get(key)!;
      const cs = c.get(key)!;
      for (const role of [...new Set([...Object.keys(bs.byRole), ...Object.keys(cs.byRole)])].sort()) {
        const br = bs.byRole[role];
        const cr = cs.byRole[role];
        const pair = (u: "rowsWritten" | "rowsRead" | "requests") => {
          const x = br?.[u] ?? 0;
          const y = cr?.[u] ?? 0;
          return x === y ? fmt(x) : `${fmt(x)} → ${fmt(y)}`;
        };
        const methods = [...new Set([...Object.keys(br?.requestsByMethod ?? {}), ...Object.keys(cr?.requestsByMethod ?? {})])]
          .sort()
          .map((k) => {
            const x = br?.requestsByMethod[k] ?? 0;
            const y = cr?.requestsByMethod[k] ?? 0;
            return x === y ? `${k} ${fmt(x)}` : `${k} ${fmt(x)} → ${fmt(y)}`;
          })
          .join(", ");
        if ([pair("rowsWritten"), pair("rowsRead"), pair("requests")].every((p) => p === "0")) continue;
        out.push(`| ${key} | ${role} | ${pair("rowsWritten")} | ${pair("rowsRead")} | ${pair("requests")} | ${methods} |`);
      }
    }
  }
  const measuredAgain = r.changes.filter((ch) => ch.baseRange.n > 1 || ch.candidateRange.n > 1);
  if (measuredAgain.length) {
    const keys = [...new Set(measuredAgain.map((ch) => `${ch.key} (${ch.baseRange.n} and ${ch.candidateRange.n} times)`))];
    out.push(
      "",
      `Measured again on both sides: ${keys.join("; ")}. A range is the lowest–highest measured; a unit ` +
        "regresses when the candidate's lowest is above base's highest by more than the threshold, or, where base " +
        "measured the same every time, when the candidate's median is above it by more than the threshold."
    );
  }
  if (r.newlyVaried.length) {
    out.push(
      "",
      "**Warning**: varied on the candidate where base measured the same every time, dearer on fewer than half the " +
        "measurements (not a regression; read the change for a new race):",
      ""
    );
    for (const ch of r.newlyVaried) out.push(`- ${ch.key}: ${ch.unit} ${cell(ch)}, ${medians(ch)}`);
  }
  if (r.risen.length) {
    out.push(
      "",
      `**Warning**: the candidate's median is more than ${r.thresholdPct}% above base's, inside the ranges both sides vary ` +
        "by (not a regression; a rise this size on a scenario that varies needs more measurements to call):",
      ""
    );
    for (const ch of r.risen) out.push(`- ${ch.key}: ${ch.unit} ${cell(ch)}, ${medians(ch)}`);
  }
  out.push("");
  if (r.regressions.length === 0) {
    out.push(`No billed unit rose by more than ${r.thresholdPct}%.`);
  } else {
    out.push(`${r.regressions.length} regression${r.regressions.length === 1 ? "" : "s"}:`, "");
    for (const ch of r.regressions) {
      out.push(ch.unit.startsWith("(") ? `- ${ch.key}: ${ch.unit}` : `- ${ch.key}: ${ch.unit} ${cell(ch)}${varied(ch) ? `, ${medians(ch)}` : ""}`);
    }
    out.push("", "Allow one with `--allow \"<scenario> (<temp>):<unit>\"` if the rise is intended.");
  }
  return out.join("\n");
}

/** Marker the measure file prints the ledger's JSON after, for the CLI to pick up. */
export const LEDGER_MARKER = "RUNMILL_LEDGER_JSON ";
