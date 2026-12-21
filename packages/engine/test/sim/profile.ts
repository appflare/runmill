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

/**
 * How the harness offers load: it holds a backlog. For `seconds` it keeps
 * `pending` runs waiting for their first start (triggers not yet answered
 * included), offering another run whenever fewer wait, then stops and lets
 * the backlog drain. A closed loop on the backlog rather than on triggers in
 * flight or a fixed offered rate: however fast the engine completes runs, a
 * backlog of that size is there for the whole window, and a candidate that
 * slows down is offered fewer runs rather than buried (#40).
 */
export interface SimLoad {
  /** Runs kept waiting for their first start. */
  pending: number;
  /** Of the first `pending`, how many are enqueued in bulk (`enqueueMany`) at the start, the rest trigger by trigger. */
  preload: number;
  /** How long the backlog is held, s, from the first trigger. */
  seconds: number;
  /**
   * Top the backlog up in bulk, 100 runs a shard at a time (`enqueueMany`),
   * rather than trigger by trigger. On eight shards single triggers are
   * answered slower than the shards dispatch them (accept p50 2.5 s with
   * 2,000 in flight on the 21 December 2026 engine): no run ever waited for
   * a slot, and the harness's own timers stalled for seconds at a time.
   */
  bulk?: boolean;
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
  /** Most run objects live in the second (see `SimResult.liveRunsPeak`). */
  liveRuns: number;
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
  /** Seconds from the first trigger to the last one offered: the window the backlog was held. */
  loadSeconds: number;
  /** Triggers offered per second over that window, the preload included. */
  offeredRate: number;
  /** Most run objects live at once: started, and not yet evicted (see `SETTLED_IDLE_MS`). */
  liveRunsPeak: number;
  /** Settled run objects the harness evicted during the scenario. */
  evicted: number;
  /** Requests into a run object after the harness evicted it: each woke it again from storage. */
  reawakened: number;
  /** `reawakened`, by the method that woke the object. */
  reawakenedBy: Record<string, number>;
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
 * How long each scenario holds its backlog, s (`SimLoad.seconds`). At the
 * default 10x compression, 15 s stands for 150 s deployed: thirty
 * lost-dispatch intervals and two and a half leases, where the fixed 2,400
 * runs of the first scenarios drained in 3 to 4 s on the 21 December 2026
 * engine (#40). Each scenario takes about 25 s of wall time with workerd's
 * start and the drain, so `bun run sim` about two minutes.
 */
export const SUSTAIN_SECONDS = 15;

/**
 * A run object that has completed (its queue item is deleted) and seen no
 * request, call or write for this long, ms, is evicted by the harness: reset
 * with `ctx.abort()`, so workerd closes its SQLite database. Its storage
 * stays; a later request wakes it from storage like any evicted object and
 * is counted as `reawakened`.
 *
 * Without it every run object stays live until workerd's own idle eviction,
 * about 10 s after its last request, and local SQLite gives out near 3,000
 * open databases in one process (`SQLITE_NOMEM`): at 600 completions a
 * second a backlog could be held for about 4 s. With it, live objects are
 * the runs holding a slot plus about a second's completions. Deployed,
 * Cloudflare evicts an idle object after 70 to 140 s, 7 to 14 s at 10x.
 *
 * It is not free. A completed run of the simulation's task is sent nothing
 * more but the shard's 10x re-dispatches (`reawakened` counts those that
 * reach an evicted run), yet resetting about 550 objects a second costs the
 * one workerd thread: in `flat` over a 3 s window, four interleaved pairs
 * on 21 December 2026, completions a second under backlog read 543 to 552
 * with eviction and 605 to 629 without, extra starts per run 0.27 to 0.29
 * against 0.19 to 0.23, DO requests per run 3.89 to 3.91 against 3.71 to
 * 3.79. Base and candidate both carry it. An object serving a request is
 * never evicted (`meter.inFlight`).
 */
export const SETTLED_IDLE_MS = 1_000;

/** Live run objects past which a scenario is close to local SQLite's limit (near 3,000) and warns. */
export const LIVE_RUNS_WARN = 2_400;

/**
 * The default profile: the deployed A/B's two queue shapes, each holding a
 * backlog for `SUSTAIN_SECONDS` (see `SimLoad`).
 *
 * - `flat`: one shard with 200 slots, 1,000 runs kept waiting, the first
 *   1,000 in one bulk enqueue. Calibrated latency, time compressed.
 * - `flat-slow`: the same with every latency three times the calibration,
 *   standing in for objects that queue work under load, which the idle-object
 *   calibration does not see.
 * - `shard8`: eight shards of 200, 2,000 kept waiting (250 a shard), the
 *   first 2,000 in bulk.
 * - `flat-cloud` / `shard8-cloud`: the same two queue shapes (`flat-cloud`
 *   on 100 slots) without compression, with per-object Cloudflare
 *   output-gate serialization (`outputGateMeanMs`) and DO alarm scheduling
 *   floor (`CLOUD_ALARM_FLOOR_MS`), avoiding local 10x single-thread
 *   `checkDispatch` distortion while exposing queue-DO contention and alarm
 *   handoff stalls. Filled trigger by trigger, no bulk enqueue.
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
    load: { pending: 1_000, preload: 1_000, seconds: SUSTAIN_SECONDS },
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
      load: { pending: 2_000, preload: 2_000, seconds: SUSTAIN_SECONDS, bulk: true },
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
      load: { pending: 500, preload: 0, seconds: SUSTAIN_SECONDS },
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
      load: { pending: 2_000, preload: 0, seconds: SUSTAIN_SECONDS },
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
