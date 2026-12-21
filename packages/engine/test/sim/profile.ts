/**
 * The load simulation's scenarios and result shape. Plain data and types, so
 * the CLI (under Bun) and the measure file (in workerd) share them.
 */
import type { ScenarioCost } from "../ledger/report";
import type { SimPhysics } from "../meter";

/** One round-trip distribution, in ms (see `LatencyDistribution` in `src/test-hooks.ts`). */
export interface Dist {
  min: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
}

export interface SimLatency {
  /**
   * Engine object to engine object, an object called before. The calibrated
   * "SQL write, then an outbound call" round trip, since nearly every call an
   * engine object makes follows a write and so waits for it to be durable
   * first (the output gate): p50 4 ms against 2 ms for a bare call.
   */
  warm: Dist;
  /** Engine object to engine object, the first call to an object: it starts. */
  fresh: Dist;
  /** The harness (standing in for the Worker) to an engine object. */
  workerToDo: Dist;
  /** Multiplies every draw. */
  scale: number;
  /** With probability `p`, an engine call waits `ms` more on its way out. */
  tail?: { p: number; ms: number };
  /** Where the distributions came from. */
  source: string;
}

export interface SimLoad {
  /** `open`: a fixed offered rate, whatever the engine answers. `closed`: a fixed number of triggers in flight. */
  mode: "open" | "closed";
  /** Open loop: triggers offered per second. */
  rate?: number;
  /** Closed loop: triggers in flight at once. */
  concurrency?: number;
  /** Runs enqueued in bulk (`enqueueMany`) at the start, a burst that opens the backlog. */
  preload: number;
  /** Total runs, the preload included. Kept under the local cap (about 2,800 run objects). */
  runs: number;
  /** Stop offering after this long, whether or not every run was offered. */
  seconds: number;
}

export interface SimScenario {
  name: string;
  /** Queue in `worker.ts`. */
  queue: "flat" | "flat100" | "shard8";
  shards: number;
  /** Slots per shard. */
  slots: number;
  load: SimLoad;
  /** Every recovery and pacing interval is divided by this (`setTimeCompression`). */
  compression: number;
  latency?: SimLatency;
  /** Per-object Cloudflare physics (output gate serialization and DO alarm scheduling floor). */
  physics?: SimPhysics;
  /** Longest wait for the backlog to drain once the load stops. */
  drainSeconds: number;
  seed: number;
}

export interface Summary {
  n: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
  mean: number;
}

/** One second of a scenario, counted from the first trigger. */
export interface SimSecond {
  t: number;
  accepts: number;
  completions: number;
  /** First `start` calls to run objects in this second: runs dispatched. */
  dispatches: number;
  /** Accepted and not completed, at the end of the second. */
  inSystem: number;
  /** Dispatched and not completed: slots held. */
  holding: number;
  /** In the system and not dispatched: the backlog. */
  pending: number;
  /** Largest event-loop lag seen in the second, ms. */
  lagMs: number;
}

export interface SimResult {
  scenario: SimScenario;
  /** `git describe` of the engine measured, filled in by the CLI. */
  engine?: string;
  env: string;
  wallSeconds: number;
  offered: number;
  accepted: number;
  failed: number;
  failures: string[];
  completed: number;
  drained: boolean;
  /** Seconds from the first trigger to the last completion. */
  drainSeconds: number;
  /** Seconds the triggers took to offer. */
  loadSeconds: number;
  /** Offered triggers per second achieved (open loop: against the target rate). */
  offeredRate: number;
  peakPending: number;
  peakInSystem: number;
  /** The queue's lost-dispatch interval under this compression, ms. */
  lostDispatchMs: number;
  timeline: SimSecond[];
  /** Completions per second while a backlog was waiting (see `backlogOf`). */
  backlogCompletionRate: number;
  /** Seconds, to the tenth, during which more accepted runs waited for their first start than `backlogFloor`. */
  backlogSeconds: number;
  /** ms, a run's first `start` call to its queue item's delete: how long it held its slot. */
  slotHold: Summary;
  /** ms, trigger sent to queue item deleted. */
  endToEnd: Summary;
  /** ms, trigger sent to the trigger's answer, Worker latency included. */
  accept: Summary;
  /** Per completed run, by callee `role.method`: every Durable Object request. */
  requestsPerRun: Record<string, number>;
  /** Per completed run, by `callerRole>calleeRole.method`: every call between objects. */
  callsPerRun: Record<string, number>;
  /** Per completed run: `DELETE FROM queue_item` statements the queue ran for it, empty ones included. */
  finishAttemptsPerRun: number;
  /** Per completed run: `start` calls beyond the first. */
  extraStartsPerRun: number;
  /** Per completed run: the queue's own events (`setQueueWatch`), stale leases and lost dispatches. */
  queueEventsPerRun: Record<string, number>;
  /** Layer 1 units, per completed run, over the whole sustained phase. */
  cost: ScenarioCost;
  /** Peak size of each in-memory collection, by object (`role:key`), then collection. */
  gaugePeaks: Record<string, Record<string, number>>;
  /** Largest size per collection per second, across objects. */
  gaugeSeconds: Record<string, number[]>;
  latency?: {
    /** Calls the model delayed against calls the meter saw objects make: 1 means every call was reached. */
    coverage: number;
    calls: number;
    fresh: number;
    /** Mean round trip asked for and actually slept, ms. */
    wantedMeanMs: number;
    realizedMeanMs: number;
    /** How late each sleep fired, ms. */
    late: Summary;
    /** By callee role: a caller whose own timers fire late (a busy object) shows in its callees' rows. */
    byRole: Record<string, { calls: number; wantedMeanMs: number; realizedMeanMs: number }>;
  };
  /** Event-loop lag, sampled every 50 ms, ms. */
  loopLag: Summary;
  /** True when the one workerd thread was saturated: timers ran late enough to distort the result. */
  cpuSaturated: boolean;
}

export const SIM_MARKER = "RUNMILL_SIM_JSON ";

export interface Calibration {
  measuredAt: string;
  measurements: Record<"workerToDo" | "doToDoWarm" | "doToDoFresh" | "sqlWriteThenRpc", Dist & { n: number; mean: number }>;
  derived?: { outputGateMeanMs?: number; outputGateP50Ms?: number; freshObjectMeanMs?: number };
}

const dist = (d: Dist): Dist => ({ min: d.min, p50: d.p50, p90: d.p90, p99: d.p99, max: d.max });

/** The latency model a calibration file gives, at `scale`. */
export function latencyFrom(
  c: Calibration,
  scale: number,
  source: string,
  tail?: SimLatency["tail"],
  warmKey: "sqlWriteThenRpc" | "doToDoWarm" = "sqlWriteThenRpc"
): SimLatency {
  return {
    warm: dist(c.measurements[warmKey]),
    fresh: dist(c.measurements.doToDoFresh),
    workerToDo: dist(c.measurements.workerToDo),
    scale,
    tail,
    source: `${source}, measured ${c.measurements.doToDoWarm.n} samples each on ${c.measuredAt.slice(0, 10)}`,
  };
}

export interface ProfileOptions {
  /** The calibrated latency model, or undefined for none. Each scenario multiplies its scale by this one's. */
  latency: SimLatency | undefined;
  /** Bare-RPC latency model (without output gate baked in) for scenarios with per-object `physics.outputGateMs`. */
  bareLatency?: SimLatency | undefined;
  /** Per-object Cloudflare output gate latency (ms) from calibration. */
  outputGateMs?: number;
  compression: number;
}

/** Time compression of the default profile; see `defaultProfile`. */
export const DEFAULT_COMPRESSION = 10;
/** Minimum Cloudflare DO alarm scheduling latency (ms) used in deployed-shape scenarios. */
export const CLOUD_ALARM_FLOOR_MS = 250;
/**
 * Fresh-object latency multiplier under 200 concurrent DO creations on
 * Cloudflare: idle `doToDoFresh` mean is 63 ms (`cloudflare.json`), while
 * deployed `shard8-6k` base drained 200 slots at 538/s (~372 ms/slot).
 */
export const CLOUD_FRESH_SCALE = 5;

const scaleDist = (d: Dist, k: number): Dist => ({
  min: d.min * k,
  p50: d.p50 * k,
  p90: d.p90 * k,
  p99: d.p99 * k,
  max: d.max * k,
});

/**
 * The default profile: the deployed A/B's two queue shapes, scaled to a
 * local run of at most 2,400 runs (local SQLite gives out near 2,800 live
 * run objects).
 *
 * - `flat`: one shard with 200 slots, a burst of 600 and then 800 triggers
 *   a second offered (open loop), more than one local shard completes, so a
 *   backlog forms. Calibrated latency. On the 21 December 2026 engine it
 *   peaks near 800 and drains in about 4 s, which is short (#40).
 * - `flat-slow`: the same with every latency three times the calibration,
 *   standing in for objects that queue work under load, which the idle-object
 *   calibration does not see.
 * - `shard8`: eight shards of 200, a burst of 800 and 128 triggers in flight
 *   (closed loop), as the deployed eight-shard A/B ran.
 * - `flat-cloud` / `shard8-cloud`: deployed-shape closed-loop scenarios
 *   (`c=64` on 1 shard, `c=128` on 8 shards, `compression: 1`) with per-object
 *   Cloudflare output-gate serialization (`outputGateMeanMs`) and DO alarm
 *   scheduling floor (`CLOUD_ALARM_FLOOR_MS`), avoiding local 10x single-thread
 *   `checkDispatch` distortion while exposing queue-DO contention and alarm
 *   handoff stalls.
 */
export function defaultProfile(o: ProfileOptions): SimScenario[] {
  const lat = (scale: number) => o.latency && { ...o.latency, scale: o.latency.scale * scale };
  const bare = o.bareLatency ?? o.latency;
  const cloudLat = bare;
  const cloudPhysics: SimPhysics | undefined =
    cloudLat === undefined
      ? undefined
      : {
          outputGateMs: o.outputGateMs ?? 1.343,
          alarmFloorMs: CLOUD_ALARM_FLOOR_MS,
          maxConcurrentPerIoContext: 6,
          freshBootMs: 280,
        };
  const flat = (name: string, scale: number, seed: number): SimScenario => ({
    name,
    queue: "flat",
    shards: 1,
    slots: 200,
    load: { mode: "open", rate: 800, preload: 600, runs: 2_400, seconds: 30 },
    compression: o.compression,
    latency: lat(scale),
    drainSeconds: 90,
    seed,
  });
  return [
    flat("flat", 1, 1),
    flat("flat-slow", 3, 2),
    {
      name: "shard8",
      queue: "shard8",
      shards: 8,
      slots: 200,
      load: { mode: "closed", concurrency: 128, preload: 800, runs: 2_400, seconds: 30 },
      compression: o.compression,
      latency: lat(1),
      drainSeconds: 90,
      seed: 3,
    },
    {
      name: "flat-cloud",
      queue: "flat100",
      shards: 1,
      slots: 100,
      load: { mode: "closed", concurrency: 32, preload: 0, runs: 2_400, seconds: 60 },
      compression: 1,
      latency: cloudLat,
      physics: cloudPhysics,
      drainSeconds: 90,
      seed: 4,
    },
    {
      name: "shard8-cloud",
      queue: "shard8",
      shards: 8,
      slots: 200,
      load: { mode: "open", rate: 1_000, preload: 0, runs: 2_400, seconds: 60 },
      compression: 1,
      latency: cloudLat,
      physics: cloudPhysics,
      drainSeconds: 90,
      seed: 5,
    },
  ];
}

/**
 * Runs waiting for their first start, per slot of the scenario, at or below
 * which the queue does not count as backlogged (see `backlogFloor`).
 */
export const BACKLOG_FLOOR_PER_SLOT = 0.1;

/**
 * How many runs may wait before a scenario counts as backlogged: a tenth of
 * its slots (20 on one shard of 200, 160 on eight). A run waits from its
 * accept to its first start, so a queue that keeps up still has runs waiting
 * for the length of a dispatch: on `shard8`, which drains a burst of 800 in
 * under a second on 1,600 slots, one run or another was waiting for nearly
 * all of its 3 s, and "completions a second under backlog" read the same as
 * completions a second overall. A backlog is runs waiting for a slot, more
 * than a dispatch's worth; the floor keeps the check to that.
 */
export const backlogFloor = (sc: Pick<SimScenario, "shards" | "slots">): number => Math.ceil(BACKLOG_FLOOR_PER_SLOT * sc.shards * sc.slots);

/**
 * How long a backlog waited, and the runs completed meanwhile, from event
 * times in ms. `waits` holds each run's accept and first start; a run waits
 * between the two (one the harness saw accepted only after it started never
 * waited; one that never started waits until the measurement ends, which the
 * caller passes as its start). The queue is backlogged while more than
 * `floor` runs wait (see `backlogFloor`). Taken from the times themselves,
 * not from whole seconds: a backlog of three or four seconds counted by the
 * seconds that began with one read 605 and 470 completions a second on the
 * same tree, as one stray item at a second's turn added a second.
 */
export function backlogOf(
  waits: Array<[accepted: number, started: number]>,
  completed: number[],
  floor = 0
): { ms: number; completions: number } {
  const events: Array<[number, 1 | -1]> = [];
  for (const [a, s] of waits) if (s > a) events.push([a, 1], [s, -1]);
  events.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const intervals: Array<[number, number]> = [];
  let waiting = 0;
  let from = 0;
  for (const [t, d] of events) {
    const was = waiting;
    waiting += d;
    if (was <= floor && waiting > floor) from = t;
    if (was > floor && waiting <= floor && t > from) intervals.push([from, t]);
  }
  const done = [...completed].sort((a, b) => a - b);
  let completions = 0;
  let i = 0;
  for (const [a, b] of intervals) {
    while (i < done.length && done[i]! < a) i++;
    while (i < done.length && done[i]! < b) i++, completions++;
  }
  return { ms: intervals.reduce((n, [a, b]) => n + (b - a), 0), completions };
}
