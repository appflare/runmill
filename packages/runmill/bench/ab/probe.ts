/**
 * Driving the calibration probe and shaping what it measured into the JSON
 * the local simulation layer reads.
 */
import { round, sleep } from "../lib/stats";

export const PROBE_KINDS = ["worker-do", "do-do-warm", "do-do-fresh", "write-rpc"] as const;
export type ProbeKind = (typeof PROBE_KINDS)[number];
export const SAMPLES_PER_KIND = 300;
const BATCH = 100;

export interface Quantiles {
  n: number;
  p50: number;
  p90: number;
  p99: number;
  mean: number;
  min: number;
  max: number;
}

/** Nearest-rank, the same definition as `lib/stats.ts`, with the p90 the simulation wants. */
export function quantiles(samples: number[]): Quantiles {
  const s = [...samples].sort((a, b) => a - b);
  const at = (p: number): number => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] ?? 0;
  return {
    n: s.length,
    p50: at(50),
    p90: at(90),
    p99: at(99),
    mean: s.length === 0 ? 0 : round(s.reduce((a, b) => a + b, 0) / s.length, 3),
    min: s[0] ?? 0,
    max: s.at(-1) ?? 0,
  };
}

export interface Calibration {
  schema: "runmill-cloud-calibration/1";
  measuredAt: string;
  workerColo?: string;
  doColo?: string;
  unit: "ms";
  clock: string;
  measurements: {
    workerToDo: Quantiles;
    doToDoWarm: Quantiles;
    doToDoFresh: Quantiles;
    sqlWriteThenRpc: Quantiles;
  };
  derived: {
    /** Mean extra latency a SQL write adds to the outbound call after it: the output gate. */
    outputGateMeanMs: number;
    outputGateP50Ms: number;
    /** Mean extra latency of reaching an object for the first time. */
    freshObjectMeanMs: number;
  };
}

export function buildCalibration(samples: Record<ProbeKind, number[]>, where: { workerColo?: string; doColo?: string }, measuredAt: Date): Calibration {
  const m = {
    workerToDo: quantiles(samples["worker-do"]),
    doToDoWarm: quantiles(samples["do-do-warm"]),
    doToDoFresh: quantiles(samples["do-do-fresh"]),
    sqlWriteThenRpc: quantiles(samples["write-rpc"]),
  };
  return {
    schema: "runmill-cloud-calibration/1",
    measuredAt: measuredAt.toISOString(),
    ...(where.workerColo ? { workerColo: where.workerColo } : {}),
    ...(where.doColo ? { doColo: where.doColo } : {}),
    unit: "ms",
    clock: "Date.now() inside Workers: advances only across I/O, millisecond resolution; means carry the sub-millisecond part",
    measurements: m,
    derived: {
      outputGateMeanMs: round(m.sqlWriteThenRpc.mean - m.doToDoWarm.mean, 3),
      outputGateP50Ms: m.sqlWriteThenRpc.p50 - m.doToDoWarm.p50,
      freshObjectMeanMs: round(m.doToDoFresh.mean - m.doToDoWarm.mean, 3),
    },
  };
}

async function call<T>(origin: string, key: string, path: string, method = "GET"): Promise<T> {
  const res = await fetch(`${origin}${path}`, { method, headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`probe ${path.split("?")[0]}: ${res.status} ${text.slice(0, 120)}`);
  return JSON.parse(text) as T;
}

export async function probeReady(origin: string, key: string, budgetMs: number, stopped: () => boolean): Promise<boolean> {
  const until = Date.now() + budgetMs;
  let streak = 0;
  while (Date.now() < until && !stopped()) {
    try {
      await call(origin, key, "/probe/health");
      streak += 1;
      if (streak >= 3) return true;
    } catch {
      streak = 0;
    }
    await sleep(2000);
  }
  return false;
}

export async function runProbe(origin: string, key: string, tag: string, log: (m: string) => void, stopped: () => boolean): Promise<Calibration> {
  const samples = Object.fromEntries(PROBE_KINDS.map((k) => [k, [] as number[]])) as Record<ProbeKind, number[]>;
  for (const kind of PROBE_KINDS) {
    for (let done = 0; done < SAMPLES_PER_KIND; done += BATCH) {
      if (stopped()) throw new Error("probe stopped before it finished");
      const r = await call<{ samples: number[] }>(origin, key, `/probe/sample?kind=${kind}&n=${BATCH}&tag=${tag}`, "POST");
      samples[kind].push(...r.samples);
    }
    const q = quantiles(samples[kind]);
    log(`  ${kind}: n ${q.n} p50 ${q.p50}ms p90 ${q.p90}ms p99 ${q.p99}ms mean ${q.mean}ms`);
  }
  const where = await call<{ workerColo?: string; doColo?: string }>(origin, key, `/probe/colo?tag=${tag}`).catch(() => ({}) as { workerColo?: string; doColo?: string });
  return buildCalibration(samples, where, new Date());
}
