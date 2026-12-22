import type { RunId } from "./id";
import type { Migration } from "./storage/format";
/**
 * Module-global hooks used by the test harness. The Durable Object reads them
 * on every replay pass. Production leaves them undefined. Environment keys
 * keep concurrent test engines separate inside Vitest's shared isolate.
 */

export interface StepFailureArgs {
  env: string;
  taskId: string;
  runId: RunId;
  stepId: string;
  /** 1-based attempt number for this step. */
  attempt: number;
}

export type StepFailureInjector = (args: StepFailureArgs) => Error | undefined;

let injector: StepFailureInjector | undefined;

/** Install the failure injector used by `engine.failStep(...)`. */
export function setStepFailureInjector(fn: StepFailureInjector | undefined): void {
  injector = fn;
}

export function stepFailureInjector(): StepFailureInjector | undefined {
  return injector;
}

/**
 * Sites where two writes are coupled: a state-guarded member write and the
 * counter bump or status flip that depends on it. Each one runs inside a
 * `transactionSync`, so a throw between the two statements rolls both back.
 *
 * `run-status` is a run's status write: its record, in key-value storage,
 * and the SQL rows the same change removes (see `#update`).
 *
 * `bulk-outcome` sits in front of a bulk member's outcome write. What
 * depends on it is the count the member adds to its tick's one counter write,
 * which the tick makes when it ends (see `#recordBulkOutcome`): a throw writes
 * nothing and leaves the member pending, and a skip writes the member and
 * leaves it uncounted.
 *
 * `app-register` sits after the apps hub has written an app's registry row,
 * claimed and released its queues, and before it records the debt. A throw
 * there must leave the hub as it was; `"skip"` changes nothing.
 */
export type CoupledWriteSite =
  | "app-register"
  | "bulk-outcome"
  | "bulk-abort"
  | "batch-outcome"
  | "batch-create"
  | "queue-admit"
  | "run-status";

export interface CoupledWriteArgs {
  env: string;
  site: CoupledWriteSite;
  /** Member ordinal at the member sites, the group size at `batch-create`. */
  ordinal?: number;
}

/**
 * What the engine should do at this site. An `Error` is thrown, which is the
 * transient storage fault the transaction exists to absorb. `"skip"` drops the
 * dependent write and lets the tick carry on. The settle-time recounts repair
 * a skipped counter bump at `batch-outcome` and `bulk-outcome`; a skip at
 * `bulk-abort` lands after the last recount and is not repaired. Anything else
 * proceeds normally.
 */
export type CoupledWriteVerdict = Error | "skip" | undefined;

export type CoupledWriteInjector = (args: CoupledWriteArgs) => CoupledWriteVerdict;

let coupledWrite: CoupledWriteInjector | undefined;

/**
 * Install the fault injector that fires between the two halves of a coupled
 * write. Production leaves it undefined, so the check costs one comparison.
 */
export function setCoupledWriteInjector(fn: CoupledWriteInjector | undefined): void {
  coupledWrite = fn;
}

export function coupledWriteInjector(): CoupledWriteInjector | undefined {
  return coupledWrite;
}

let refusalEnv: string | undefined;

/**
 * Make every object of one environment refuse its own storage, as though a
 * newer engine had written it.
 *
 * A version refusal happens when two deployments disagree: an older engine
 * opens storage a newer one migrated and stops rather than guess at it. A test
 * process runs one version of the engine, so it cannot produce that on its own
 * (every object here is migrated by the same code that reads it), and the
 * alternative to a seam is leaving the one engine error with its own HTTP
 * status untested. Production never sets this, so the check is one undefined
 * comparison per object wake.
 */
export function setFormatRefusal(env: string | undefined): void {
  refusalEnv = env;
}

export function formatRefusalEnv(): string | undefined {
  return refusalEnv;
}

let runRowCheck = false;

/**
 * Make every run object compare the run record it holds in memory with a
 * fresh read each time it uses it, and throw when they differ. The object
 * reads the record once and keeps its copy in step with every write it makes
 * through `#putRun`; a write that goes around it (a raw `kv.put`, a new code
 * path) would leave the copy stale without a sign. The engine's test suite runs with this
 * on. Production never sets it, so the cost there is one boolean read.
 */
export function setRunRowCheck(on: boolean): void {
  runRowCheck = on;
}

export function runRowCheckOn(): boolean {
  return runRowCheck;
}

let laneCheckFaultEnv: string | undefined;

/**
 * Make the lane record check of one environment's queue shards throw, as a
 * storage fault inside the check would. The check reads only indexes that
 * admission and the lane triggers read as well, so no damage done to storage
 * breaks the check alone. Production never sets this.
 */
export function setLaneCheckFault(env: string | undefined): void {
  laneCheckFaultEnv = env;
}

export function laneCheckFaultEnvName(): string | undefined {
  return laneCheckFaultEnv;
}

const defaultLaneRecount = new Set<string>();

/**
 * Make one environment's queue shards recount the default lane's executing
 * items each time they ask for it, rather than on their own pace, so a test
 * sees at once a count the shard let drift. Production never sets this.
 */
export function setDefaultLaneRecount(env: string, on: boolean): void {
  if (on) defaultLaneRecount.add(env);
  else defaultLaneRecount.delete(env);
}

export function defaultLaneRecountOn(env: string): boolean {
  return defaultLaneRecount.size > 0 && defaultLaneRecount.has(env);
}

/** What `setQueueWatch` keeps for one environment. */
export interface QueueWatch {
  /** Every default-lane count a recount found wrong, as the shard reported it. */
  drifts: string[];
  /**
   * Counts of queue events: `default-full-due`, a pass whose admission read
   * the default lane full with an item due on it; `lost-dispatch:<lane>`, a
   * lost dispatch rescued; `stale-lease:<lane>`, a stale lease re-kicked;
   * `<lane>` being `keyed` or `default`.
   */
  events: Record<string, number>;
}

const queueWatches = new Map<string, QueueWatch>();

/**
 * Keep an account of one environment's queue shards for a test: the
 * default-lane counts they corrected and how often they hit the paths above.
 * Turning it off discards the account. Production never sets this, so the
 * engine's notes cost one map lookup.
 */
export function setQueueWatch(env: string, on: boolean): void {
  if (on) queueWatches.set(env, { drifts: [], events: {} });
  else queueWatches.delete(env);
}

/** The account `setQueueWatch` keeps for `env`, or undefined when it is off. */
export function queueWatch(env: string): QueueWatch | undefined {
  return queueWatches.get(env);
}

export function noteQueueEvent(env: string, event: string): void {
  const watch = queueWatches.size > 0 ? queueWatches.get(env) : undefined;
  if (watch) watch.events[event] = (watch.events[event] ?? 0) + 1;
}

export function noteDefaultLaneDrift(env: string, detail: string): void {
  const watch = queueWatches.size > 0 ? queueWatches.get(env) : undefined;
  if (watch) watch.drifts.push(detail);
}

const directStartOff = new Set<string>();

/**
 * Make one environment's queue shards store every enqueued item waiting and
 * leave it to the dispatch that follows, as they did before a run could be
 * started as it is stored. A test compares the two. Production never sets
 * this.
 */
export function setDirectStartOff(env: string, off: boolean): void {
  if (off) directStartOff.add(env);
  else directStartOff.delete(env);
}

export function directStartIsOff(env: string): boolean {
  return directStartOff.size > 0 && directStartOff.has(env);
}

const indexDirOff = new Set<string>();

/**
 * Make one environment's index objects skip joining the index directory, as
 * an engine from before the directory did, so a test can write the index an
 * older engine left behind. Production never sets this.
 */
export function setIndexDirOff(env: string, off: boolean): void {
  if (off) indexDirOff.add(env);
  else indexDirOff.delete(env);
}

export function indexDirIsOff(env: string): boolean {
  return indexDirOff.size > 0 && indexDirOff.has(env);
}

const deadAlarms = new Map<string, number>();
const deadAlarmReplaced = new Set<string>();

/**
 * Make one environment's objects read `at` as their stored alarm whenever no
 * alarm is live, as an alarm whose handler threw through every retry can go
 * on reporting its old time while it will never fire again (and as local
 * workerd reports an alarm it will not fire after a restart). An object stops
 * reading it once it sets an alarm itself or finds one live, as the dead one
 * is gone then (`noteAlarmLive`). `undefined` clears it. Production never
 * sets this.
 */
export function setDeadAlarm(env: string, at: number | undefined): void {
  if (at === undefined) deadAlarms.delete(env);
  else deadAlarms.set(env, at);
  deadAlarmReplaced.clear();
}

export function deadAlarmAt(env: string, objectId: string): number | undefined {
  if (deadAlarms.size === 0 || deadAlarmReplaced.has(objectId)) return undefined;
  return deadAlarms.get(env);
}

/** An object set an alarm, or found one live: a dead one it had is gone. */
export function noteAlarmLive(objectId: string): void {
  if (deadAlarms.size > 0) deadAlarmReplaced.add(objectId);
}

let alarmFaultEnv: string | undefined;

/**
 * Make the alarm work of one environment's objects throw, after storage is
 * open, as a handler that fails would. Production never sets this.
 */
export function setAlarmFault(env: string | undefined): void {
  alarmFaultEnv = env;
}

export function alarmFaultEnvName(): string | undefined {
  return alarmFaultEnv;
}

// Chaos injection at the cross-Durable-Object call boundary.
//
// Every call one engine object makes to another goes through a single seam
// (`#stubFor`), which hands back the stub the caller then invokes a method on.
// When a chaos config is armed for an environment, that stub is wrapped, so a
// fault can land on any cross-DO RPC whether or not the call site wrapped
// itself in `retryDOCall`. Production never arms one: `chaosArmed()` is a
// module boolean, so the whole feature costs one comparison per stub.

/**
 * What a fault does to one call.
 *
 * `before` throws without reaching the target, with a message the retry
 * classifier treats as transient, so a call inside `retryDOCall` retries it and
 * a call outside sees a failed hop.
 *
 * `after` lets the call execute on the target and then replaces the response
 * with a throw the classifier treats as permanent. The effect landed and the
 * caller believes it did not, which is the mode that finds coupled writes
 * sitting behind an await.
 *
 * `after-retry` is the same execution followed by a transient-shaped throw, so
 * a call inside `retryDOCall` runs the target a second time. That is how a
 * duplicated effect reaches a site that is supposed to be idempotent.
 *
 * `delay` resolves late, which reorders concurrent work without losing it.
 *
 * `delay-after` runs the call on the target at once and holds its response
 * back. The effect lands on time and the caller learns of it late, which is
 * the window in which work the call started can finish before the caller
 * has acted on the reply.
 *
 * `unreached` resolves to `undefined` without reaching the target, the answer
 * of a target with nothing to say, after `delayMs` when that is set. No
 * campaign picks it: it is there for a
 * test that counts the calls an object makes to thousands of targets without
 * creating thousands of objects to receive them.
 *
 * `timeout` waits `delayMs` (250 by default) and then throws the permanent
 * error without reaching the target: a call that hung and failed, so the
 * caller gives up on it while other calls it sent later are still out. No
 * campaign picks it either.
 *
 * `overloaded` throws without reaching the target, as an object with too many
 * requests queued answers: an error that sets `overloaded` and not
 * `retryable`, the case Cloudflare's documentation leaves open. No campaign
 * picks it.
 */
export type ChaosMode =
  | "before"
  | "after"
  | "after-retry"
  | "delay"
  | "delay-after"
  | "unreached"
  | "timeout"
  | "overloaded";

export interface ChaosFault {
  /** Seed of the campaign, so a log line replays on its own. */
  seed: number;
  /** 1-based index of this call among every cross-DO call in the environment. */
  ordinal: number;
  /** Durable Object name of the call's target. */
  target: string;
  /** Role segment of the target name. */
  role: string;
  /** RPC method invoked on the target. */
  method: string;
  mode: ChaosMode;
}

export interface ChaosConfig {
  /** PRNG seed. The same seed over the same workload picks the same faults. */
  seed: number;
  /** Probability in `[0, 1]` that an eligible call faults. */
  rate: number;
  /** Modes the PRNG chooses between. Defaults to `before` and `after`. */
  modes?: ChaosMode[];
  /** Milliseconds a `delay` or `delay-after` fault waits. Defaults to 250. */
  delayMs?: number;
  /** Restrict faults to these target roles. Unset means every role. */
  roles?: readonly string[];
  /**
   * Restrict faults to these exact Durable Object names. Unset means every
   * target.
   *
   * Narrower than `roles`, and there for the case `roles` cannot express: one
   * RPC that several objects make at several targets, where the point is to
   * break the transport to one of them and leave the rest healthy. A batch
   * pushing `completeWaitpoint` at its parent and a token object pushing the
   * same method at a child are the same role and the same method, so a test
   * that wants only the first one down has to name it.
   */
  targets?: readonly string[];
  /** Restrict faults to these RPC method names. Unset means every method. */
  methods?: readonly string[];
  /** Stop injecting after this many faults. Unset means no limit. */
  maxFaults?: number;
  /** Skip the first N eligible calls, to reach past a workload's setup. */
  skipCalls?: number;
}

interface ChaosState {
  config: ChaosConfig;
  next: () => number;
  calls: number;
  faults: ChaosFault[];
  /** Calls seen per `role.method`, whether or not a filter let them fault. */
  seen: Map<string, number>;
  /** Faulted calls per `role.method` that have not answered yet. */
  inFlight: Map<string, number>;
  /** The most of those there have been at once. */
  peak: Map<string, number>;
}

const chaosByEnv = new Map<string, ChaosState>();
let armed = false;
const rearm = () => {
  armed = chaosByEnv.size > 0 || latencyByEnv.size > 0;
};

/**
 * Deterministic PRNG. Mulberry32 is a single 32-bit state word, which is what
 * makes a seed enough to replay a campaign exactly: the generator carries no
 * hidden state and the sequence does not depend on timing.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DEFAULT_MODES: readonly ChaosMode[] = ["before", "after"];

/**
 * Arm or disarm chaos for one environment. Passing `undefined` disarms it and
 * discards its fault log. Arming resets the PRNG, so a campaign that arms with
 * the same seed and replays the same workload injects the same faults.
 */
export function setChaosInjector(env: string, config: ChaosConfig | undefined): void {
  if (config === undefined) chaosByEnv.delete(env);
  else {
    chaosByEnv.set(env, {
      config,
      next: mulberry32(config.seed),
      calls: 0,
      faults: [],
      seen: new Map(),
      inFlight: new Map(),
      peak: new Map(),
    });
  }
  rearm();
}

/** Faults injected in this environment so far, oldest first. */
export function chaosFaults(env: string): ChaosFault[] {
  return chaosByEnv.get(env)?.faults.slice() ?? [];
}

/** Cross-DO calls seen in this environment so far, faulted or not. */
export function chaosCallCount(env: string): number {
  return chaosByEnv.get(env)?.calls ?? 0;
}

/**
 * Calls seen per `role.method`. A campaign that narrows chaos to one RPC reads
 * this to tell "the engine never made that call" apart from "the call was made
 * and the dice never chose it", which are the same zero in the fault log.
 */
export function chaosMethodCounts(env: string): Record<string, number> {
  return Object.fromEntries(chaosByEnv.get(env)?.seen ?? []);
}

/**
 * The most faulted calls per `role.method` that were out at once: made and
 * not yet answered. With a `delay` fault on every call of one method, that is
 * how many of those calls the caller had in flight together, which is what a
 * test of a concurrency bound reads.
 */
export function chaosPeakInFlight(env: string): Record<string, number> {
  return Object.fromEntries(chaosByEnv.get(env)?.peak ?? []);
}

/** True when any environment has chaos armed. The production fast path. */
export function chaosArmed(): boolean {
  return armed;
}

/**
 * Errors carrying a message the retry classifier reads as transient. A chaos
 * fault has to look like the storage faults the engine already absorbs,
 * otherwise it only ever proves that an unexpected error propagates.
 */
const transientError = (detail: string) =>
  new Error(`Durable Object reset: ${detail}`);
const permanentError = (detail: string) => new Error(`chaos response dropped: ${detail}`);

/**
 * Decide whether this call faults. Kept separate from the wrapper so the
 * ordinal advances exactly once per call, before any mode-specific work.
 */
function decide(
  state: ChaosState,
  target: string,
  role: string,
  method: string
): ChaosFault | undefined {
  const { config } = state;
  state.calls += 1;
  const ordinal = state.calls;
  const key = `${role}.${method}`;
  state.seen.set(key, (state.seen.get(key) ?? 0) + 1);
  if (config.skipCalls !== undefined && ordinal <= config.skipCalls) return undefined;
  if (config.roles && !config.roles.includes(role)) return undefined;
  if (config.targets && !config.targets.includes(target)) return undefined;
  if (config.methods && !config.methods.includes(method)) return undefined;
  if (config.maxFaults !== undefined && state.faults.length >= config.maxFaults) return undefined;
  // Both draws happen for every eligible call, faulted or not, so the sequence
  // stays aligned with the call ordinal rather than with the fault count.
  const roll = state.next();
  const pick = state.next();
  if (roll >= config.rate) return undefined;
  const modes = config.modes ?? DEFAULT_MODES;
  const mode = modes[Math.floor(pick * modes.length) % modes.length]!;
  const fault: ChaosFault = { seed: config.seed, ordinal, target, role, method, mode };
  state.faults.push(fault);
  return fault;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Methods whose answer says whether the write took effect. A call answered
 * `{ applied: false }` is also counted under `role.method:refused`, and one
 * refused because the directory held a strictly newer version (`stale`) under
 * `role.method:stale` too, so a campaign can require that an out-of-order
 * write actually reached a directory and was turned away, not just a retry of
 * one that had already landed.
 */
const REFUSAL_NOTED = new Set(["scheduleDirPut", "scheduleDirRemove"]);

/**
 * Wrap a Durable Object stub so every method call on it consults the chaos
 * config first. Only string-keyed function properties are wrapped: symbols and
 * anything else pass through untouched, which leaves the stub's own disposal
 * and internal protocol intact.
 *
 * `env` and `role` come from the target's name rather than from the caller, so
 * the wrapper needs nothing from the object making the call.
 */
export function chaosWrap<T extends object>(name: string, stub: T, env: string, role: string): T {
  const armedState = chaosByEnv.get(env);
  const latency = latencyByEnv.get(env);
  if (armedState === undefined && latency === undefined) return stub;
  return new Proxy(stub, {
    get(target, prop) {
      // The receiver is deliberately the stub and not the proxy. A Durable
      // Object stub's method accessors are native and reject any other `this`
      // with "Illegal invocation", so reading through the proxy would throw
      // before a fault could ever be decided.
      const value = Reflect.get(target, prop);
      if (typeof prop !== "string" || typeof value !== "function") return value;
      // `then`, `catch`, and `finally` are left alone. A stub's method
      // accessors return callable thenables, and wrapping those three would
      // make the proxy itself look like a promise: anything that awaited it
      // would call `then` as an RPC and hand the resolve callbacks to the
      // other object, which cannot be serialized.
      if (prop === "then" || prop === "catch" || prop === "finally") return value;
      const method = prop;
      return (...args: unknown[]) => {
        // Re-read the property and call it as a method on the stub. This is
        // the exact operation the call site would have performed without the
        // proxy in the way, which matters: a stub's property is a fresh
        // native callable per access, and invoking a cached one with an
        // explicit receiver is not the same call.
        const call = () =>
          (target as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
        if (armedState === undefined) return delayed(latency!, name, role, call);
        const chaotic = () => chaosCall(armedState, call, method);
        return latency === undefined ? chaotic() : delayed(latency, name, role, chaotic);
      };
      function chaosCall(state: ChaosState, call: () => unknown, method: string): unknown {
        const fault = decide(state, name, role, method);
        const invoke = !REFUSAL_NOTED.has(method)
          ? call
          : () =>
              Promise.resolve(call()).then((value) => {
                const answer = value as { applied?: unknown; stale?: unknown } | undefined;
                const note = (key: string) => state.seen.set(key, (state.seen.get(key) ?? 0) + 1);
                if (answer?.applied === false) note(`${role}.${method}:refused`);
                if (answer?.applied === false && answer.stale === true) note(`${role}.${method}:stale`);
                return value;
              });
        if (fault === undefined) return invoke();
        const key = `${role}.${method}`;
        const out = (state.inFlight.get(key) ?? 0) + 1;
        state.inFlight.set(key, out);
        state.peak.set(key, Math.max(state.peak.get(key) ?? 0, out));
        const answered = () => state.inFlight.set(key, (state.inFlight.get(key) ?? 1) - 1);
        return faulted(state, fault, invoke).finally(answered);
      }
      function faulted(state: ChaosState, fault: ChaosFault, invoke: () => unknown): Promise<unknown> {
        const where = `${name}.${method}() seed=${fault.seed} call=${fault.ordinal} mode=${fault.mode}`;
        if (fault.mode === "before") return Promise.reject(transientError(where));
        if (fault.mode === "overloaded") {
          return Promise.reject(
            Object.assign(new Error(`Durable Object is overloaded. Too many requests queued. (chaos: ${where})`), {
              overloaded: true,
            })
          );
        }
        if (fault.mode === "timeout") {
          return sleep(state.config.delayMs ?? 250).then(() => Promise.reject(permanentError(where)));
        }
        if (fault.mode === "unreached") {
          const delayMs = state.config.delayMs;
          return delayMs === undefined ? Promise.resolve(undefined) : sleep(delayMs).then(() => undefined);
        }
        if (fault.mode === "delay") {
          return sleep(state.config.delayMs ?? 250).then(invoke);
        }
        if (fault.mode === "delay-after") {
          const delayMs = state.config.delayMs ?? 250;
          return Promise.resolve(invoke()).then(
            (value) => sleep(delayMs).then(() => value),
            (err: unknown) => sleep(delayMs).then(() => Promise.reject(err))
          );
        }
        // Both `after` shapes run the target first, so the effect lands.
        return Promise.resolve(invoke()).then(
          () => {
            throw fault.mode === "after" ? permanentError(where) : transientError(where);
          },
          (err: unknown) => {
            // The target failed on its own. Report that, not the injected
            // fault, or a real engine error would be masked by the harness.
            throw err;
          }
        );
      }
    },
  });
}

// Latency at the cross-Durable-Object call boundary.
//
// Locally every object answers in well under a millisecond, so code that
// waits on other objects in series looks free. Deployed, each of those waits
// is a network round trip, and the first call to an object that is not
// running yet also pays for starting it. A latency model arms the same seam
// chaos uses (`#stubFor` hands every stub to `chaosWrap`), so it reaches every
// call one engine object makes to another; calls from outside the engine (a
// Worker, the harness) are the caller's to delay.

/**
 * One measured round-trip distribution, in milliseconds, as percentiles. A
 * draw interpolates linearly between them: (0, min), (0.5, p50), (0.9, p90),
 * (0.99, p99), (1, max).
 */
export interface LatencyDistribution {
  min: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
}

export interface LatencyModel {
  /** Round trip of a call to an object that has been called before in this environment. */
  warm: LatencyDistribution;
  /** Round trip of the first call to an object in this environment, which starts it. */
  fresh: LatencyDistribution;
  /** Multiplies every draw. 1 is the measured network; 10 is ten times slower. Defaults to 1. */
  scale?: number;
  /** With probability `p`, a call waits `ms` more on its way out: a rare stall. */
  tail?: { p: number; ms: number };
  /** PRNG seed for the draws. Defaults to 1. */
  seed?: number;
}

/** What a latency model has done in one environment, for a harness to report. */
export interface LatencyStats {
  /** Calls delayed. */
  calls: number;
  /** Of those, first calls to an object (the fresh distribution). */
  fresh: number;
  /** Round trip the model asked for, summed over every call. */
  wantedMs: number;
  /** Round trip actually spent sleeping: timers fire late on a busy thread. */
  realizedMs: number;
  /** How late each sleep fired, in ms, a sample of up to 4,096 sleeps. */
  lateMs: number[];
  /**
   * The same counts by the callee's role. Sleeps run in the caller, and an
   * object's timers fire only when it is free, so a busy caller shows here
   * as its callees' role running long.
   */
  byRole: Record<string, { calls: number; wantedMs: number; realizedMs: number }>;
}

interface LatencyState {
  model: LatencyModel;
  next: () => number;
  seen: Set<string>;
  stats: LatencyStats;
  /** Sleeps observed, for the reservoir in `stats.lateMs`. */
  sleeps: number;
}

const latencyByEnv = new Map<string, LatencyState>();
const LATE_SAMPLE = 4_096;

/**
 * Delay every cross-object call one environment's engine objects make, with
 * round trips drawn from `model`. `undefined` disarms it. Independent of
 * `setChaosInjector`: either, both or neither may be armed, and production
 * arms neither, so the seam stays one boolean read.
 */
export function setLatencyModel(env: string, model: LatencyModel | undefined): void {
  if (model === undefined) latencyByEnv.delete(env);
  else {
    latencyByEnv.set(env, {
      model,
      next: mulberry32(model.seed ?? 1),
      seen: new Set(),
      stats: { calls: 0, fresh: 0, wantedMs: 0, realizedMs: 0, lateMs: [], byRole: {} },
      sleeps: 0,
    });
  }
  rearm();
}

/** What the latency model armed for `env` has done so far, or undefined. */
export function latencyStats(env: string): LatencyStats | undefined {
  const s = latencyByEnv.get(env)?.stats;
  return s === undefined
    ? undefined
    : {
        ...s,
        lateMs: s.lateMs.slice(),
        byRole: Object.fromEntries(Object.entries(s.byRole).map(([k, v]) => [k, { ...v }])),
      };
}

/** A draw from `d` at quantile `u` in [0, 1). */
export function latencyQuantile(d: LatencyDistribution, u: number): number {
  const points: Array<[number, number]> = [
    [0, d.min],
    [0.5, d.p50],
    [0.9, d.p90],
    [0.99, d.p99],
    [1, d.max],
  ];
  for (let i = 1; i < points.length; i++) {
    const [q1, v1] = points[i]!;
    if (u <= q1) {
      const [q0, v0] = points[i - 1]!;
      return v0 + ((u - q0) / (q1 - q0)) * (v1 - v0);
    }
  }
  return d.max;
}

/**
 * Run `call` behind a round trip from the model: half of a warm draw on the
 * way out and half on the way back. A first call to `name` also waits out the
 * rest of a fresh draw on the way out, before the target runs, which is where
 * starting an object costs. The tail, when drawn, is added on the way out.
 */
function delayed(state: LatencyState, name: string, role: string, call: () => unknown): Promise<unknown> {
  const { model, stats } = state;
  const scale = model.scale ?? 1;
  const fresh = !state.seen.has(name);
  if (fresh) state.seen.add(name);
  const warm = latencyQuantile(model.warm, state.next()) * scale;
  let out = warm / 2;
  if (fresh) out = Math.max(out, latencyQuantile(model.fresh, state.next()) * scale - warm / 2);
  if (model.tail && state.next() < model.tail.p) out += model.tail.ms;
  const back = warm / 2;
  stats.calls += 1;
  if (fresh) stats.fresh += 1;
  stats.wantedMs += out + back;
  const mine = (stats.byRole[role] ??= { calls: 0, wantedMs: 0, realizedMs: 0 });
  mine.calls += 1;
  mine.wantedMs += out + back;
  const nap = (ms: number) => {
    const at = Date.now();
    return sleep(ms).then(() => {
      const spent = Date.now() - at;
      stats.realizedMs += spent;
      mine.realizedMs += spent;
      const late = Math.max(0, spent - ms);
      // Reservoir sample, so a long run keeps a fair spread in bounded memory.
      const n = ++state.sleeps;
      if (stats.lateMs.length < LATE_SAMPLE) stats.lateMs.push(late);
      else {
        const j = Math.floor(state.next() * n);
        if (j < LATE_SAMPLE) stats.lateMs[j] = late;
      }
    });
  };
  return nap(out)
    .then(call)
    .then(
      (value) => nap(back).then(() => value),
      (err: unknown) => nap(back).then(() => Promise.reject(err))
    );
}

// Time compression.
//
// The engine's recovery and pacing intervals (the lease, the lost-dispatch
// check, retry backoffs, sweeps, alarm-driven pacing) are minutes and seconds
// long. A local load test lasts tens of seconds and a few thousand runs, so
// without help it never holds a slot long enough to cross them, and code that
// only goes wrong past one of them looks healthy. Compressing time divides
// every such interval by a factor, so a short local run crosses the same
// thresholds a long deployed one does.
//
// The rule: every duration that governs recovery or pacing goes through
// `scaledMs` where the engine uses it. `timing-constants.test.ts` fails when a
// named `_MS` constant in `src` is used without it and is not on its list of
// exemptions (data lifetimes, metric buckets, calendar windows).

let compression = 1;

/**
 * Divide every recovery and pacing interval by `factor` (see above). 1, the
 * default, is production. Module-wide, not per environment, because the
 * intervals are module constants: a harness sets it before its first object
 * wakes and clears it after.
 */
export function setTimeCompression(factor: number): void {
  if (!(factor >= 1)) throw new Error(`time compression must be at least 1, got ${factor}`);
  compression = factor;
}

export function timeCompression(): number {
  return compression;
}

/**
 * A recovery or pacing duration, compressed by `setTimeCompression`. In
 * production it returns `ms` unchanged. A positive interval never compresses
 * below 1 ms, so nothing becomes a busy loop.
 */
export function scaledMs(ms: number): number {
  if (compression === 1 || !(ms > 0)) return ms;
  return Math.max(1, Math.round(ms / compression));
}

// Gauges of in-memory collections.
//
// Storage is counted by the meter; memory is not counted anywhere. An object
// that keeps a list, map or set in memory which grows with load rather than
// with its concurrency can pass every functional test and then exhaust the
// 128 MB isolate under a backlog. Every such collection notes its size here
// when it grows (`noteGauge`), and a load test reads the peak per object.
// Production never arms gauges, so a note costs one map-size read.

/** Peak sizes in one environment: by object id, then by collection name. */
export type GaugePeaks = Record<string, Record<string, number>>;

interface GaugeState {
  peaks: Map<string, Map<string, number>>;
  /** Largest size per collection per second since arming, across objects. */
  seconds: Map<string, number[]>;
  since: number;
}

const gaugesByEnv = new Map<string, GaugeState>();

/** Start (or stop, discarding them) keeping gauges for one environment. */
export function setGauges(env: string, on: boolean): void {
  if (on) gaugesByEnv.set(env, { peaks: new Map(), seconds: new Map(), since: Date.now() });
  else gaugesByEnv.delete(env);
}

/** True when any environment keeps gauges; lets a caller skip computing a size. */
export function gaugesArmed(): boolean {
  return gaugesByEnv.size > 0;
}

/**
 * An in-memory collection called `name` on object `object` of environment
 * `env` holds `size` entries now. Call it where the collection grows.
 */
export function noteGauge(env: string, object: string, name: string, size: number): void {
  if (gaugesByEnv.size === 0) return;
  const g = gaugesByEnv.get(env);
  if (g === undefined) return;
  let per = g.peaks.get(object);
  if (per === undefined) g.peaks.set(object, (per = new Map()));
  if (size > (per.get(name) ?? 0)) per.set(name, size);
  const sec = Math.floor((Date.now() - g.since) / 1000);
  let series = g.seconds.get(name);
  if (series === undefined) g.seconds.set(name, (series = []));
  if (sec < 86_400 && size > (series[sec] ?? 0)) series[sec] = size;
}

/** Peak size per object and collection in `env` since gauges were armed. */
export function gaugePeaks(env: string): GaugePeaks {
  const g = gaugesByEnv.get(env);
  if (g === undefined) return {};
  return Object.fromEntries([...g.peaks].map(([obj, per]) => [obj, Object.fromEntries(per)]));
}

/** Largest size per collection in each second since gauges were armed (0 where none was noted). */
export function gaugeSeconds(env: string): Record<string, number[]> {
  const g = gaugesByEnv.get(env);
  if (g === undefined) return {};
  return Object.fromEntries([...g.seconds].map(([name, xs]) => [name, Array.from(xs, (x) => x ?? 0)]));
}

const envOverrides = new Map<string, unknown>();

/** Set the `ctx.env` value for a test engine. */
export function setTestEnvOverride(env: string, vars: unknown): void {
  envOverrides.set(env, vars);
}

export function testEnvOverride(env: string): unknown {
  return envOverrides.get(env);
}

const envNames = new Map<string, string>();

/**
 * Set the environment name exposed to task code. The test harness addresses
 * Durable Objects with unique internal prefixes while tasks see `"test"`.
 */
export function setTestEnvName(env: string, publicName: string): void {
  envNames.set(env, publicName);
}

export function testEnvName(env: string): string | undefined {
  return envNames.get(env);
}

/**
 * Objects whose alarm `dropAlarm` took, by Durable Object id, so
 * `advanceClock` can tell a lost alarm, which it leaves lost, from one an
 * earlier advance deleted and was cut off before it woke. Held in memory and
 * only by those two test methods: a drop and the advances after it run in one
 * test, in one isolate, and nothing a schedule does in production reads or
 * writes it.
 */
const droppedAlarms = new Set<string>();

export function noteAlarmDropped(id: string, dropped: boolean): void {
  if (dropped) droppedAlarms.add(id);
  else droppedAlarms.delete(id);
}

export function alarmDropped(id: string): boolean {
  return droppedAlarms.has(id);
}

let ladder: { rungs: Migration<SqlStorage>[]; target: number } | undefined;

/**
 * Make every object but a run object climb `rungs` to `target` in place of
 * the engine's own (`DO_MIGRATIONS` to `ENGINE_FORMAT_VERSION`), so a test
 * can give the engine a rung it does not have yet: one that throws, or one
 * that takes a while. It applies to every object that wakes while it is set,
 * so a test sets it around the one object it opens and clears it after.
 * Production never sets it, so the check is one undefined comparison per
 * object wake.
 */
export function setTestLadder(next: { rungs: Migration<SqlStorage>[]; target: number } | undefined): void {
  ladder = next;
}

export function testLadder(): { rungs: Migration<SqlStorage>[]; target: number } | undefined {
  return ladder;
}
