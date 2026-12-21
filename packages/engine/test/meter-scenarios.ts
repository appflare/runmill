/**
 * Scenarios for the write meter, and the tables it reports.
 *
 * Each scenario runs in an environment of its own, so its objects are its
 * own. "Cold" counts the first run in a fresh environment: every object it
 * touches is created, schema and all. "Warm" counts a second run of the same
 * kind after a first one has made the queue shard, the index shard and the
 * other shared objects; the run object itself is always new. The difference is
 * the one-time cost of the shared objects.
 *
 * A scenario ends when the run's last duty (arming retention) has been
 * written and the environment has been quiet for a moment. Nothing reads a
 * run object while it is measured, because a read can itself write (a read
 * re-drives a settled run's duties).
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import {
  appsDOName,
  DEFAULT_INDEX_SHARDS,
  bulkDOName,
  deriveChildRunId,
  newBulkId,
  newRunId,
  queueDOName,
  runDOName,
  scheduleDOName,
  setChaosInjector,
  shardOf,
  spawnMemoKey,
  tokenDOName,
  type AppManifest,
  type RunId,
} from "../src/index";
import { appControl, meterHolds } from "./fixtures/worker";
import { meter, type CallRow, type EntryRow, type MeterRow } from "./meter";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_METER: DurableObjectNamespace;
    RUNMILL_METER_PRUNE: DurableObjectNamespace;
    RUNMILL_APPS_METER: DurableObjectNamespace;
  }
}

type Ns = DurableObjectNamespace;

interface Probe {
  size: number;
  alarm: number | null;
  role?: string;
  key?: string;
  env?: string;
  tables: Record<string, number>;
}

export interface Measurement {
  scenario: string;
  /**
   * `cold`: first run in a fresh environment. `warm`: a second run after one.
   * `busy`: runs on a warm queue that others are executing on (see `busyScenarios`).
   */
  temp: "cold" | "warm" | "busy";
  /** For a busy measurement, the runs it prices (see `pricePerRun`). */
  priced?: RunId[];
  rows: MeterRow[];
  /** Entries into the scenario's objects (requests), where the scenario keeps them. */
  entries?: EntryRow[];
  /** Calls the scenario's objects made on one another, where the scenario keeps them. */
  calls?: CallRow[];
  /** For a warm measurement, the cold round before it in the same environment. */
  before?: MeterRow[];
  /** Size and contents of each object the scenario touched, after it. */
  probes: Map<string, Probe>;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let envSeq = 0;
// A scenario's environment. Storage outlives a test file, and each file
// loads this module afresh, so the names carry a prefix of their own: two
// files never share an object.
const envPrefix = Math.random().toString(36).slice(2, 7);
export const freshEnv = (tag: string) => `wc${envPrefix}${++envSeq}${tag}`.replace(/[^a-z0-9]/gi, "");

/** Wait until `done` holds over the environment's events and it has been quiet for `quietMs`. */
export async function settle(e: string, done: (rows: MeterRow[]) => boolean, what: string, quietMs = 300, waitMs = 30_000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const rows = meter.rows(e);
    if (done(rows) && Date.now() - meter.lastAt(e) >= quietMs) return;
    if (Date.now() > deadline) throw new Error(`meter: ${what} did not settle`);
    await sleep(25);
  }
}

/** A write that starts a run's retention: the run record's first with `pruneAt`. */
export const setsPruneAt = (r: MeterRow): boolean =>
  (r.table === "run" && r.kind === "put" && r.after?.pruneAt !== undefined && r.before?.pruneAt === undefined);

/**
 * A write that commits a settled run's duty list: the terminal status flip,
 * the first write of a stored run record with duties. A run born canceled
 * stores its duties with the record itself, which is its start.
 */
export const commitsDuties = (r: MeterRow): boolean =>
  (r.table === "run" && r.kind === "put" && r.before !== undefined && r.before.duties === undefined && r.after?.duties !== undefined);

/** Runs whose retention alarm is armed, which is the last duty of a settled run. */
export const retained = (rows: MeterRow[]) =>
  new Set(rows.filter((r) => r.role === "run" && setsPruneAt(r)).map((r) => r.obj)).size;

export function stub<T>(ns: Ns, name: string): T {
  return ns.get(ns.idFromName(name)) as unknown as T;
}

interface QueueStub {
  enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }>;
}

/** Trigger the way the Worker's `tasks.trigger` does: mint the id, enqueue on the task's queue. */
export async function trigger(ns: Ns, e: string, taskId: string, payload: unknown, extra: Record<string, unknown> = {}) {
  const runId = (extra.runId as RunId | undefined) ?? newRunId();
  const queue = (extra.queue as string | undefined) ?? taskId;
  await stub<QueueStub>(ns, queueDOName(e, queue)).enqueue({
    env: e,
    queue,
    taskId,
    payload: superjson.stringify(payload),
    ...extra,
    runId,
  });
  return runId;
}

/** A run id that lands on index shard `shard`, so a warm run reuses the shard the cold run made. */
function runIdOnShard(shard: number): RunId {
  for (;;) {
    const id = newRunId();
    if (shardOf(id, DEFAULT_INDEX_SHARDS) === shard) return id;
  }
}

export async function probeAll(ns: Ns, rows: MeterRow[]): Promise<Map<string, Probe>> {
  const probes = new Map<string, Probe>();
  for (const obj of new Set(rows.map((r) => r.obj))) {
    const s = ns.get(ns.idFromString(obj)) as unknown as { __meterProbe(): Promise<Probe> };
    probes.set(obj, await s.__meterProbe());
  }
  return probes;
}

/**
 * Run `body` twice in one environment, counting each time: cold, then warm.
 * `body` gets the run index (0 for cold, 1 for warm) and returns when its
 * run has settled.
 */
export async function coldWarm(
  scenario: string,
  body: (e: string, ns: Ns, round: number) => Promise<void>,
  ns: Ns = env.RUNMILL_METER
): Promise<Measurement[]> {
  const e = freshEnv(scenario);
  const out: Measurement[] = [];
  for (const [round, temp] of (["cold", "warm"] as const).entries()) {
    if (round === 1) await warmIndexShards(e, ns);
    meter.reset();
    await body(e, ns, round);
    await fireQueueAlarms(e, ns);
    const rows = meter.rows(e);
    const counted = { entries: meter.entryRows(e), calls: meter.callRows(e) };
    out.push({ scenario, temp, rows, ...counted, before: out[0]?.rows, probes: await probeAll(ns, rows) });
  }
  return out;
}

/**
 * Make every index shard of the current bucket exist, with a trivial run on
 * each, uncounted. A warm run whose id the test cannot choose (a child, a
 * scheduled run) then finds its shard warm too.
 *
 * Then fire the queue shards' alarms, uncounted, so the round that follows
 * starts on an idle queue: no alarm armed and no sweep due. Left armed, the
 * warm-up's alarm decided how the measured run's enqueue went: inside the
 * sweep window it skips the dispatch, past it (or after a dispatch that found
 * nothing executing) it runs one. Which of those held depended on how the
 * warm-up's four back-to-back runs happened to finish, so two runs of the same
 * code read a different number of rows.
 */
export async function warmIndexShards(e: string, ns: Ns): Promise<void> {
  meter.reset();
  for (let shard = 0; shard < DEFAULT_INDEX_SHARDS; shard++) {
    await trigger(ns, e, "meter-trivial", null, { runId: runIdOnShard(shard) });
  }
  await settle(e, (rows) => retained(rows) >= DEFAULT_INDEX_SHARDS, "index warm-up");
  await fireQueueAlarms(e, ns);
}

/**
 * A dispatch arms the queue shard's alarm a few seconds out (the lost-dispatch
 * check), and nothing disarms it when the run finishes first, so on a quiet
 * queue it fires once per run. Fire it now rather than wait, and count it.
 */
export async function fireQueueAlarms(e: string, ns: Ns): Promise<void> {
  const queues = new Set(meter.rows(e).filter((r) => r.role === "queue").map((r) => r.obj));
  for (const obj of queues) {
    const s = ns.get(ns.idFromString(obj));
    const probe = await (s as unknown as { __meterProbe(): Promise<Probe> }).__meterProbe();
    if (probe.alarm === null || probe.alarm - Date.now() > 120_000) continue;
    await runDurableObjectAlarm(s);
  }
  await settle(e, () => true, "queue alarm");
}

/** The shard the cold run's index row went to, for the warm run to reuse. */
const coldShard = new Map<string, number>();
export const runIdFor = (e: string, round: number): RunId => {
  if (round === 0) {
    const id = newRunId();
    coldShard.set(e, shardOf(id, DEFAULT_INDEX_SHARDS));
    return id;
  }
  return runIdOnShard(coldShard.get(e)!);
};

/** Trigger one run of `taskId` and wait until it has settled and armed retention. */
export const simpleRun = (taskId: string, payload: unknown, extra: Record<string, unknown> = {}) =>
  async (e: string, ns: Ns, round: number) => {
    await trigger(ns, e, taskId, payload, { ...extra, runId: runIdFor(e, round) });
    await settle(e, (rows) => retained(rows) >= 1, `${taskId} run`);
  };

/** Park on a token, then complete it the way the Worker's `wait.completeToken` does. */
export async function tokenWaitRun(e: string, ns: Ns, round: number): Promise<void> {
  const token = `tok-${round}`;
  const runId = runIdFor(e, round);
  await trigger(ns, e, "meter-token", { token }, { runId });
  await settle(e, (rows) => rows.some((r) => r.role === "run" && r.mark === "park" && r.entry !== "completeTokenById"), "token park");
  await stub<{ completeTokenById(a: Record<string, unknown>): Promise<boolean> }>(
    ns,
    tokenDOName(e, token)
  ).completeTokenById({ env: e, key: token, resultJson: superjson.stringify({ ok: true }) });
  await settle(e, (rows) => retained(rows) >= 1, "token run");
}

/** The run id `meter-parent`'s one `triggerAndWait("meter-trivial", null)` derives for its child. */
const childOfMeterParent = (parent: RunId): Promise<RunId> =>
  deriveChildRunId(parent, "meter-trivial", spawnMemoKey({ taskId: "meter-trivial" }, { payload: superjson.stringify(null) }), 0);

/**
 * A parent that awaits one trivial child (`meter-parent`).
 *
 * The child's id derives from its parent's, so the cold round picks a parent
 * whose child lands on another index shard. Left to chance, one child in four
 * shared its parent's shard, the round made one index object instead of two,
 * and its rows written moved by 6 from one measurement to the next. Two
 * shards is the common case, so that is the one measured. The warm round
 * finds every shard warm (`warmIndexShards`) and needs no pin.
 */
export async function parentChildRun(e: string, ns: Ns, round: number): Promise<void> {
  let parent = runIdFor(e, round);
  let child: RunId | undefined;
  if (round === 0) {
    for (;;) {
      child = await childOfMeterParent(parent);
      if (shardOf(child, DEFAULT_INDEX_SHARDS) !== shardOf(parent, DEFAULT_INDEX_SHARDS)) break;
      parent = runIdFor(e, round);
    }
  }
  await trigger(ns, e, "meter-parent", null, { runId: parent });
  await settle(e, (rows) => retained(rows) >= 2, "parent and child");
  if (child !== undefined) {
    const runs = new Set(meter.rows(e).filter((r) => r.role === "run").map((r) => meter.identity(r.obj)?.key));
    if (!runs.has(child)) {
      throw new Error(
        `triggerAndWait (cold): the child is not ${child}, the id the harness derived for it, so its index shard is not pinned. ` +
          "Update `childOfMeterParent` to derive it as the executor now does."
      );
    }
  }
}

export const scenarios: Record<string, () => Promise<Measurement[]>> = {
  "trivial run": () => coldWarm("trivial run", simpleRun("meter-trivial", null)),
  "5 steps": () => coldWarm("5 steps", simpleRun("meter-steps", { n: 5 })),
  "10 steps": () => coldWarm("10 steps", simpleRun("meter-steps", { n: 10 })),
  // One step, a one-second sleep on the run's own alarm, one more step.
  "wait.for sleep": () => coldWarm("wait.for sleep", simpleRun("meter-sleep", { ms: 1000 })),
  // Park on a token, then complete it the way the Worker's `wait.completeToken` does.
  "token wait": () => coldWarm("token wait", tokenWaitRun),
  // A parent that awaits one trivial child; parent and child are both role `run`.
  triggerAndWait: () => coldWarm("triggerAndWait", parentChildRun),
  // Two tags on the trigger, metadata set twice and one log line in the body.
  "tags + metadata": () => coldWarm("tags + metadata", simpleRun("meter-labels", null, { tags: ["team-a", "urgent"] })),
  // A dynamic schedule ticking every two seconds: cold is its first tick, warm its second.
  "schedule tick": () => scheduleTicks(),
  // A caller's idempotency key and a concurrency key on the trigger.
  "keyed run": () =>
    coldWarm("keyed run", (e, ns, round) =>
      simpleRun("meter-trivial", null, { idempotencyKey: `order-${round}`, concurrencyKey: "tenant-1" })(e, ns, round)
    ),
  // Delayed half a second: it waits on the queue, and the queue's alarm admits it.
  "delayed run": () => coldWarm("delayed run", simpleRun("meter-trivial", null, { delay: 500 })),
  // A queue with a rate limit: each admission spends a token from the window.
  "rate-limited queue": () =>
    coldWarm("rate-limited queue", async (e, ns, round) => {
      if (round === 0) {
        await stub<{ configureQueue(a: unknown): Promise<void> }>(ns, queueDOName(e, "meter-trivial")).configureQueue({
          env: e,
          queue: "meter-trivial",
          config: { rateLimit: { max: 100, per: 60_000 } },
        });
      }
      await simpleRun("meter-trivial", null)(e, ns, round);
    }),
  // Two runs enqueued together on a queue with one slot: neither starts as
  // it is stored. The dispatch admits the first, and the second waits for
  // its slot until the first finishes.
  "waits for a slot": () =>
    coldWarm("waits for a slot", async (e, ns, round) => {
      const q = stub<{ configureQueue(a: unknown): Promise<void>; enqueueMany(a: unknown): Promise<unknown> }>(
        ns,
        queueDOName(e, "meter-trivial")
      );
      if (round === 0) await q.configureQueue({ env: e, queue: "meter-trivial", config: { concurrency: 1 } });
      await q.enqueueMany({
        env: e,
        queue: "meter-trivial",
        items: [runIdFor(e, round), newRunId()].map((runId) => ({
          taskId: "meter-trivial",
          payload: superjson.stringify(null),
          runId,
        })),
      });
      await settle(e, (rows) => retained(rows) >= 2, "two runs on one slot");
    }),
  // Triggered while the queue is paused, then the queue is resumed.
  "paused queue": () =>
    coldWarm("paused queue", async (e, ns, round) => {
      const q = stub<{
        configureQueue(a: unknown): Promise<void>;
        pauseQueue(): Promise<unknown>;
        resumeQueue(): Promise<unknown>;
      }>(ns, queueDOName(e, "meter-trivial"));
      // A pause names no environment, so the shard is made by a call that
      // does, like the scenario's other objects.
      if (round === 0) await q.configureQueue({ env: e, queue: "meter-trivial", config: {} });
      await q.pauseQueue();
      await trigger(ns, e, "meter-trivial", null, { runId: runIdFor(e, round) });
      await q.resumeQueue();
      await settle(e, (rows) => retained(rows) >= 1, "paused run");
    }),
  // A parent that awaits a batch of three trivial children.
  batch: () =>
    coldWarm("batch", async (e, ns, round) => {
      await trigger(ns, e, "meter-batch", null, { runId: runIdFor(e, round) });
      await settle(e, (rows) => retained(rows) >= 4, "batch parent and children", 500);
    }),
  // A bulk replay of one finished run: the action, and the run it makes.
  "bulk replay": () =>
    coldWarm("bulk replay", async (e, ns, round) => {
      const source = runIdFor(e, round);
      if (round === 0) {
        await trigger(ns, e, "meter-trivial", null, { runId: source });
        await settle(e, (rows) => retained(rows) >= 1, "bulk source run");
        meter.reset();
      }
      const bulkId = newBulkId();
      await stub<{ createBulk(a: unknown): Promise<unknown> }>(ns, bulkDOName(e, bulkId)).createBulk({
        env: e,
        bulkId,
        kind: "replay",
        runIds: [bulkSource.get(e) ?? source],
      });
      if (round === 0) bulkSource.set(e, source);
      await settle(e, (rows) => retained(rows) >= 1, "bulk replay run", 500);
    }),
};

/**
 * Runs on a queue that is busy: other runs are executing on the lane, so
 * the lane has a record and, in the backlog scenarios, the run waits in line
 * before it starts. A warm queue shard and index shards are made first,
 * uncounted. Each prices the runs in `priced` (see `pricePerRun`); the
 * holders that keep the lane busy are counted in the window but not priced.
 *
 * - behind a backlog: a queue with two slots, both held by runs that hold
 *   until the test lets go; ten trivial runs are triggered one at a time
 *   behind them, then the holders let go and the backlog drains through the
 *   two slots.
 * - the same on a keyed lane, every run with one concurrency key.
 * - many keyed lanes, as tenants make them: 200 keys on a queue with one
 *   slot a lane, each held, and two trivial runs waiting in each.
 * - mixed lanes: the default lane and four keyed ones on one shard, each
 *   with its two slots held and four trivial runs waiting.
 * - sleeping, overlapped: a run holds a slot on the default lane while five
 *   runs that sleep for a second are triggered together, so each executes
 *   alongside others when it starts, wakes and finishes.
 */
export const busyScenarios: Record<string, () => Promise<Measurement>> = {
  "busy: behind a backlog": () => behindBacklog("busy backlog", { lanes: [{}], concurrency: 2, priced: 10 }),
  "busy: keyed, behind a backlog": () =>
    behindBacklog("busy keyed", { lanes: [{ concurrencyKey: "tenant-1" }], concurrency: 2, priced: 10 }),
  "busy: many keyed lanes": () =>
    behindBacklog("busy lanes", {
      lanes: Array.from({ length: 200 }, (_, i) => ({ concurrencyKey: `tenant-${i}` })),
      concurrency: 1,
      priced: 2,
    }),
  "busy: mixed lanes": () =>
    behindBacklog("busy mixed", {
      lanes: [{}, ...Array.from({ length: 4 }, (_, i) => ({ concurrencyKey: `tenant-${i}` }))],
      concurrency: 2,
      priced: 4,
    }),
  "busy: sleeping, overlapped": () => sleepingOverlapped(),
};

/** Run `f` over `xs`, `n` at a time. */
async function batched<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < xs.length; i += n) out.push(...(await Promise.all(xs.slice(i, i + n).map(f))));
  return out;
}

/** Make the queue shard of `task` and every index shard, uncounted. */
async function warmBusy(e: string, ns: Ns, extra: Record<string, unknown>): Promise<void> {
  meter.reset();
  await trigger(ns, e, "meter-busy", null, extra);
  await settle(e, (rows) => retained(rows) >= 1, "busy warm-up");
  await warmIndexShards(e, ns);
}

/** Start `n` runs that hold their slots under `gate`, and wait until they all hold. */
async function hold(e: string, ns: Ns, gate: string, n: number, extra: Record<string, unknown>): Promise<RunId[]> {
  const ids: RunId[] = [];
  for (let i = 0; i < n; i++) ids.push(await trigger(ns, e, "meter-busy", { hold: gate }, extra));
  const deadline = Date.now() + 30_000;
  while ((meterHolds.get(gate)?.length ?? 0) < n) {
    if (Date.now() > deadline) throw new Error(`meter: the holders of ${gate} did not start`);
    await sleep(10);
  }
  return ids;
}

function letGo(gate: string): void {
  for (const resolve of meterHolds.get(gate) ?? []) resolve();
  meterHolds.delete(gate);
}

/**
 * Each of `lanes` (the trigger options that put a run in it) filled to the
 * queue's `concurrency` by runs that hold their slots, then `priced` trivial
 * runs triggered into each, a lane at a time round after round, which wait
 * behind the holders; then the holders let go and the backlog drains.
 */
async function behindBacklog(
  tag: string,
  opts: { lanes: Array<Record<string, unknown>>; concurrency: number; priced: number }
): Promise<Measurement> {
  const ns = env.RUNMILL_METER;
  const e = freshEnv(tag);
  await stub<{ configureQueue(a: unknown): Promise<void> }>(ns, queueDOName(e, "meter-busy")).configureQueue({
    env: e,
    queue: "meter-busy",
    config: { concurrency: opts.concurrency },
  });
  await warmBusy(e, ns, opts.lanes[0]!);
  const gate = `${e}-holders`;
  meter.reset();
  const holders = opts.lanes.flatMap((lane) => Array.from({ length: opts.concurrency }, () => lane));
  await batched(holders, 25, (lane) => trigger(ns, e, "meter-busy", { hold: gate }, lane));
  const deadline = Date.now() + 60_000;
  while ((meterHolds.get(gate)?.length ?? 0) < holders.length) {
    if (Date.now() > deadline) throw new Error(`meter: the holders of ${gate} did not start`);
    await sleep(10);
  }
  const rounds = Array.from({ length: opts.priced }, () => opts.lanes).flat();
  const priced =
    opts.lanes.length === 1
      ? await batched(rounds, 1, (lane) => trigger(ns, e, "meter-busy", null, lane))
      : await batched(rounds, 25, (lane) => trigger(ns, e, "meter-busy", null, lane));
  letGo(gate);
  const total = priced.length + holders.length;
  await settle(e, (rows) => retained(rows) >= total, `${tag} drain`, 300, 30_000 + total * 100);
  await fireQueueAlarms(e, ns);
  const rows = meter.rows(e);
  return { scenario: tag, temp: "busy", rows, priced, probes: await probeAll(ns, rows) };
}

async function sleepingOverlapped(): Promise<Measurement> {
  const ns = env.RUNMILL_METER;
  const e = freshEnv("busy sleep");
  await warmBusy(e, ns, {});
  const gate = `${e}-holder`;
  meter.reset();
  await hold(e, ns, gate, 1, {});
  const sleepers = await Promise.all(
    Array.from({ length: 5 }, () => trigger(ns, e, "meter-sleep", { ms: 1000 }, { queue: "meter-busy" }))
  );
  await settle(e, (rows) => retained(rows) >= sleepers.length, "sleepers");
  letGo(gate);
  await settle(e, (rows) => retained(rows) >= sleepers.length + 1, "holder");
  await fireQueueAlarms(e, ns);
  const rows = meter.rows(e);
  return { scenario: "busy sleep", temp: "busy", rows, priced: sleepers, probes: await probeAll(ns, rows) };
}

/**
 * Rows a busy measurement's priced runs cost each, by role: the rows of
 * statements that name one of them (its item, its index row, its own run
 * object), plus their share of the rows that name no run in the window (the
 * depth sample, the shard's own bookkeeping), shared out by run. Setting an
 * alarm is left out unless `alarms` says to count each as a row, as the
 * meter's other totals do: Cloudflare billed no row for one on 13 December
 * 2026, and when a shard re-arms depends on timing the price should not.
 */
export function pricePerRun(m: Measurement, alarms = false): Map<string, number> {
  const priced = new Set<string>(m.priced ?? []);
  const all = new Set<string>();
  const ownerOf = (r: MeterRow): string | undefined => {
    if (r.role === "run") return r.key;
    for (const b of r.bindings ?? []) if (typeof b === "string" && /^run_/.test(b)) return b;
    return undefined;
  };
  for (const r of m.rows) {
    const o = ownerOf(r);
    if (o !== undefined) all.add(o);
  }
  const own = new Map<string, number>();
  const shared = new Map<string, number>();
  for (const r of m.rows) {
    if (r.written === 0 || (!alarms && r.kind === "setAlarm")) continue;
    const o = ownerOf(r);
    const into = o === undefined ? shared : priced.has(o) ? own : undefined;
    if (into) into.set(r.role, (into.get(r.role) ?? 0) + r.written);
  }
  const out = new Map<string, number>();
  const n = priced.size;
  for (const role of new Set([...own.keys(), ...shared.keys()])) {
    const price = ((own.get(role) ?? 0) + ((shared.get(role) ?? 0) * n) / Math.max(all.size, n)) / n;
    out.set(role, Math.round(price * 100) / 100);
  }
  return out;
}

/** Rows a measurement wrote to `queue_depth`, the depth sample. */
export const depthRows = (m: Measurement): number => total(m.rows, (r) => r.table === "queue_depth").written;

/** The run the bulk replay scenario replays, made in its cold round. */
const bulkSource = new Map<string, RunId>();

/**
 * A bulk cancel of `n` run ids nothing started, counted from its creation
 * until it has completed. A cancel of such an id plants a record on a run
 * object of its own, so the action's own writes are the same whatever the
 * targets were, and no run has to be made first.
 */
export async function bulkCancelOf(n: number, ns: Ns = env.RUNMILL_METER): Promise<MeterRow[]> {
  const e = freshEnv("bulkact");
  const bulkId = newBulkId();
  const bulk = () =>
    stub<{ createBulk(a: unknown): Promise<unknown>; bulkRecord(a: unknown): Promise<{ status: string } | undefined> }>(
      ns,
      bulkDOName(e, bulkId)
    );
  meter.reset();
  await bulk().createBulk({ env: e, bulkId, kind: "cancel", runIds: Array.from({ length: n }, () => newRunId()) });
  const deadline = Date.now() + 60_000;
  while ((await bulk().bulkRecord({ env: e, bulkId }))?.status !== "completed") {
    if (Date.now() > deadline) throw new Error("meter: bulk cancel did not complete");
    await sleep(25);
  }
  await settle(e, () => true, "bulk cancel");
  return meter.rows(e);
}

/**
 * The ticks of a bulk cancel of `n` ids, counted from its first tick until
 * it has completed, with every cancel answered without reaching a run object
 * (chaos `unreached`) so thousands of targets cost no objects. The rows each
 * tick reads on the action's own object are what this is for; the outcomes
 * themselves are all `failed`, which reads the same as any other.
 */
export async function bulkTicksOf(n: number, ns: Ns = env.RUNMILL_METER): Promise<MeterRow[]> {
  const e = freshEnv("bulkread");
  const bulkId = newBulkId();
  const bulk = () =>
    stub<{ createBulk(a: unknown): Promise<unknown>; bulkRecord(a: unknown): Promise<{ status: string } | undefined> }>(
      ns,
      bulkDOName(e, bulkId)
    );
  setChaosInjector(e, { seed: 1, rate: 1, modes: ["unreached"], roles: ["run"], methods: ["cancel"] });
  try {
    await bulk().createBulk({ env: e, bulkId, kind: "cancel", runIds: Array.from({ length: n }, () => newRunId()) });
    meter.reset();
    const deadline = Date.now() + 120_000;
    while ((await bulk().bulkRecord({ env: e, bulkId }))?.status !== "completed") {
      if (Date.now() > deadline) throw new Error("meter: bulk ticks did not complete");
      await sleep(50);
    }
  } finally {
    setChaosInjector(e, undefined);
  }
  return meter.rows(e);
}

/**
 * A dynamic schedule's ticks, counted one at a time. The configure call is
 * counted with the cold tick (the schedule object is created there).
 */
export async function scheduleTicks(ns: Ns = env.RUNMILL_METER): Promise<Measurement[]> {
  const e = freshEnv("sched");
  const s = stub<{
    configureSchedule(a: Record<string, unknown>): Promise<unknown>;
    deleteSchedule(): Promise<boolean>;
  }>(ns, scheduleDOName(e, "meter-trivial::nightly"));
  const out: Measurement[] = [];
  meter.reset();
  await s.configureSchedule({
    env: e,
    key: "meter-trivial::nightly",
    taskId: "meter-trivial",
    queue: "meter-trivial",
    everyMs: 2_000,
    payloadJson: superjson.stringify(null),
    id: "nightly",
    externalId: "owner-1",
  });
  await settle(e, () => true, "schedule configure");
  const configured = meter.rows(e);
  const configuredCounts = { entries: meter.entryRows(e), calls: meter.callRows(e) };
  for (const temp of ["cold", "warm"] as const) {
    if (temp === "warm") await warmIndexShards(e, ns);
    meter.reset();
    // A whole tick: a run whose first write and retention are both in this
    // window. A run object's first write is its run record (see `RUN_KEY`).
    const whole = (rows: MeterRow[]) => {
      const born = new Set(
        rows.filter((r) => r.role === "run" && r.kind === "put" && r.table === "run" && r.before === undefined).map((r) => r.obj)
      );
      return rows.some((r) => setsPruneAt(r) && born.has(r.obj));
    };
    await settle(e, whole, `schedule ${temp} tick`, 300);
    await fireQueueAlarms(e, ns);
    const rows = meter.rows(e);
    const counted = { entries: meter.entryRows(e), calls: meter.callRows(e) };
    out.push({ scenario: "schedule tick", temp, rows, ...counted, probes: await probeAll(ns, [...configured, ...rows]) });
  }
  await s.deleteSchedule();
  // Configure costs are reported as their own measurement.
  out.unshift({ scenario: "schedule configure", temp: "cold", rows: configured, ...configuredCounts, probes: new Map() });
  return out;
}

/**
 * A 5-step run on one-second retention with an archive bucket: the run, then
 * its prune, counted apart. Cold prunes the only run on its index shard;
 * warm prunes a second run on the same shard.
 */
/**
 * A run of `n` steps that sleeps and wakes, counted from its wake on: the
 * rows the run object reads and writes from the alarm that ends the sleep
 * to the end of the run.
 */
export async function wakeOfSteps(n: number, ns: Ns = env.RUNMILL_METER): Promise<MeterRow[]> {
  const e = freshEnv(`wake${n}`);
  meter.reset();
  const runId = runIdFor(e, 0);
  await trigger(ns, e, "meter-steps-sleep", { n, ms: 500 }, { runId });
  await settle(e, (rows) => rows.some((r) => r.role === "run" && r.mark === "park" && r.kind === "setAlarm"), "park");
  // A parked run's instance is usually gone by its wake: start a fresh one.
  await runInDurableObject(ns.get(ns.idFromName(runDOName(e, runId))), async (_i, state) => {
    try {
      state.abort("evicted while parked");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
  const parkedAt = meter.rows(e).length;
  await settle(e, (rows) => retained(rows) >= 1, "wake");
  return meter.rows(e).slice(parkedAt).filter((r) => r.role === "run");
}

/**
 * A run of `n` steps in an app, which runs it over a pass connection: the
 * rows its run object writes.
 */
export async function appSteps(n: number, ns: Ns = env.RUNMILL_APPS_METER): Promise<MeterRow[]> {
  const e = freshEnv(`app${n}`);
  appControl.mode = "normal";
  appControl.ns = ns;
  const manifest: AppManifest = {
    version: 1,
    app: "meter",
    url: "https://meter.test/api/runmill",
    deploymentId: "dpl_meter",
    tasks: [{ id: "app-n-steps", kind: "task", queue: "app-n-steps", hasSchema: false }],
    queues: {},
  };
  await stub<{ registerApp(a: unknown): Promise<unknown> }>(ns, appsDOName(e)).registerApp({
    env: e,
    manifest,
    bypass: "byp",
  });
  meter.reset();
  const runId = runIdFor(e, 0);
  try {
    await trigger(ns, e, "app-n-steps", { n }, { runId });
    await settle(e, (rows) => retained(rows) >= 1, "app run");
    return meter.rows(e).filter((r) => r.role === "run" && r.key === runId);
  } finally {
    await endAppRun(ns, e, runId);
  }
}

/**
 * Cancel an app scenario's run if it has not settled, and put the fake app
 * back as it was. A scenario that throws (Vitest retries a failed test on
 * CI) would otherwise leave a run that dispatches passes into every later
 * file of the shard, and from the next file on the fake app is a fresh
 * module that serves no one, so every pass fails and the run never ends.
 */
async function endAppRun(ns: Ns, e: string, runId: RunId): Promise<void> {
  appControl.residentMs = 5_000;
  await stub<{ cancel(): Promise<unknown> }>(ns, runDOName(e, runId))
    .cancel()
    .catch((err) => console.warn(`meter: could not cancel ${runId}`, err));
}

/**
 * A run parked on a directory token whose wait then ends without it: timed
 * out, or the run canceled. The rows the run's own object writes, from the
 * start to its retention alarm.
 */
export async function tokenWaitEnds(how: "timeout" | "cancel", ns: Ns = env.RUNMILL_METER): Promise<MeterRow[]> {
  const e = freshEnv(`tokenend${how}`);
  meter.reset();
  const runId = runIdFor(e, 0);
  type RunStub = {
    start(a: unknown): Promise<{ status: string }>;
    cancel(): Promise<unknown>;
    advanceClock(ms: number): Promise<void>;
  };
  const run = stub<RunStub>(ns, runDOName(e, runId));
  const parked = await run.start({
    env: e,
    runId,
    taskId: "gate-timeout",
    payload: superjson.stringify({ token: `end-${e}`, timeout: "1h" }),
  });
  if (parked.status !== "waiting") throw new Error(`meter: the run did not park (${parked.status})`);
  if (how === "timeout") await run.advanceClock(2 * 3_600_000);
  else await run.cancel();
  await settle(e, (rows) => retained(rows) >= 1, `token wait ${how}`);
  return meter.rows(e).filter((r) => r.role === "run" && r.key === runId);
}

/**
 * An app pass that stays resident in a wait on a directory token, which is
 * then completed: the rows the run's own object writes.
 */
export async function appResidentTokenWait(ns: Ns = env.RUNMILL_APPS_METER): Promise<MeterRow[]> {
  const e = freshEnv("apptoken");
  appControl.mode = "normal";
  appControl.ns = ns;
  // Half the default ten-second lease: a pass that left its wait unwoken
  // would park well inside its lease, not race the lease watchdog.
  appControl.residentMs = 5_000;
  const manifest: AppManifest = {
    version: 1,
    app: "meter",
    url: "https://meter.test/api/runmill",
    deploymentId: "dpl_meter",
    tasks: [{ id: "app-gate-hold", kind: "task", queue: "app-gate-hold", hasSchema: false }],
    queues: {},
  };
  await stub<{ registerApp(a: unknown): Promise<unknown> }>(ns, appsDOName(e)).registerApp({
    env: e,
    manifest,
    bypass: "byp",
  });
  meter.reset();
  const runId = runIdFor(e, 0);
  const token = `gate-${e}`;
  const runRows = () => meter.rows(e).filter((r) => r.role === "run" && r.key === runId);
  try {
    await trigger(ns, e, "app-gate-hold", { token }, { runId });
    // The pass is resident once the run reads as waiting. Its session writes
    // every quarter second while it waits, so this does not wait for the
    // meter to go quiet: that came only once the wait gave up and parked,
    // and the token then woke a second pass, not the resident one.
    await settle(e, () => runRows().some((r) => r.table === "run" && r.after?.status === "waiting"), "app wait", 0);
    const tokenStub = stub<{ completeTokenById(a: unknown): Promise<boolean> }>(ns, tokenDOName(e, token));
    await tokenStub.completeTokenById({ env: e, key: token, resultJson: superjson.stringify({ ok: true }) });
    await settle(e, (rows) => retained(rows) >= 1, "app token run");
    return runRows();
  } finally {
    await endAppRun(ns, e, runId);
  }
}

/**
 * A parent that awaits `n` trivial children one after another: the rows its
 * own object writes, children's objects left out.
 */
export async function sequentialChildren(n: number, ns: Ns = env.RUNMILL_METER): Promise<MeterRow[]> {
  const e = freshEnv(`children${n}`);
  meter.reset();
  const runId = runIdFor(e, 0);
  await trigger(ns, e, "meter-children", { n }, { runId });
  await settle(e, (rows) => retained(rows) >= n + 1, "parent and children");
  return meter.rows(e).filter((r) => r.role === "run" && r.key === runId);
}

export async function pruneScenario(): Promise<Measurement[]> {
  const ns = env.RUNMILL_METER_PRUNE;
  const e = freshEnv("prune");
  const out: Measurement[] = [];
  for (const [round, temp] of (["cold", "warm"] as const).entries()) {
    meter.reset();
    const runId = runIdFor(e, round);
    const obj = ns.idFromName(runDOName(e, runId)).toString();
    await trigger(ns, e, "meter-steps", { n: 5 }, { runId });
    await settle(e, (rows) => retained(rows) >= 1, "prune run");
    await fireQueueAlarms(e, ns);
    const runRows = meter.rows(e);
    out.push({ scenario: "5 steps, 1s retention", temp, rows: runRows, probes: await probeAll(ns, runRows) });
    meter.reset();
    await settle(e, (rows) => rows.some((r) => r.obj === obj && r.kind === "deleteAll"), "prune");
    const pruneRows = meter.rows(e);
    out.push({ scenario: "prune of that run", temp, rows: pruneRows, probes: await probeAll(ns, pruneRows) });
  }
  return out;
}

// Phases

/**
 * The phase a write belongs to. Schema (with the format row, which carries
 * the object's identity) comes first because it is one-time per object. The
 * rest follows the entry point, the label from its arguments, and for the
 * run object the mark its task body set:
 *
 * - queue: `enqueue`/`enqueueMany` writes of the item, its idempotency key and
 *   the queue-directory join are "enqueue"; everything after them in that call
 *   (the lease, the depth sample, the alarm, lane checks) is "dispatch".
 * - run: writes before the body's first mark in `start` are "start"; a mark
 *   `step i` is the step's start, `step i done` its finish, `park` the park,
 *   `finish` the end of the body up to the duty list being committed, and
 *   everything after that commit in the same call is "duties". A pass that
 *   resumes a parked run is "resume" until its body sets a mark.
 */
export function phaseOf(r: MeterRow, dutyEntered: Set<number>): string {
  if (r.schema) return "schema";
  if (r.kind === "deleteAll" || r.entry === "deleteIndexRun" || r.entry === "deleteTagRun") return "retention";
  switch (r.role) {
    case "queue": {
      if (r.entry === "enqueue" || r.entry === "enqueueMany") {
        if (r.table === "idem" || (r.kind === "INSERT" && r.table === "queue_item") || r.metaKey === "queue_dir") {
          return "enqueue";
        }
        return "dispatch";
      }
      if (r.entry === "release") return "park";
      if (r.entry === "acquire" || r.entry === "renew") return "resume";
      if (r.entry === "finish") return "duties";
      if (r.entry === "alarm") return "queue alarm";
      return r.entry;
    }
    case "queuedir":
      return "enqueue";
    case "index":
    case "tag":
      return r.label === "running" || r.label === "waiting" || r.label === "pending" ? "start" : "duties";
    case "run": {
      if (dutyEntered.has(r.entryId)) return "duties";
      if (commitsDuties(r)) {
        // The commit of the list ends "finish"; later writes in this call are duties.
        dutyEntered.add(r.entryId);
        return "finish";
      }
      const m = r.mark;
      if (m === undefined) {
        if (r.entry === "start") return "start";
        if (r.entry === "alarm" && r.kind === "setAlarm") return "duties";
        return "resume";
      }
      const step = /^step (\d+)( done)?$/.exec(m);
      if (step) return `step ${step[2] ? "finish" : "start"}`;
      if (m === "park") return "park";
      if (m === "finish") return "finish";
      if (m === "after wait") return "resume";
      return m;
    }
    default:
      return r.entry;
  }
}

/** Phases of every row, in event order (the duty split depends on order). */
export function phases(rows: MeterRow[]): string[] {
  const entered = new Set<number>();
  return [...rows].sort((a, b) => a.seq - b.seq).map((r) => phaseOf(r, entered));
}

// Reports

export interface Totals {
  written: number;
  read: number;
  setAlarm: number;
}

export function total(rows: MeterRow[], keep: (r: MeterRow) => boolean = () => true): Totals {
  let written = 0;
  let read = 0;
  let setAlarm = 0;
  for (const r of rows) {
    if (!keep(r)) continue;
    written += r.written;
    read += r.read;
    if (r.kind === "setAlarm") setAlarm++;
  }
  return { written, read, setAlarm };
}

/** Rows written grouped by `key`, largest first, zero groups left out. */
export function groupWritten(rows: MeterRow[], key: (r: MeterRow, i: number) => string): Array<[string, number]> {
  const sums = new Map<string, number>();
  rows.forEach((r, i) => sums.set(key(r, i), (sums.get(key(r, i)) ?? 0) + r.written));
  return [...sums].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
}

/** Table label for a row: `_rm_meta` broken out by key, alarms by op. */
export function tableOf(r: MeterRow): string {
  if (r.table === "_rm_meta" && r.metaKey && !r.schema) return `_rm_meta[${r.metaKey}]`;
  if (r.kind === "DDL") return `DDL:${r.ddl?.split(" ")[0] ?? "?"}`;
  return r.table;
}

/** Role label: a run that is a child of another run in the scenario reads `run (child)`. */
export function roleLabels(m: Measurement): Map<string, string> {
  const labels = new Map<string, string>();
  const parents = new Set(m.rows.filter((r) => r.role === "run" && r.table === "run_child" && r.kind === "INSERT" && r.written > 0).map((r) => r.obj));
  const known = new Map(m.rows.map((r) => [r.obj, r.role]));
  for (const [obj, p] of m.probes) {
    let label = p.role ?? known.get(obj) ?? "?";
    if (label === "run" && m.scenario === "triggerAndWait") label = parents.has(obj) ? "run (parent)" : "run (child)";
    labels.set(obj, label);
  }
  for (const r of m.rows) if (!labels.has(r.obj)) labels.set(r.obj, r.role);
  return labels;
}

function pad(s: string | number, n: number, right = false): string {
  const t = String(s);
  return right ? t.padStart(n) : t.padEnd(n);
}

/** The full breakdown of one measurement, as text. */
export function formatMeasurement(m: Measurement): string {
  const ph = phases(m.rows);
  const sorted = [...m.rows].sort((a, b) => a.seq - b.seq);
  const roles = roleLabels(m);
  const t = total(m.rows);
  const out: string[] = [];
  out.push(`### ${m.scenario} (${m.temp}): ${t.written} rows written (${t.setAlarm} setAlarm), ${t.read} rows read`);
  // By role, then phase.
  const byRole = new Map<string, MeterRow[]>();
  sorted.forEach((r) => {
    const k = roles.get(r.obj) ?? r.role;
    byRole.set(k, [...(byRole.get(k) ?? []), r]);
  });
  out.push(`role           written  setAlarm  db bytes  phases`);
  for (const [role, rs] of [...byRole].sort((a, b) => total(b[1]).written - total(a[1]).written)) {
    const tt = total(rs);
    const objs = new Set(rs.map((r) => r.obj));
    const size = [...objs].reduce((n, o) => n + (m.probes.get(o)?.size ?? 0), 0);
    const byPhase = groupWritten(rs, (r) => ph[sorted.indexOf(r)]!)
      .map(([p, n]) => `${p} ${n}`)
      .join(", ");
    out.push(`${pad(role, 14)} ${pad(tt.written, 7, true)}  ${pad(tt.setAlarm, 8, true)}  ${pad(size, 8, true)}  ${byPhase}`);
  }
  // By phase, then table.
  out.push(`phase / table (rows written)`);
  const byPhase = new Map<string, MeterRow[]>();
  sorted.forEach((r, i) => byPhase.set(ph[i]!, [...(byPhase.get(ph[i]!) ?? []), r]));
  for (const [p, rs] of byPhase) {
    const tt = total(rs);
    if (tt.written === 0) continue;
    const tables = groupWritten(rs, (r) => `${roles.get(r.obj) ?? r.role}:${tableOf(r)}`)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ");
    out.push(`  ${pad(p, 12)} ${pad(tt.written, 4, true)}  ${tables}`);
  }
  const wiped = sorted.filter((r) => r.kind === "deleteAll");
  for (const r of wiped) {
    out.push(`  deleteAll on ${roles.get(r.obj) ?? r.role}: dropped ${r.dropped} rows (table rows plus index entries, an upper bound), not seen by any cursor`);
  }
  const now = Date.now();
  const alarms = [...m.probes].filter(([, p]) => p.alarm !== null);
  if (alarms.length) {
    out.push(
      `  alarms left: ` +
        alarms.map(([o, p]) => `${roles.get(o)} in ${fmtMs(p.alarm! - now)}`).join(", ")
    );
  }
  return out.join("\n");
}

function fmtMs(ms: number): string {
  if (Math.abs(ms) < 120_000) return `${Math.round(ms / 1000)}s`;
  if (Math.abs(ms) < 7_200_000) return `${Math.round(ms / 60_000)}m`;
  if (Math.abs(ms) < 172_800_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}

/** One line per measurement: totals by role. */
export function formatSummary(ms: Measurement[]): string {
  const roleOrder = ["run", "run (parent)", "run (child)", "queue", "index", "tag", "token", "tokendir", "queuedir", "schedule"];
  const out = [
    `scenario                      temp  total  setAlarm  schema+identity  ` + roleOrder.map((r) => pad(r, 12, true)).join(" ") + "  other",
  ];
  for (const m of ms) {
    const roles = roleLabels(m);
    const t = total(m.rows);
    const ph = phases(m.rows);
    const sorted = [...m.rows].sort((a, b) => a.seq - b.seq);
    const once = total(sorted.filter((_, i) => ph[i] === "schema")).written;
    const byRole = new Map<string, number>();
    for (const r of m.rows) {
      const k = roles.get(r.obj) ?? r.role;
      byRole.set(k, (byRole.get(k) ?? 0) + r.written);
    }
    const other = [...byRole].filter(([k]) => !roleOrder.includes(k)).map(([k, n]) => `${k} ${n}`).join(", ");
    out.push(
      `${pad(m.scenario, 29)} ${pad(m.temp, 4)} ${pad(t.written, 6, true)}  ${pad(t.setAlarm, 8, true)}  ${pad(once, 15, true)}  ` +
        roleOrder.map((r) => pad(byRole.get(r) ?? "", 12, true)).join(" ") +
        `  ${other}`
    );
  }
  return out.join("\n");
}

// Schema layouts, priced by replay

export interface SchemaEntry {
  type: string;
  name: string;
  tbl: string;
  sql: string;
}

/** The schema an object holds, as CREATE statements in creation order. */
export async function schemaOf(obj: string, ns: Ns = env.RUNMILL_METER): Promise<SchemaEntry[]> {
  const s = ns.get(ns.idFromString(obj)) as unknown as { __meterSchema(): Promise<SchemaEntry[]> };
  return (await s.__meterSchema()).filter((e) => !e.name.startsWith("_cf_") && e.name !== "sqlite_sequence");
}

/** Tables each role reads or writes outside schema creation, over all measurements. */
export function tablesByRole(ms: Measurement[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const m of ms) {
    for (const r of m.rows) {
      if (r.schema || r.kind === "DDL" || r.table.startsWith("(") || r.table === "sqlite_master") continue;
      let set = out.get(r.role);
      if (!set) out.set(r.role, (set = new Set(["_rm_meta"])));
      set.add(r.table);
      // The lane triggers write `queue_lane` inside queue_item statements.
      if (r.table === "queue_item") set.add("queue_lane");
    }
  }
  return out;
}

/** Keep only the tables in `tables`, with their indexes and triggers. */
export const onlyTables = (schema: SchemaEntry[], tables: Set<string>) => schema.filter((e) => tables.has(e.tbl));

/**
 * Tables keyed by text or by several columns become WITHOUT ROWID, so a row
 * is one b-tree entry instead of a row plus its primary-key index entry; and
 * AUTOINCREMENT goes, which writes `sqlite_sequence` on every insert. Left
 * alone: `kept_completion`, whose reads order by rowid.
 */
export function withoutRowid(schema: SchemaEntry[]): SchemaEntry[] {
  return schema.map((e) => {
    if (e.type !== "table") return e;
    let sql = e.sql.replace(/\s+AUTOINCREMENT/gi, "");
    const keyed = /\b\w+ TEXT (NOT NULL )?PRIMARY KEY/i.test(sql) || /PRIMARY KEY \(/i.test(sql);
    if (keyed && e.name !== "kept_completion" && !/WITHOUT ROWID/i.test(sql)) sql = sql.replace(/\)\s*$/, ") WITHOUT ROWID");
    return { ...e, sql };
  });
}

/** Drop the named indexes (all non-unique ones with `"*"`). */
export function dropIndexes(schema: SchemaEntry[], names: string[] | "*"): SchemaEntry[] {
  const kept = schema.filter(
    (e) => e.type !== "index" || (names === "*" ? /CREATE UNIQUE/i.test(e.sql) : !names.includes(e.name))
  );
  // A trigger that names a dropped index (`INDEXED BY`) reads the table
  // without it instead.
  const dropped = new Set(schema.filter((e) => e.type === "index" && !kept.includes(e)).map((e) => e.name));
  return kept.map((e) =>
    e.type !== "trigger"
      ? e
      : { ...e, sql: e.sql.replace(/\s+INDEXED BY\s+(\w+)/g, (m, name: string) => (dropped.has(name) ? "" : m)) }
  );
}

/** Secondary indexes in a schema (the ones written in a CREATE INDEX). */
export const indexNames = (schema: SchemaEntry[]) => schema.filter((e) => e.type === "index").map((e) => e.name);

export interface ReplayResult {
  ddl: number;
  dml: number;
  size: number;
  errors: string[];
  /** Rows written by table (`_rm_meta` by key), for the replayed writes. */
  byTable: Array<[string, number]>;
}

const writesOf = (rows: MeterRow[], obj: string) =>
  [...rows]
    .sort((a, b) => a.seq - b.seq)
    .filter((r) => r.obj === obj && !r.schema && (r.kind === "INSERT" || r.kind === "UPDATE" || r.kind === "DELETE"));
const dmlOf = (rows: MeterRow[], obj: string) => writesOf(rows, obj).map((r) => ({ sql: r.sql, bindings: r.bindings ?? [] }));

let replaySeq = 0;

/**
 * Create `schema` on a fresh object, replay `before`'s writes to `obj`
 * uncounted, then `rows`' writes to `obj` counted: what those writes would
 * have cost under that schema.
 */
export async function replay(
  schema: SchemaEntry[],
  obj: string,
  rows: MeterRow[],
  before: MeterRow[] = []
): Promise<ReplayResult> {
  const ns = env.RUNMILL_METER;
  const s = ns.get(ns.idFromName(`meter-replay-${++replaySeq}`)) as unknown as {
    __meterReplay(a: unknown): Promise<{ ddl: number[]; dml: number[]; errors: string[]; size: number }>;
  };
  const r = await s.__meterReplay({ schema: schema.map((e) => e.sql), prefill: dmlOf(before, obj), dml: dmlOf(rows, obj) });
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const counted = writesOf(rows, obj);
  const byTable = groupWritten(
    counted.map((row, i) => ({ ...row, written: r.dml[i] ?? 0 })),
    (row) => tableOf(row)
  );
  return { ddl: sum(r.ddl), dml: sum(r.dml), size: r.size, errors: r.errors, byTable };
}
