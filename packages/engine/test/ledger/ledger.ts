/**
 * Cost ledger: what one run of each scenario costs, in Cloudflare's billing
 * units, on every object it touches, by object role.
 *
 * The counts come from the write meter (`../meter.ts`): rows written and read
 * from each SQL cursor and key-value operation, Durable Object requests from
 * each entry into an object (an RPC call or an alarm), and the calls objects
 * make to one another. The scenarios are the meter's own
 * (`../meter-scenarios.ts`), run on the ledger's engine (`worker.ts`), plus a
 * batch of 100 children and runs on a queue shard that holds a backlog.
 *
 * Two units are kept apart from rows written because they are paced by the
 * clock, not by runs, and so differ between two runs of the same code: the
 * queue's depth sample (`queue_depth`, a row per minute a queue is active),
 * and setting an alarm, which Cloudflare bills no row for (measured on 13
 * December 2026). Both are reported; neither is in `rowsWritten`.
 *
 * See README.md for how to run it and how to read it.
 */
import superjson from "superjson";
import { newRunId, queueDOName, type RunId } from "../../src/index";
import {
  dollars,
  PRICES,
  round,
  type BilledUnit,
  type Ledger,
  type RoleCost,
  type ScenarioCost,
} from "./report";
import { KV_KINDS, countingNamespace, meter, type CallRow, type EntryRow, type MeterRow } from "../meter";
import {
  coldWarm,
  fireQueueAlarms,
  freshEnv,
  parentChildRun,
  probeAll,
  retained,
  runIdFor,
  scheduleTicks,
  settle,
  simpleRun,
  sleep,
  stub,
  tokenWaitRun,
  trigger,
  warmIndexShards,
  type Measurement,
} from "../meter-scenarios";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_LEDGER: DurableObjectNamespace;
  }
}

type Ns = DurableObjectNamespace;

const emptyRole = (): RoleCost => ({
  objects: 0,
  rowsWritten: 0,
  depthRowsWritten: 0,
  rowsRead: 0,
  requests: 0,
  requestsByMethod: {},
  alarmsSet: 0,
  alarmsDeleted: 0,
  kvOps: 0,
  callsOut: 0,
  callsOutByTarget: {},
});

const bump = (o: Record<string, number>, k: string, n = 1) => (o[k] = (o[k] ?? 0) + n);

/** The ledger of one measurement, divided by the `units` it covered. */
export function costOf(m: Measurement, unit: string, units = 1): ScenarioCost {
  const rows: MeterRow[] = m.rows;
  const entries: EntryRow[] = m.entries ?? [];
  const calls: CallRow[] = m.calls ?? [];
  const byRole = new Map<string, RoleCost>();
  const objects = new Map<string, Set<string>>();
  const role = (name: string, obj?: string) => {
    let c = byRole.get(name);
    if (!c) byRole.set(name, (c = emptyRole()));
    if (obj !== undefined) {
      let set = objects.get(name);
      if (!set) objects.set(name, (set = new Set()));
      set.add(obj);
    }
    return c;
  };
  for (const r of rows) {
    const c = role(r.role, r.obj);
    if (r.kind === "setAlarm") c.alarmsSet++;
    else if (r.kind === "deleteAlarm") c.alarmsDeleted++;
    else if (r.table === "queue_depth") c.depthRowsWritten += r.written;
    else c.rowsWritten += r.written;
    c.rowsRead += r.read;
    if (KV_KINDS.has(r.kind)) c.kvOps++;
  }
  for (const e of entries) {
    const c = role(e.role, e.obj);
    c.requests++;
    bump(c.requestsByMethod, e.method);
  }
  for (const k of calls) {
    const c = role(k.fromRole, k.from);
    c.callsOut++;
    bump(c.callsOutByTarget, `${k.toRole}.${k.method}`);
  }
  const out: Record<string, RoleCost> = {};
  const total = { ...emptyRole(), workerRequests: 0 } as ScenarioCost["total"] & Partial<RoleCost>;
  for (const [name, c] of [...byRole].sort((a, b) => a[0].localeCompare(b[0]))) {
    c.objects = objects.get(name)?.size ?? 0;
    const scaled: RoleCost = {
      ...c,
      objects: c.objects,
      requestsByMethod: Object.fromEntries(
        Object.entries(c.requestsByMethod)
          .sort()
          .map(([k, n]) => [k, round(n / units)])
      ),
      callsOutByTarget: Object.fromEntries(
        Object.entries(c.callsOutByTarget)
          .sort()
          .map(([k, n]) => [k, round(n / units)])
      ),
    };
    for (const k of ["rowsWritten", "depthRowsWritten", "rowsRead", "requests", "alarmsSet", "alarmsDeleted", "kvOps", "callsOut"] as const) {
      scaled[k] = round(c[k] / units);
      total[k] = round((total[k] ?? 0) + c[k] / units);
    }
    total.objects += c.objects;
    out[name] = scaled;
  }
  // A call between two of the scenario's objects is also an entry into the
  // callee; what is left is the harness calling in, as a client's Worker would.
  const alarms = entries.filter((e) => e.method === "alarm").length;
  total.workerRequests = round((entries.length - alarms - calls.length) / units);
  delete (total as Partial<RoleCost>).requestsByMethod;
  delete (total as Partial<RoleCost>).callsOutByTarget;
  const cost: ScenarioCost = {
    scenario: m.scenario,
    temp: m.temp === "busy" ? "warm" : m.temp,
    unit,
    units,
    total,
    byRole: out,
    dollarsPerMillion: dollars(total),
  };
  return cost;
}

// Scenarios

/** The ledger's engine, its namespace teaching the meter the names of the ids the harness makes. */
export const ledgerNs = (env: { RUNMILL_LEDGER: Ns }): Ns => countingNamespace(env.RUNMILL_LEDGER);

/** A backlog scenario's name: no comma, as `--only` splits on them. */
export const backlogName = (backlog: number) =>
  `trivial run with ${backlog >= 1000 ? `${backlog / 1000}k` : backlog} pending`;

/** Pending items a backlog scenario seeds, per `enqueueMany` call. */
const SEED_CHUNK = 500;

/**
 * Trivial runs on a queue shard that already holds `backlog` pending items,
 * delayed by a month so none is dispatched while it is measured. The items go
 * in through `enqueueMany`, the engine's own enqueue path, uncounted; then
 * `runs` trivial runs are triggered one after another and counted.
 */
async function backlogRuns(ns: Ns, backlog: number, runs: number): Promise<Measurement> {
  const scenario = backlogName(backlog);
  const e = freshEnv(`backlog${backlog}`);
  const queue = "meter-trivial";
  await simpleRun(queue, null)(e, ns, 0);
  const q = stub<{ enqueueMany(a: unknown): Promise<unknown> }>(ns, queueDOName(e, queue));
  for (let done = 0; done < backlog; done += SEED_CHUNK) {
    const n = Math.min(SEED_CHUNK, backlog - done);
    await q.enqueueMany({
      env: e,
      queue,
      items: Array.from({ length: n }, () => ({
        taskId: queue,
        payload: superjson.stringify(null),
        runId: newRunId(),
        delay: 30 * 86_400_000,
      })),
    });
  }
  await warmIndexShards(e, ns);
  await fireQueueAlarms(e, ns);
  meter.reset();
  const ids: RunId[] = [];
  for (let i = 0; i < runs; i++) {
    ids.push(await trigger(ns, e, queue, null, { runId: runIdFor(e, 1) }));
    await settle(e, (rows) => retained(rows) >= i + 1, `${scenario} run ${i + 1}`);
  }
  await fireQueueAlarms(e, ns);
  const rows = meter.rows(e);
  return {
    scenario,
    temp: "warm",
    rows,
    entries: meter.entryRows(e),
    calls: meter.callRows(e),
    probes: await probeAll(ns, rows),
  };
}

/** Runs in the flood scenario, and triggers in flight at once. */
export const FLOOD = { runs: 200, inFlight: 32, concurrency: 200 };

/**
 * A flood of trivial runs, as the deployed benchmark makes one: `runs`
 * triggers with `inFlight` of them outstanding at a time, on a queue of
 * `concurrency` slots that a first run and every index shard have warmed.
 * Counted from the first trigger until every run has armed retention and the
 * queue's alarm has fired. Which runs wait in line and which start at once
 * depends on timing, so its figures move a little from one run to the next.
 */
async function floodRuns(ns: Ns): Promise<Measurement> {
  const e = freshEnv("flood");
  const queue = "ledger-flood";
  await stub<{ configureQueue(a: unknown): Promise<void> }>(ns, queueDOName(e, queue)).configureQueue({
    env: e,
    queue,
    config: { concurrency: FLOOD.concurrency },
  });
  await simpleRun("meter-trivial", null, { queue })(e, ns, 0);
  await warmIndexShards(e, ns);
  meter.reset();
  let next = 0;
  const worker = async () => {
    while (next < FLOOD.runs) {
      next++;
      await trigger(ns, e, "meter-trivial", null, { queue });
    }
  };
  await Promise.all(Array.from({ length: FLOOD.inFlight }, worker));
  await settle(e, (rows) => retained(rows) >= FLOOD.runs, "flood", 500, 60_000 + FLOOD.runs * 100);
  await fireQueueAlarms(e, ns);
  const rows = meter.rows(e);
  return {
    scenario: "flood",
    temp: "warm",
    rows,
    entries: meter.entryRows(e),
    calls: meter.callRows(e),
    probes: await probeAll(ns, rows),
  };
}

/** A parent awaiting a batch of `n` trivial children, cold then warm. */
const batchOf = (ns: Ns, n: number) =>
  coldWarm(
    `batchTriggerAndWait ${n}`,
    async (e, ns, round) => {
      await trigger(ns, e, "ledger-batch", { n }, { runId: runIdFor(e, round) });
      await settle(e, (rows) => retained(rows) >= n + 1, `batch of ${n}`, 500, 120_000);
    },
    ns
  );

export interface LedgerScenario {
  name: string;
  /** What one unit is, for the reader. */
  unit: string;
  /** Measurements of the scenario, each with the units it covers. */
  measure(ns: Ns): Promise<Array<{ m: Measurement; units: number }>>;
}

const one = (ms: Measurement[]) => ms.map((m) => ({ m, units: 1 }));

/** Runs counted per backlog scenario. */
export const BACKLOG_RUNS = 5;

export const LEDGER_SCENARIOS: LedgerScenario[] = [
  {
    name: "trivial run",
    unit: "run",
    measure: async (ns) => one(await coldWarm("trivial run", simpleRun("meter-trivial", null), ns)),
  },
  {
    name: "5 steps",
    unit: "run",
    measure: async (ns) => one(await coldWarm("5 steps", simpleRun("meter-steps", { n: 5 }), ns)),
  },
  {
    // The same run with `once` on every step: what storing each start costs.
    name: "5 once steps",
    unit: "run",
    measure: async (ns) => one(await coldWarm("5 once steps", simpleRun("meter-steps", { n: 5, once: true }), ns)),
  },
  {
    name: "token wait",
    unit: "run, its token completed",
    measure: async (ns) => one(await coldWarm("token wait", tokenWaitRun, ns)),
  },
  {
    name: "triggerAndWait",
    unit: "parent and its child",
    measure: async (ns) => one(await coldWarm("triggerAndWait", parentChildRun, ns)),
  },
  {
    name: "batchTriggerAndWait 100",
    unit: "parent and its 100 children",
    measure: async (ns) => one(await batchOf(ns, 100)),
  },
  {
    name: "schedule tick",
    unit: "tick and the run it starts",
    // The configure call is a one-time cost of the schedule, not a tick's.
    measure: async (ns) => one((await scheduleTicks(ns)).filter((m) => m.scenario === "schedule tick")),
  },
  ...[0, 1_000, 10_000].map(
    (backlog): LedgerScenario => ({
      name: backlogName(backlog),
      unit: "run",
      measure: async (ns) => [{ m: await backlogRuns(ns, backlog, BACKLOG_RUNS), units: BACKLOG_RUNS }],
    })
  ),
  {
    name: "flood",
    unit: "run",
    measure: async (ns) => [{ m: await floodRuns(ns), units: FLOOD.runs }],
  },
];

/** Longest a scenario takes, seeding included; it starts no later than this before a minute turns. */
const SCENARIO_WINDOW_MS = 25_000;
const MINUTE = 60_000;

/**
 * Wait, if need be, until a scenario that starts now ends inside the same
 * clock minute. A queue shard samples its depth into a bucket per minute
 * (`QUEUE_DEPTH_SAMPLE_MS`): the first dispatch in a new minute writes a row
 * and counts every waiting item afresh. Inside one minute, where the cold
 * round always opens the bucket and the warm round never does, two runs of
 * the same code read and write the same rows.
 */
async function startOfWindow(): Promise<number> {
  const left = MINUTE - (Date.now() % MINUTE);
  if (left < SCENARIO_WINDOW_MS) await sleep(left + 50);
  return Date.now();
}

/**
 * Measure the scenarios `only` names (all by default) into a ledger. With
 * `aligned` (the default), each scenario runs inside one clock minute (see
 * `startOfWindow`), so its depth rows and the counts a new bucket takes
 * repeat from run to run; without, it starts at once, which leaves rows
 * written and requests as they are and is quicker.
 */
export async function measureLedger(
  ns: Ns,
  opts: { only?: (name: string) => boolean; aligned?: boolean } = {}
): Promise<Ledger> {
  const out: ScenarioCost[] = [];
  const aligned = opts.aligned ?? true;
  for (const s of LEDGER_SCENARIOS) {
    if (opts.only && !opts.only(s.name)) continue;
    // A scenario that ran into the next minute anyway is measured again.
    for (let attempt = 1; ; attempt++) {
      const started = aligned ? await startOfWindow() : Date.now();
      const ms = await s.measure(ns);
      if (!aligned || Math.floor(started / MINUTE) === Math.floor(Date.now() / MINUTE)) {
        for (const { m, units } of ms) out.push(costOf({ ...m, scenario: s.name }, s.unit, units));
        break;
      }
      if (attempt === 3) throw new Error(`ledger: ${s.name} did not fit in a clock minute in three tries`);
    }
  }
  return { version: 1, generatedAt: new Date().toISOString(), prices: PRICES, scenarios: out };
}
