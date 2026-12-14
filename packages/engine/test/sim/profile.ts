/**
 * The load simulation's scenarios and result shape. Plain data and types, so
 * the CLI (under Bun) and the measure file (in workerd) share them.
 */
import type { ScenarioCost } from "../ledger/report";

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
  queue: "flat" | "shard8";
  shards: number;
  /** Slots per shard. */
  slots: number;
  load: SimLoad;
  /** Every recovery and pacing interval is divided by this (`setTimeCompression`). */
  compression: number;
  latency?: SimLatency;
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
  /** Completions per second over the seconds a backlog was waiting (pending > 0 at the second's start). */
  backlogCompletionRate: number;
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
}

const dist = (d: Dist): Dist => ({ min: d.min, p50: d.p50, p90: d.p90, p99: d.p99, max: d.max });

/** The latency model a calibration file gives, at `scale`. */
export function latencyFrom(c: Calibration, scale: number, source: string, tail?: SimLatency["tail"]): SimLatency {
  return {
    warm: dist(c.measurements.sqlWriteThenRpc),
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
  compression: number;
}

/** Time compression of the default profile; see `defaultProfile`. */
export const DEFAULT_COMPRESSION = 10;

/**
 * The default profile: the deployed A/B's two queue shapes, scaled to a
 * local run of at most 2,400 runs (local SQLite gives out near 2,800 live
 * run objects).
 *
 * - `flat`: one shard with 200 slots, a burst of 600 and then 800 triggers
 *   a second offered (open loop), more than one local shard completes, so a
 *   backlog of up to 2,000 waits through most of the run. Calibrated latency.
 * - `flat-slow`: the same with every latency three times the calibration,
 *   standing in for objects that queue work under load, which the idle-object
 *   calibration does not see.
 * - `shard8`: eight shards of 200, a burst of 800 and 128 triggers in flight
 *   (closed loop), as the deployed eight-shard A/B ran.
 *
 * Time is compressed 10x: the lease is 6 s and the lost-dispatch interval
 * 500 ms. Locally a run's slot is held far more briefly than deployed (no
 * network, no fsync on tmpfs); at 10x the base engine's slot hold p99 sits
 * near a third of the interval, as deployed base's end-to-end p50 of 1.5 s
 * sits near a third of 5 s. At 4x or 6x a candidate that holds slots past
 * the interval under a burst (the incident) never reached it.
 */
export function defaultProfile(o: ProfileOptions): SimScenario[] {
  const lat = (scale: number) => o.latency && { ...o.latency, scale: o.latency.scale * scale };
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
  ];
}
