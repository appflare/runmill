/**
 * What a side actually cost, from the fixture's own meter.
 *
 * Each deployed side counts its billed units as it runs (`app/meter.ts`) and
 * writes them to Workers Analytics Engine under its Worker's name, so the two
 * sides never mix and the figures outlive teardown. Cloudflare's GraphQL
 * Durable Object analytics are not used: a deleted namespace's rows are
 * dropped, and on this account the datasets have gone days without new rows.
 *
 * Analytics Engine samples under heavy write rates; every sum is weighted by
 * `_sample_interval`, which keeps it an unbiased estimate. Points arrive within
 * about a minute and nothing says when a run's are all in, so the figures
 * never move money (the allowance keeps the pre-flight estimate; see
 * allowance.ts), and the report calls them settled only when two consecutive
 * reads, both at least `ANALYTICS_SETTLE_MS` after the window ended, agree.
 * Anything less is labelled "possibly incomplete", and a cost verdict of
 * "better" is never drawn from it: missing points look exactly like a
 * cheaper candidate.
 */
import { METER_DATASET } from "./app/meter";
import { assertToolName, type CloudflareApi } from "./cloudflare";
import { PRICES, type Side } from "./plan";

/** Billed units one side counted. */
export interface Usage {
  rowsWritten: number;
  rowsRead: number;
  doRequests: number;
  workerRequests: number;
  /** Durable Object duration, GB-s: approximate, from active request time at 128 MB. */
  gbSeconds: number;
  /** Meter points Analytics Engine kept (after sampling); few points mean a noisy figure. Not priced. */
  points: number;
}

/** Memory Cloudflare bills Durable Object duration at, GB. */
const DO_MEMORY_GB = 0.125;

/** The Analytics Engine query for the given tags (Worker names), totals per tag. */
export function meterQuery(tags: string[]): string {
  for (const t of tags) assertToolName(t);
  const list = tags.map((t) => `'${t}'`).join(", ");
  const sum = (i: number, as: string): string => `SUM(_sample_interval * double${i}) AS ${as}`;
  return [
    `SELECT index1 AS tag, ${sum(1, "doRequests")}, ${sum(2, "rowsRead")}, ${sum(3, "rowsWritten")}, ${sum(4, "activeMs")}, ${sum(5, "workerRequests")}, count() AS points`,
    `FROM ${METER_DATASET}`,
    `WHERE index1 IN (${list}) AND timestamp > NOW() - INTERVAL '1' DAY`,
    "GROUP BY tag FORMAT JSON",
  ].join(" ");
}

interface MeterResponse {
  data?: Array<Record<string, unknown>>;
}

/** Totals per tag; a tag with no points yet is absent. */
export function parseMeter(body: MeterResponse): Record<string, Usage> {
  const out: Record<string, Usage> = {};
  for (const row of body.data ?? []) {
    const n = (k: string): number => {
      const v = Number(row[k] ?? 0);
      if (!Number.isFinite(v)) throw new Error(`Analytics Engine SQL: ${k} is not a number`);
      return v;
    };
    out[String(row.tag)] = {
      doRequests: n("doRequests"),
      rowsRead: n("rowsRead"),
      rowsWritten: n("rowsWritten"),
      workerRequests: n("workerRequests"),
      gbSeconds: (n("activeMs") / 1000) * DO_MEMORY_GB,
      points: n("points"),
    };
  }
  return out;
}

/** Each side's metered usage; a side with no points yet is absent. */
export async function fetchMeter(api: CloudflareApi, names: Record<Side, string>): Promise<SideUsage> {
  const body = await api.analyticsSql<MeterResponse>(meterQuery([names.base, names.cand]));
  const byTag = parseMeter(body);
  const out: SideUsage = {};
  for (const side of ["base", "cand"] as const) {
    const u = byTag[names[side]];
    if (u !== undefined) out[side] = u;
  }
  return out;
}

export interface SideCost {
  runs: number;
  usage: Usage;
  usd: { rowsWritten: number; rowsRead: number; doRequests: number; duration: number; workerRequests: number; total: number };
  perRun: { rowsWritten: number; rowsRead: number; doRequests: number; workerRequests: number; gbSeconds: number; usdPerMillion: number };
}

export function sideCost(usage: Usage, runs: number): SideCost {
  const usd = {
    rowsWritten: (usage.rowsWritten / 1e6) * PRICES.rowsWritten,
    rowsRead: (usage.rowsRead / 1e6) * PRICES.rowsRead,
    doRequests: (usage.doRequests / 1e6) * PRICES.doRequests,
    duration: (usage.gbSeconds / 1e6) * PRICES.gbSeconds,
    workerRequests: (usage.workerRequests / 1e6) * PRICES.workerRequests,
    total: 0,
  };
  usd.total = usd.rowsWritten + usd.rowsRead + usd.doRequests + usd.duration + usd.workerRequests;
  const per = (n: number): number => (runs > 0 ? n / runs : 0);
  return {
    runs,
    usage,
    usd,
    perRun: {
      rowsWritten: per(usage.rowsWritten),
      rowsRead: per(usage.rowsRead),
      doRequests: per(usage.doRequests),
      workerRequests: per(usage.workerRequests),
      gbSeconds: per(usage.gbSeconds),
      usdPerMillion: per(usd.total) * 1e6,
    },
  };
}

/** A read this soon after the window ended may still be missing points, whatever it says. */
export const ANALYTICS_SETTLE_MS = 5 * 60_000;
/** Time between reads while waiting for analytics to settle. */
export const ANALYTICS_POLL_MS = 60_000;
/** Read errors in a row after which the wait gives up (a passing error is retried). */
export const ANALYTICS_MAX_FAILURES = 3;
/** Two reads agree when every figure is within this fraction of the other. */
export const ANALYTICS_AGREE_WITHIN = 0.005;

export type SideUsage = Partial<Record<Side, Usage>>;

export interface UsageRead {
  atMs: number;
  usage: SideUsage;
}

const FIELDS = ["rowsWritten", "rowsRead", "doRequests", "workerRequests", "gbSeconds"] as const;

export function usageAgrees(a: Usage, b: Usage): boolean {
  return FIELDS.every((k) => Math.abs(a[k] - b[k]) <= ANALYTICS_AGREE_WITHIN * Math.max(Math.abs(a[k]), Math.abs(b[k])));
}

/**
 * Settled: the last two reads were both taken `ANALYTICS_SETTLE_MS` or more
 * after the window ended, both have every side, and they agree. A side with
 * no Durable Object requests is not in yet: every deployed side serves runs
 * through its objects, and two empty reads would otherwise agree.
 */
export function analyticsSettled(reads: UsageRead[], windowEndMs: number, sides: Side[]): boolean {
  if (reads.length < 2) return false;
  const [a, b] = reads.slice(-2) as [UsageRead, UsageRead];
  if (a.atMs - windowEndMs < ANALYTICS_SETTLE_MS || b.atMs - windowEndMs < ANALYTICS_SETTLE_MS) return false;
  return sides.every((s) => {
    const x = a.usage[s];
    const y = b.usage[s];
    return x !== undefined && y !== undefined && x.doRequests > 0 && y.doRequests > 0 && usageAgrees(x, y);
  });
}

export interface Costs {
  base?: SideCost;
  cand?: SideCost;
  /** Two late reads agreed; see `analyticsSettled`. False means the figures may be missing rows. */
  settled: boolean;
  /** How the figures were read, for the report. */
  note: string;
}

/**
 * Read both sides' usage until it settles or `waitMs` runs out, and price
 * the last read. For the report only: nothing here touches the allowance.
 */
export async function collectCosts(
  deps: {
    read: () => Promise<SideUsage>;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    log: (m: string) => void;
  },
  o: { windowEndMs: number; waitMs: number; accepted: Record<Side, number>; sides: Side[] }
): Promise<Costs> {
  const until = deps.now() + o.waitMs;
  const reads: UsageRead[] = [];
  let failure: string | undefined;
  let failuresInARow = 0;
  for (;;) {
    try {
      reads.push({ atMs: deps.now(), usage: await deps.read() });
      failure = undefined;
      failuresInARow = 0;
    } catch (err) {
      // Keep polling through a passing error: one 5xx should not cost the run its figures.
      failure = String(err);
      failuresInARow += 1;
      deps.log(`analytics unavailable: ${failure}`);
      if (failuresInARow >= ANALYTICS_MAX_FAILURES) break;
    }
    if (analyticsSettled(reads, o.windowEndMs, o.sides)) break;
    if (deps.now() + ANALYTICS_POLL_MS > until) break;
    deps.log("meter not settled yet (two agreeing reads, both 5 min or more after the load ended, are needed)");
    await deps.sleep(ANALYTICS_POLL_MS);
  }
  const last = reads.at(-1);
  const settled = analyticsSettled(reads, o.windowEndMs, o.sides);
  const after = (r: UsageRead | undefined): string => `${r === undefined ? "?" : Math.round((r.atMs - o.windowEndMs) / 6_000) / 10} min`;
  const out: Costs = {
    settled,
    note:
      last === undefined
        ? `no analytics read${failure ? `: ${failure}` : ""}`
        : settled
          ? `settled: ${reads.length} reads; the last two, ${after(reads.at(-2))} and ${after(last)} after the window ended, agree`
          : `possibly incomplete: ${reads.length} read(s), the last ${after(last)} after the window ended${failure ? `, then ${failure}` : ""}`,
  };
  for (const side of o.sides) {
    const u = last?.usage[side];
    if (u !== undefined) out[side] = sideCost(u, o.accepted[side]);
  }
  return out;
}

