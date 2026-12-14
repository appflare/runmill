/**
 * What a deployed A/B costs before it runs, and the limits no allowance can
 * lift.
 *
 * Everything here is pure: `estimate` prints these numbers without touching
 * Cloudflare, and `run` checks them before it deploys anything. The figures
 * are deliberately pessimistic. A trivial run cost about $10 to $12 per
 * million all-in at list price when the A/B was done by hand; the estimate
 * starts at $15 and multiplies by 1.5, so a run has to cost more than twice
 * the observed figure before the reservation is short.
 */

/** Every resource this tool creates is named with this prefix, and nothing else is ever deleted. */
export const PREFIX = "runmill-ab-";

/**
 * A worker name this tool could have created: the prefix, an eight character
 * run id, and a role. Sweep deletes exactly these and nothing else, so the
 * pattern is anchored at both ends and has no wildcard a neighbour could fall
 * into.
 */
export const TOOL_NAME = /^runmill-ab-[a-z0-9]{8}-(base|cand|probe)$/;

export const isToolName = (name: string): boolean => TOOL_NAME.test(name);

export type Role = "base" | "cand" | "probe";

export function workerName(runId: string, role: Role): string {
  const name = `${PREFIX}${runId}-${role}`;
  if (!isToolName(name)) throw new Error(`refusing to build a resource name outside the tool's prefix: ${name}`);
  return name;
}

export function newRunId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

// Hard ceilings. These are constants on purpose: no flag, environment
// variable, or allowance raises them. The full profile is 164k runs, so the
// run ceiling sits just above it.
export const MAX_RUNS_PER_INVOCATION = 200_000;
/** After this the driver stops sending load and tears down, whatever is left. */
export const MAX_WALL_MS = 90 * 60_000;
export const PROBE_MAX_WALL_MS = 10 * 60_000;
/** A deployed fixture refuses every request once deploy time + wall ceiling + this has passed. */
export const EXPIRY_MARGIN_MS = 15 * 60_000;

/** Starting price per million runs, a margin over the ~$10-12 observed by hand. */
export const BASE_USD_PER_MILLION_RUNS = 15;
export const SAFETY_FACTOR = 1.5;
/** Health controls, depth polling, harvests, readiness checks. */
export const FIXED_OVERHEAD_USD = 0.1;
/** A few hundred samples of four measurements costs well under a cent; this is the reservation. */
export const PROBE_ESTIMATE_USD = 0.05;

/** List prices, USD per million units. */
export const PRICES = {
  rowsWritten: 1.0,
  rowsRead: 0.001,
  doRequests: 0.15,
  /** Durable Object duration, billed in GB-s. */
  gbSeconds: 12.5,
  workerRequests: 0.3,
} as const;

export type Side = "base" | "cand";

export type Segment =
  | { kind: "flood"; runsPerLevel: number; levels: number[] }
  | { kind: "sustained"; task: "bench-noop" | "bench-noop-shard"; queue: "bench-flat" | "bench-shard8"; runs: number; concurrency: number };

export interface Step {
  name: string;
  segment: Segment;
  /** Which side goes first. Alternating the order is what lets the verdict separate a change from drift. */
  order: [Side, Side];
}

const flat = (runs: number): Segment => ({ kind: "sustained", task: "bench-noop", queue: "bench-flat", runs, concurrency: 64 });
const shard = (runs: number): Segment => ({ kind: "sustained", task: "bench-noop-shard", queue: "bench-shard8", runs, concurrency: 128 });

export type Profile = "quick" | "full";

export const PROFILES: Record<Profile, Step[]> = {
  // About 11k runs a side, in ABBA order so each ordering appears once.
  quick: [
    { name: "flat-5k", segment: flat(5_000), order: ["base", "cand"] },
    { name: "shard8-6k", segment: shard(6_000), order: ["cand", "base"] },
  ],
  // The matrix run by hand, then a replication in the reverse order.
  full: [
    { name: "flood", segment: { kind: "flood", runsPerLevel: 1_500, levels: [16, 32, 64, 128] }, order: ["base", "cand"] },
    { name: "flat-15k", segment: flat(15_000), order: ["base", "cand"] },
    { name: "shard8-30k", segment: shard(30_000), order: ["base", "cand"] },
    { name: "shard8-20k-rev", segment: shard(20_000), order: ["cand", "base"] },
    { name: "flat-5k-rev", segment: flat(5_000), order: ["cand", "base"] },
  ],
};

export const isProfile = (p: string): p is Profile => p === "quick" || p === "full";

/** Runs one side of a segment triggers. A flood sends every level to both tasks. */
export function segmentRuns(segment: Segment): number {
  return segment.kind === "flood" ? segment.runsPerLevel * segment.levels.length * 2 : segment.runs;
}

export function runsPerSide(steps: Step[]): number {
  return steps.reduce((sum, s) => sum + segmentRuns(s.segment), 0);
}

export interface Estimate {
  what: string;
  runs: number;
  usdPerMillion: number;
  variableUsd: number;
  safetyFactor: number;
  overheadUsd: number;
  /** What is reserved from the allowance before anything is deployed. */
  totalUsd: number;
}

const cents = (usd: number): number => Math.ceil(usd * 100 - 1e-9) / 100;

export function estimateProfile(profile: Profile, usdPerMillion = BASE_USD_PER_MILLION_RUNS): Estimate {
  const runs = 2 * runsPerSide(PROFILES[profile]);
  const variableUsd = (runs / 1e6) * usdPerMillion;
  return {
    what: `run --profile=${profile}`,
    runs,
    usdPerMillion,
    variableUsd,
    safetyFactor: SAFETY_FACTOR,
    overheadUsd: FIXED_OVERHEAD_USD,
    totalUsd: cents(variableUsd * SAFETY_FACTOR + FIXED_OVERHEAD_USD),
  };
}

export function estimateProbe(): Estimate {
  return {
    what: "probe",
    runs: 0,
    usdPerMillion: 0,
    variableUsd: 0,
    safetyFactor: 1,
    overheadUsd: PROBE_ESTIMATE_USD,
    totalUsd: PROBE_ESTIMATE_USD,
  };
}

/** Throws when a plan breaks a hard ceiling. */
export function checkCeilings(est: Estimate): void {
  if (est.runs > MAX_RUNS_PER_INVOCATION) {
    throw new Error(`${est.what} plans ${est.runs} runs, over the hard ceiling of ${MAX_RUNS_PER_INVOCATION} per invocation`);
  }
}

/** One reconciled A/B, as the spend log records it. */
export interface Reconciled {
  runs: number;
  actualUsd: number;
}

/**
 * The price per million runs to estimate with: the starting figure, raised
 * (never lowered) when a recent reconciled run cost more than it. The 1.2
 * keeps a margin over what was observed, so the 1.5 safety factor stays a
 * safety factor rather than the whole of the headroom.
 */
export function calibratedUsdPerMillion(recent: Reconciled[]): number {
  let price = BASE_USD_PER_MILLION_RUNS;
  for (const r of recent.slice(-5)) {
    if (r.runs <= 0 || !Number.isFinite(r.actualUsd)) continue;
    price = Math.max(price, (r.actualUsd / r.runs) * 1e6 * 1.2);
  }
  return Math.round(price * 100) / 100;
}

export function describeEstimate(est: Estimate): string {
  if (est.runs === 0) return `${est.what}: fixed reservation $${est.totalUsd.toFixed(2)}`;
  return [
    `${est.what}: ${est.runs.toLocaleString("en-US")} runs (both sides)`,
    `  ${est.runs.toLocaleString("en-US")} x $${est.usdPerMillion}/M = $${est.variableUsd.toFixed(3)}`,
    `  x ${est.safetyFactor} safety + $${est.overheadUsd.toFixed(2)} overhead = $${est.totalUsd.toFixed(2)} reserved`,
  ].join("\n");
}
