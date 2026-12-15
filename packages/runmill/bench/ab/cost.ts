/**
 * What a side actually cost, from Cloudflare's GraphQL analytics.
 *
 * Each side's Durable Object namespace is queried on its own, so the two
 * never mix. Worker requests are not queried: the `scriptName` dimension of
 * `workersInvocationsAdaptive` came back `__unknown__` during the hand-run
 * A/B, so it cannot be trusted to split the sides. They are estimated from
 * the runs triggered instead, which at $0.30 per million is a rounding error
 * either way and is labelled as an estimate.
 *
 * Analytics lag minutes to hours and arrive piecemeal, and nothing in them
 * says when a window is complete. So they never move money (the allowance
 * keeps the pre-flight estimate; see allowance.ts), and the report calls
 * them settled only when two consecutive reads, both at least
 * `ANALYTICS_SETTLE_MS` after the window ended, agree. Anything less is
 * labelled "possibly incomplete", and a cost verdict of "better" is never
 * drawn from it: missing rows look exactly like a cheaper candidate.
 */
import type { CloudflareApi } from "./cloudflare";
import { PRICES, type Side } from "./plan";

export const USAGE_QUERY = `query RunmillAbUsage($accountTag: string!, $ns: [string!], $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      periodic: durableObjectsPeriodicGroups(
        limit: 10000
        filter: { namespaceId_in: $ns, datetimeMinute_geq: $start, datetimeMinute_leq: $end }
      ) {
        sum { duration rowsRead rowsWritten cpuTime activeTime }
      }
      invocations: durableObjectsInvocationsAdaptiveGroups(
        limit: 10000
        filter: { namespaceId_in: $ns, datetimeMinute_geq: $start, datetimeMinute_leq: $end }
      ) {
        sum { requests }
      }
    }
  }
}`;

interface UsageResponse {
  viewer?: {
    accounts?: Array<{
      periodic?: Array<{ sum?: { duration?: number; rowsRead?: number; rowsWritten?: number; cpuTime?: number; activeTime?: number } }>;
      invocations?: Array<{ sum?: { requests?: number } }>;
    }>;
  };
}

export interface Usage {
  rowsWritten: number;
  rowsRead: number;
  doRequests: number;
  /** Billed Durable Object duration, GB-s. */
  gbSeconds: number;
  /** Microseconds. */
  cpuTimeUs: number;
  /** Microseconds. */
  activeTimeUs: number;
}

export function parseUsage(data: UsageResponse): Usage {
  const usage: Usage = { rowsWritten: 0, rowsRead: 0, doRequests: 0, gbSeconds: 0, cpuTimeUs: 0, activeTimeUs: 0 };
  for (const acct of data.viewer?.accounts ?? []) {
    for (const g of acct.periodic ?? []) {
      usage.gbSeconds += g.sum?.duration ?? 0;
      usage.rowsRead += g.sum?.rowsRead ?? 0;
      usage.rowsWritten += g.sum?.rowsWritten ?? 0;
      usage.cpuTimeUs += g.sum?.cpuTime ?? 0;
      usage.activeTimeUs += g.sum?.activeTime ?? 0;
    }
    for (const g of acct.invocations ?? []) usage.doRequests += g.sum?.requests ?? 0;
  }
  return usage;
}

/** GraphQL wants whole minutes; the window is widened outward so no edge minute is lost. */
export function minuteWindow(startMs: number, endMs: number): { start: string; end: string } {
  const floor = Math.floor(startMs / 60_000) * 60_000;
  const ceil = Math.ceil(endMs / 60_000) * 60_000 + 60_000;
  const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  return { start: iso(floor), end: iso(ceil) };
}

export async function fetchUsage(api: CloudflareApi, namespaceIds: string[], startMs: number, endMs: number): Promise<Usage> {
  const { start, end } = minuteWindow(startMs, endMs);
  const data = await api.graphql<UsageResponse>(USAGE_QUERY, { accountTag: api.creds.accountId, ns: namespaceIds, start, end });
  return parseUsage(data);
}

/** Driver requests per run, besides the trigger: depth polls, harvest pages, health controls. */
export const WORKER_REQUESTS_PER_RUN = 1.2;

export interface SideCost {
  runs: number;
  usage: Usage;
  workerRequestsEstimated: number;
  usd: { rowsWritten: number; rowsRead: number; doRequests: number; duration: number; workerRequests: number; total: number };
  perRun: { rowsWritten: number; rowsRead: number; doRequests: number; cpuMs: number; gbSeconds: number; usdPerMillion: number };
}

export function sideCost(usage: Usage, runs: number): SideCost {
  const workerRequestsEstimated = Math.ceil(runs * WORKER_REQUESTS_PER_RUN);
  const usd = {
    rowsWritten: (usage.rowsWritten / 1e6) * PRICES.rowsWritten,
    rowsRead: (usage.rowsRead / 1e6) * PRICES.rowsRead,
    doRequests: (usage.doRequests / 1e6) * PRICES.doRequests,
    duration: (usage.gbSeconds / 1e6) * PRICES.gbSeconds,
    workerRequests: (workerRequestsEstimated / 1e6) * PRICES.workerRequests,
    total: 0,
  };
  usd.total = usd.rowsWritten + usd.rowsRead + usd.doRequests + usd.duration + usd.workerRequests;
  const per = (n: number): number => (runs > 0 ? n / runs : 0);
  return {
    runs,
    usage,
    workerRequestsEstimated,
    usd,
    perRun: {
      rowsWritten: per(usage.rowsWritten),
      rowsRead: per(usage.rowsRead),
      doRequests: per(usage.doRequests),
      cpuMs: per(usage.cpuTimeUs / 1000),
      gbSeconds: per(usage.gbSeconds),
      usdPerMillion: per(usd.total) * 1e6,
    },
  };
}

/** A read this soon after the window ended may still be missing rows, whatever it says. */
export const ANALYTICS_SETTLE_MS = 5 * 60_000;
/** Time between reads while waiting for analytics to settle. */
export const ANALYTICS_POLL_MS = 2 * 60_000;
/**
 * Analytics are read while the Workers still exist (a deleted namespace's
 * rows are dropped), so the wait stops this long before the wall-time
 * ceiling to leave teardown its time.
 */
export const ANALYTICS_TEARDOWN_MARGIN_MS = 5 * 60_000;
/** Read errors in a row after which the wait gives up (a passing error is retried). */
export const ANALYTICS_MAX_FAILURES = 3;
/** Two reads agree when every figure is within this fraction of the other. */
export const ANALYTICS_AGREE_WITHIN = 0.005;

export type SideUsage = Partial<Record<Side, Usage>>;

export interface UsageRead {
  atMs: number;
  usage: SideUsage;
}

const FIELDS = ["rowsWritten", "rowsRead", "doRequests", "gbSeconds", "cpuTimeUs"] as const;

export function usageAgrees(a: Usage, b: Usage): boolean {
  return FIELDS.every((k) => Math.abs(a[k] - b[k]) <= ANALYTICS_AGREE_WITHIN * Math.max(Math.abs(a[k]), Math.abs(b[k])));
}

/**
 * Settled: the last two reads were both taken `ANALYTICS_SETTLE_MS` or more
 * after the window ended, both have every side, and they agree. A side with
 * no Durable Object requests is not in yet: every deployed side serves runs
 * through its objects, and two empty reads would otherwise agree. Analytics
 * can lag well past the settle time.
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
    /** True once the run is stopping (signal, wall time): stop waiting and price what was read. */
    stopped?: () => boolean;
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
      // Keep polling through a passing error: the Workers are deleted right
      // after this, and with them any later chance to read their costs.
      failure = String(err);
      failuresInARow += 1;
      deps.log(`analytics unavailable: ${failure}`);
      if (failuresInARow >= ANALYTICS_MAX_FAILURES) break;
    }
    if (analyticsSettled(reads, o.windowEndMs, o.sides)) break;
    if (deps.now() + ANALYTICS_POLL_MS > until) break;
    if (deps.stopped?.() === true) break;
    deps.log("analytics not settled yet (two agreeing reads, both 5 min or more after the window, are needed)");
    await deps.sleep(ANALYTICS_POLL_MS);
    if (deps.stopped?.() === true) break;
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

/** Sleep `ms`, waking within a second once `stopped()` turns true. */
export async function sleepUnlessStopped(ms: number, stopped: () => boolean): Promise<void> {
  const until = Date.now() + ms;
  while (!stopped() && Date.now() < until) await new Promise((r) => setTimeout(r, Math.min(1000, until - Date.now())));
}
