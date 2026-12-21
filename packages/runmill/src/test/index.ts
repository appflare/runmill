import type { RunId } from "@runmill/engine";
/**
 * Test helpers for Vitest running in `@cloudflare/vitest-pool-workers`.
 * Tests use the production Durable Object engine with a controllable clock
 * and optional step failure injection.
 *
 * Each engine gets a unique environment prefix because the Workers pool may
 * retain Durable Object storage between tests. Task `enabled` predicates see
 * `"test"` unless `envName` overrides it.
 */
import superjson from "superjson";
// The Worker's exports, so a test that imports only a task file still finds
// an exported Runmill class without having imported runmill/worker.
import "../worker-exports";
import {
  DEFAULT_INDEX_BUCKET_MS,
  parseDuration,
  queryRuns,
  queueDirDOName,
  queueDOName,
  queueShardDOName,
  retryDOCall,
  runDOName,
  scheduleDOName,
  setStepFailureInjector,
  setTestEnvName,
  setTestEnvOverride,
  tokenDOName,
  type DurationInput,
  type QueueStats,
  type RunSnapshot,
  type RunStatus,
} from "@runmill/engine";
import { sdkConfig } from "../config";
import {
  allRegisteredSchedules,
  reconcileScheduleSet,
  type ScheduleHandle,
  type SchedulePayload,
} from "../schedule";
import {
  TaskDisabledError,
  type PayloadArgs,
  type RunHandle,
  type TaskHandle,
  type TriggerOptions,
} from "../task";
import { missingNamespaceMessage, runmillNamespace, type EnvInfo } from "../env";
import { queueNameOf, queueShardsOf, type QueueInput } from "../queue";

interface ClockStub {
  advanceClockTo(offsetMs: number): Promise<void>;
}
interface QueueStub extends ClockStub {
  stats(): Promise<QueueStats>;
}
interface QueueDirStub {
  queueDirList(args: { env: string }): Promise<string[]>;
}
interface RunStub extends ClockStub {
  /** The run's snapshot, or `undefined` while it is delayed or queued and has no object yet. */
  peekState(): Promise<RunSnapshot | undefined>;
}
interface TokenDirStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

interface InjectedFailure {
  times: number;
  error: Error;
}

// Route injected failures by environment so test engines stay isolated.
const failuresByEnv = new Map<string, Map<string, InjectedFailure>>();
setStepFailureInjector(({ env, stepId, attempt }) => {
  const injected = failuresByEnv.get(env)?.get(stepId);
  return injected && attempt <= injected.times ? injected.error : undefined;
});

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * How long a settle may poll before it kicks every queue shard into a dispatch
 * pass. Queues drive themselves from their own alarms, so this is a rescue for
 * a queue that lost one, not part of a healthy settle.
 */
const KICK_INTERVAL_MS = 5_000;

/** Return true when a Durable Object has no state because no call reached it. */
function isUninitialized(err: unknown): boolean {
  return err instanceof Error && err.message.includes("not initialized");
}

export interface StepView {
  status: "completed" | "failed" | "pending";
  attempts: number;
  output?: unknown;
  error?: { name: string; message: string };
}

export class TestRun<O = unknown> {
  #snapshot: RunSnapshot | undefined;

  constructor(private readonly handle: RunHandle<O>) {}

  get runId(): string {
    return this.handle.runId;
  }

  get taskId(): string {
    return this.handle.taskId;
  }

  /** Status at the last refresh. Returns `"queued"` before dispatch. */
  get status(): RunStatus | "queued" {
    return this.#snapshot?.status ?? "queued";
  }

  /** Decoded metadata at the last refresh. */
  get metadata(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, json] of Object.entries(this.#snapshot?.metadata ?? {})) {
      out[key] = superjson.parse(json);
    }
    return out;
  }

  /** Return a step's attempts, status, decoded output, and error. */
  step(id: string): StepView {
    // The first occurrence is the key ending `#0`. Positions do not say
    // which came first: an entry recorded while the body ran operations
    // concurrently sorts after every entry recorded sequentially.
    const occurrence = (key: string) => Number(key.slice(key.lastIndexOf("#") + 1));
    const matches = (this.#snapshot?.steps ?? [])
      .filter((e) => e.id === id && e.seq >= 0)
      .sort((a, b) => occurrence(a.key) - occurrence(b.key));
    const entry = matches[0];
    if (!entry) {
      throw new Error(`no step "${id}" recorded on run ${this.runId} yet (status: ${this.status})`);
    }
    return {
      status: entry.status,
      attempts: entry.attempts,
      output: entry.result !== undefined ? superjson.parse(entry.result) : undefined,
      error: entry.error ? { name: entry.error.name, message: entry.error.message } : undefined,
    };
  }

  /**
   * Wait for the run to finish. The wait is bounded (30 seconds by default),
   * and a run that never finishes reports what it was doing instead of hanging
   * until the test framework's own timeout.
   */
  async result(opts: { timeoutMs?: number } = {}): Promise<O> {
    try {
      const value = await this.handle.result(opts);
      await this.refresh();
      return value;
    } catch (err) {
      if (err instanceof Error && err.message.includes("did not settle in time")) {
        await this.refresh();
        throw new Error(`${err.message}; ${this.#describe()}`, { cause: err });
      }
      throw err;
    }
  }

  /** Steps and their states, for the message of a run that never finished. */
  #describe(): string {
    const steps = (this.#snapshot?.steps ?? [])
      .filter((e) => e.seq >= 0)
      .map((e) => {
        const at = e.resumeAt === undefined ? "" : ` resumeAt=${e.resumeAt}`;
        return `${e.id}: ${e.status} after ${e.attempts} attempt(s)${at}`;
      });
    return steps.length === 0
      ? `run ${this.runId} recorded no steps`
      : `run ${this.runId} steps: ${steps.join("; ")}`;
  }

  async refresh(): Promise<RunSnapshot | undefined> {
    // A run that has not started has no snapshot yet, and reads as "queued".
    this.#snapshot = (await retryDOCall(() => this.handle.peek())) ?? this.#snapshot;
    return this.#snapshot;
  }
}

export interface TestEngineOptions {
  /** Bindings added to the Workers test-pool bindings visible to task code. */
  env?: Record<string, unknown>;
  /** Environment name passed to `enabled` predicates. Defaults to `"test"`. */
  envName?: string;
  /** Durable Object namespace binding name. Defaults to the SDK setting. */
  binding?: string;
}

export class TestEngine {
  #offsetMs = 0;
  /** Token ids `completeWaitpoint` completed, whose clocks `advance` moves too. */
  readonly #tokens = new Set<string>();
  readonly #realStart = Date.now();
  readonly #tracked = new Map<RunId, TestRun<unknown>>();
  /** Run ids last read from the run index, and whether that read happened. */
  #indexed = new Set<RunId>();
  #indexedAt = 0;
  /**
   * Every virtual clock offset this engine has run at. A run is indexed under
   * the clock that created it, so these are the only places its row can be.
   */
  readonly #offsets = new Set<number>([0]);
  /** Queue shard object names seen holding work for this engine. */
  readonly #used = new Set<string>();

  constructor(
    readonly envName: string,
    private readonly doEnv: string,
    private readonly ns: DurableObjectNamespace,
    private readonly vars: Record<string, unknown>
  ) {}

  /** Current virtual time in Unix epoch milliseconds. */
  now(): number {
    return Date.now() + this.#offsetMs;
  }

  /**
   * Durable Object name prefix this engine addresses. The public `envName` is
   * what task code sees; this is where the objects actually live, which is what
   * a tool reading engine state directly (a chaos campaign's invariant checker,
   * for one) has to address.
   */
  get internalEnv(): string {
    return this.doEnv;
  }

  /**
   * Bindings this engine passes to task code, including `RUNMILL_ENV`. Pass
   * them as `{ env }` to an SDK namespace call to target this engine.
   */
  get bindings(): Record<string, unknown> {
    return this.vars;
  }

  /** Namespace this engine's objects live in. */
  get namespace(): DurableObjectNamespace {
    return this.ns;
  }

  /** Virtual clock offset in milliseconds, for a checker that reads it back. */
  get clockOffsetMs(): number {
    return this.#offsetMs;
  }

  #envInfo(): EnvInfo {
    return { name: this.envName, isProduction: this.envName === "production", vars: this.vars };
  }

  #stub<T>(name: string): T {
    return this.ns.get(this.ns.idFromName(name)) as unknown as T;
  }

  /**
   * Durable Object names of every queue shard holding work for this engine:
   * the shards its own triggers reached, and the shards the environment's
   * queue directory lists. A shard joins the directory on its first dispatch,
   * before it admits anything and before the enqueue that reached it returns,
   * so a shard a run reached is listed by the time that run's trigger
   * returns.
   *
   * Not every shard of every registered queue: a shard never contacted
   * answers nothing, but asking it instantiates its object, and every object
   * holds a SQLite connection. workerd caps SQLite's heap per process (512
   * MiB), so a suite that makes a fresh engine per test on one workerd ran
   * out of it (`SQLITE_NOMEM`) with one connection per registered shard per
   * test.
   */
  async #queueDONames(): Promise<string[]> {
    const listed = await retryDOCall(() =>
      this.#stub<QueueDirStub>(queueDirDOName(this.doEnv)).queueDirList({ env: this.doEnv })
    );
    const names = new Set(this.#used);
    for (const key of listed) names.add(queueDOName(this.doEnv, key));
    return [...names];
  }

  /**
   * Trigger a task in this test engine. Runmill evaluates `enabled` against
   * the public environment name, then uses the engine's internal environment
   * prefix for storage isolation.
   */
  async trigger<P, O>(
    handle: TaskHandle<P, O>,
    ...args: PayloadArgs<P, [opts?: Omit<TriggerOptions, "env" | "force">]>
  ): Promise<TestRun<O>> {
    const [payload, opts = {}] = args as [P, Omit<TriggerOptions, "env" | "force">?];
    if (handle.def.enabled && !handle.def.enabled(this.#envInfo())) {
      throw new TaskDisabledError(
        `task "${handle.id}" is disabled in environment "${this.envName}"`
      );
    }
    const run = await handle.trigger(
      ...([payload, { ...opts, env: this.vars, force: true }] as unknown as PayloadArgs<
        P,
        [opts?: TriggerOptions]
      >)
    );
    const testRun = new TestRun<O>(run);
    this.#tracked.set(run.runId, testRun as TestRun<unknown>);
    this.#markUsed(opts.queue ?? handle.def.queue, handle.id);
    await testRun.refresh();
    return testRun;
  }

  /**
   * A `TestRun` for a run started another way: a `RunHandle` from
   * `handle.trigger(payload, { env: engine.bindings })`, or the `handle` of
   * an Effect `Run`. `settle` refreshes it as it does the runs `trigger`
   * returns. Tracking a run again replaces its earlier `TestRun`, which
   * `settle` then no longer refreshes.
   */
  async track<O>(handle: RunHandle<O>): Promise<TestRun<O>> {
    const testRun = new TestRun<O>(handle);
    this.#tracked.set(handle.runId as RunId, testRun as TestRun<unknown>);
    await testRun.refresh();
    return testRun;
  }

  /**
   * Forget this engine's injected step failures (`failStep`). Its objects
   * and their storage stay, as the pool keeps them; nothing else is held.
   */
  dispose(): void {
    failuresByEnv.delete(this.doEnv);
  }

  /** Remember where a trigger put its work, so `settle` can poll it directly. */
  #markUsed(queue: QueueInput | undefined, taskId: string): void {
    const name = queueNameOf(queue, taskId);
    for (let shard = 0; shard < queueShardsOf(name, queue); shard++) {
      this.#used.add(queueShardDOName(this.doEnv, name, shard));
    }
  }

  /** Trigger a schedule once at the current virtual time, ignoring recurrence gating. */
  async tick<O>(handle: ScheduleHandle<O>): Promise<TestRun<O>> {
    const payload: SchedulePayload = { scheduledAt: new Date(this.now()) };
    const run = await handle.trigger(payload, { env: this.vars, force: true });
    const testRun = new TestRun<O>(run);
    this.#tracked.set(run.runId, testRun as TestRun<unknown>);
    return testRun;
  }

  /**
   * Reconcile registered schedules, and deactivate code-defined schedules
   * in this engine's environment that are no longer registered, as
   * `reconcileSchedules` does. `enabled` predicates receive the public
   * environment name.
   */
  async reconcileSchedules(): Promise<void> {
    await reconcileScheduleSet(this.vars, { infoOverride: this.#envInfo() });
  }

  /**
   * Advance waits, retry backoffs, delayed triggers, and reconciled
   * schedules by the given duration. Call `settle` to run due work.
   */
  async advance(duration: DurationInput): Promise<void> {
    this.#offsetMs += parseDuration(duration);
    this.#offsets.add(this.#offsetMs);
    await this.#syncClocks();
  }

  /**
   * Run work due at the current virtual time. The method advances through
   * step retry backoffs. Timed waits and waitpoints remain parked until
   * `advance` or `completeWaitpoint` moves them.
   */
  async settle(opts: { timeoutMs?: number } = {}): Promise<void> {
    // Generous default: on a loaded machine (a large suite sharing one
    // workerd) a run's passes can take far longer than they do alone, and a
    // premature settle error reads as a test failure.
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    let busiest = "nothing";
    let lastKick = Date.now();
    let quiet = 0;
    let sweptQuiet = false;
    while (quiet < 2 || !sweptQuiet) {
      if (Date.now() > deadline) {
        throw new Error(
          `engine.settle(): activity did not quiesce within ${timeoutMs}ms (last saw ${busiest})`
        );
      }
      // A sweep asks every shard the queue directory lists, which is a round
      // trip apiece plus the directory's; a poll asks only the shards this
      // engine has been seen using. On a loaded runtime a round trip costs enough that sweeping on
      // every poll turns the wait itself into the slowest thing running, so
      // sweeps happen when the poll is about to conclude that nothing is left
      // and cheap polls carry the waiting in between.
      const sweep = quiet >= 1 || this.#used.size === 0;
      // A queue that owes work holds an alarm for it, so a dispatch kick is a
      // rescue for a queue that somehow lost one, not part of every poll.
      const kick = Date.now() - lastKick >= KICK_INTERVAL_MS;
      if (kick) lastKick = Date.now();
      const names = sweep ? await this.#queueDONames() : [...this.#used];
      const stats = await Promise.all(names.map((doName) => this.#queueStats(doName, kick)));
      let busy = false;
      for (const [at, s] of stats.entries()) {
        if (!s) continue;
        // A shard holding anything at all stays on the polled list: it is the
        // one place this engine's later work can appear without a sweep.
        if (s.pending + s.executing + s.parked > 0) this.#used.add(names[at]!);
        // A paused queue never drains, so waiting on its depth would hang.
        if (!s.paused && (s.executing > 0 || s.duePending > 0)) {
          busy = true;
          busiest = `${names[at]} executing=${s.executing} duePending=${s.duePending}`;
        }
      }
      if (busy) {
        quiet = 0;
        sweptQuiet = false;
        await sleepMs(15);
        continue;
      }
      if (sweep) sweptQuiet = true;
      const retryAt = await this.#nextStepRetryAt(sweep);
      if (retryAt !== undefined) {
        busiest = `a step retry due at ${retryAt}`;
        this.#offsetMs = Math.max(this.#offsetMs, retryAt - Date.now() + 1);
        this.#offsets.add(this.#offsetMs);
        await this.#syncClocks();
        quiet = 0;
        sweptQuiet = false;
        // A run whose retry is already due keeps this branch alive until it
        // resumes, so yield rather than spin on it.
        await sleepMs(15);
        continue;
      }
      quiet += 1;
      await sleepMs(15);
    }
    await Promise.all([...this.#tracked.values()].map((run) => run.refresh()));
  }

  /**
   * Complete a user-keyed waitpoint (`wait.forToken({ id })`) by stable id.
   * Completing before a run parks on the id is allowed: the token object
   * stores the result for a run that gets there later. Throws when the
   * completion is refused (see `wait.complete`).
   */
  async completeWaitpoint(tokenId: string, payload: unknown): Promise<void> {
    // The token stamps the completion's arrival on its own clock, which a
    // run's creation, on the engine's virtual clock, is compared with.
    this.#tokens.add(tokenId);
    await this.#nudge(tokenDOName(this.doEnv, tokenId));
    const ok = await retryDOCall(() =>
      this.#stub<TokenDirStub>(tokenDOName(this.doEnv, tokenId)).completeTokenById({
        env: this.doEnv,
        key: tokenId,
        resultJson: superjson.stringify(payload),
      })
    );
    if (!ok) {
      throw new Error(
        `waitpoint "${tokenId}" refused the completion in test environment "${this.envName}": ` +
          `ten are stored already, or another is being delivered`
      );
    }
  }

  /**
   * Fail the first `times` attempts of a step before running its real body.
   */
  failStep(stepId: string, opts: { times?: number; error?: Error } = {}): void {
    let map = failuresByEnv.get(this.doEnv);
    if (!map) failuresByEnv.set(this.doEnv, (map = new Map()));
    map.set(stepId, {
      times: opts.times ?? 1,
      error: opts.error ?? new Error(`injected failure: step "${stepId}"`),
    });
  }

  // Internals

  /**
   * Read one queue shard's stats, optionally kicking a dispatch pass first.
   * Returns `undefined` for a shard that has no state.
   */
  async #queueStats(doName: string, kick: boolean): Promise<QueueStats | undefined> {
    try {
      return await retryDOCall(async () => {
        const stub = this.#stub<QueueStub>(doName);
        if (kick) await stub.advanceClockTo(this.#offsetMs); // kicks dispatch inline
        return stub.stats();
      });
    } catch (err) {
      if (isUninitialized(err)) return undefined;
      throw err;
    }
  }

  /**
   * Advance each Durable Object to the engine time. Queues go first so newly
   * created runs start at the same virtual time.
   */
  async #syncClocks(): Promise<void> {
    // Each group runs in parallel and the groups run in order: the objects
    // within a group never call each other, so the only ordering that matters
    // is the one between groups.
    await Promise.all((await this.#queueDONames()).map((doName) => this.#nudge(doName)));
    await Promise.all(
      allRegisteredSchedules().map((s) => this.#nudge(scheduleDOName(this.doEnv, s.id)))
    );
    const runIds = await this.#allRunIds(true);
    await Promise.all([...runIds].map((runId) => this.#nudge(runDOName(this.doEnv, runId))));
    // Tokens this engine completed, so what they keep expires on time.
    await Promise.all([...this.#tokens].map((tokenId) => this.#nudge(tokenDOName(this.doEnv, tokenId))));
  }

  /**
   * A run's snapshot, or `undefined` while it is delayed or queued. The
   * object answers that case without throwing: a throw out of a Durable
   * Object's RPC method is an unhandled rejection where the object runs,
   * even when this side catches it. Any other failure throws.
   */
  #readRun(runId: RunId): Promise<RunSnapshot | undefined> {
    return retryDOCall(() => this.#stub<RunStub>(runDOName(this.doEnv, runId)).peekState());
  }

  async #nudge(doName: string): Promise<void> {
    try {
      await retryDOCall(() => this.#stub<ClockStub>(doName).advanceClockTo(this.#offsetMs));
    } catch (err) {
      if (!isUninitialized(err)) throw err;
    }
  }

  /**
   * Find run IDs from tracked handles and the run index. Runs this engine
   * triggered are always known; the index is how runs started by other runs
   * turn up. Reading it costs a round trip per index bucket, and a virtual
   * clock days ahead of real time spans many buckets, so the caller says when
   * a fresh read is worth it: on a clock change and when a poll is about to
   * conclude that nothing is left.
   */
  async #allRunIds(refresh = false): Promise<Set<RunId>> {
    if (refresh || this.#indexedAt === 0) {
      // A run lands in the bucket its creating clock named, so the only
      // buckets that can hold rows are this engine's real lifetime shifted by
      // each offset it has run at. Asking for the whole span from real time to
      // a clock days ahead would instead visit every hour in between, all of
      // them empty, at a round trip apiece.
      const windows: Array<{ since: number; until: number }> = [];
      const index = sdkConfig().index;
      const bucketMs = index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
      for (const offset of [...this.#offsets].sort((a, b) => a - b)) {
        const since = this.#realStart + offset - bucketMs;
        const until = Date.now() + offset + bucketMs;
        const last = windows[windows.length - 1];
        // Offsets close together describe overlapping windows, and a test that
        // advances in many small steps would otherwise ask for the same
        // buckets once per step.
        if (last && since <= last.until) last.until = Math.max(last.until, until);
        else windows.push({ since, until });
      }
      const pages = await Promise.all(
        windows.map((w) =>
          queryRuns(this.ns, { env: this.doEnv, since: w.since, until: w.until, limit: 10_000 }, index)
        )
      );
      const found = new Set<RunId>();
      for (const rows of pages) for (const row of rows) found.add(row.runId);
      this.#indexed = found;
      this.#indexedAt = Date.now();
    }
    return new Set([...this.#tracked.keys(), ...this.#indexed]);
  }

  /**
   * Find the earliest pending step retry. Timed waits and waitpoints use the
   * `"waiting"` run status and do not match this scan.
   */
  async #nextStepRetryAt(refresh: boolean): Promise<number | undefined> {
    const runIds = await this.#allRunIds(refresh);
    const snaps = await Promise.all([...runIds].map((runId) => this.#readRun(runId)));
    let min: number | undefined;
    for (const snap of snaps) {
      if (snap?.status !== "running") continue;
      for (const e of snap.steps) {
        if (e.kind === "step" && e.status === "pending" && e.resumeAt !== undefined) {
          min = min === undefined ? e.resumeAt : Math.min(min, e.resumeAt);
        }
      }
    }
    return min;
  }
}

export async function createTestEngine(opts: TestEngineOptions = {}): Promise<TestEngine> {
  const binding = opts.binding ?? sdkConfig().binding;
  let poolEnv: Record<string, unknown> = {};
  try {
    const mod = (await import(/* @vite-ignore */ "cloudflare:test")) as unknown as {
      env: Record<string, unknown>;
    };
    poolEnv = mod.env;
  } catch {
    // Outside the Workers test pool, bindings must come from `opts.env`.
  }
  const doEnv = `test-${crypto.randomUUID().slice(0, 8)}`;
  const vars: Record<string, unknown> = { ...poolEnv, ...opts.env, RUNMILL_ENV: doEnv };
  // The binding by name when the test names one; otherwise the same lookup
  // the SDK makes, which falls back to the Worker's own exported class.
  const ns = opts.binding !== undefined ? (vars[binding] as DurableObjectNamespace | undefined) : runmillNamespace(vars);
  if (!ns) {
    throw new Error(
      `createTestEngine: ${opts.binding !== undefined ? `no DO namespace binding "${binding}"` : missingNamespaceMessage()}. ` +
        `Run under the Workers Vitest integration, or pass it explicitly via { env: { ${binding} } }`
    );
  }
  setTestEnvOverride(doEnv, vars);
  setTestEnvName(doEnv, opts.envName ?? "test");
  return new TestEngine(opts.envName ?? "test", doEnv, ns, vars);
}
