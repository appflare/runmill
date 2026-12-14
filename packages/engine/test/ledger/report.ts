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

export interface Change {
  /** `scenario (temp)`. */
  key: string;
  scenario: string;
  unit: string;
  base: number;
  candidate: number;
  /** Percent change, or `null` from a base of 0. */
  pct: number | null;
  /** A billed unit that rose by more than the threshold. */
  regression: boolean;
  /** A regression the allowlist lets through. */
  allowed: boolean;
}

export interface Comparison {
  thresholdPct: number;
  changes: Change[];
  /** Regressions not allowed, and scenarios one side measured and the other did not. */
  regressions: Change[];
}

/**
 * Each unit of each scenario, base against candidate. A billed unit (see
 * `BILLED_UNITS`) regresses when the candidate's is above the base's by more
 * than `thresholdPct` percent, or above a base of 0 at all. An `allow` entry
 * lets a regression through: a unit (`requests`), a scenario (`5 steps`, or
 * `5 steps (warm)` for one temperature), or both (`5 steps (warm):requests`).
 */
export function compareLedgers(
  base: Ledger,
  candidate: Ledger,
  opts: { thresholdPct: number; allow?: string[] }
): Comparison {
  const allow = new Set(opts.allow ?? []);
  const b = new Map(base.scenarios.map((s) => [keyOf(s), s]));
  const c = new Map(candidate.scenarios.map((s) => [keyOf(s), s]));
  const changes: Change[] = [];
  const regressions: Change[] = [];
  for (const key of new Set([...b.keys(), ...c.keys()])) {
    const bs = b.get(key);
    const cs = c.get(key);
    if (!bs || !cs) {
      const scenario = (bs ?? cs)!.scenario;
      regressions.push({ key, scenario, unit: bs ? "(missing in candidate)" : "(missing in base)", base: 0, candidate: 0, pct: null, regression: true, allowed: false });
      continue;
    }
    for (const unit of [...BILLED_UNITS, ...INFO_UNITS]) {
      const bv = bs.total[unit];
      const cv = cs.total[unit];
      const pct = bv === 0 ? (cv === 0 ? 0 : null) : round(((cv - bv) / bv) * 100);
      const billed = (BILLED_UNITS as readonly string[]).includes(unit);
      const regression = billed && cv > bv && (pct === null || pct > opts.thresholdPct);
      const allowed =
        regression && [unit, key, bs.scenario, `${key}:${unit}`, `${bs.scenario}:${unit}`].some((a) => allow.has(a));
      const change = { key, scenario: bs.scenario, unit, base: bv, candidate: cv, pct, regression, allowed };
      changes.push(change);
      if (regression && !allowed) regressions.push(change);
    }
  }
  return { thresholdPct: opts.thresholdPct, changes, regressions };
}

const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : fmt(n));

function cell(ch: Change | undefined): string {
  if (!ch) return "";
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
  out.push("");
  if (r.regressions.length === 0) {
    out.push(`No billed unit rose by more than ${r.thresholdPct}%.`);
  } else {
    out.push(`${r.regressions.length} regression${r.regressions.length === 1 ? "" : "s"}:`, "");
    for (const ch of r.regressions) {
      out.push(ch.unit.startsWith("(") ? `- ${ch.key}: ${ch.unit}` : `- ${ch.key}: ${ch.unit} ${cell(ch)}`);
    }
    out.push("", "Allow one with `--allow \"<scenario> (<temp>):<unit>\"` if the rise is intended.");
  }
  return out.join("\n");
}

/** Marker the measure file prints the ledger's JSON after, for the CLI to pick up. */
export const LEDGER_MARKER = "RUNMILL_LEDGER_JSON ";
