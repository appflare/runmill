/**
 * Call chains under the platform's subrequest depth limit.
 *
 * A backlog drains through nested calls: a run's `finish` reaches its queue,
 * the queue starts the next run from inside that call, and that run's pass
 * calls `finish` from inside the `start`. A parent awaiting its children one
 * at a time nests through each child's notify and its own next spawn, and a
 * parent awaiting a child that awaits its own nests on the way back up, one
 * wake inside the next. Cloudflare refuses a call past its depth limit, and a
 * refused `start` waited five seconds for the lost-dispatch rescue.
 *
 * Local workerd does not count depth, so this namespace emulates it
 * (`fixtures/depth.ts`) and refuses past sixteen. Each scenario drives one of
 * those chains far past the limit, under each of the emulation's three rules
 * for which request an object is charged with, once from a Worker request and
 * once from a head two calls deeper, the deepest head the engine starts a
 * chain from without counting it (the alert hub kicking a schedule, a cancel
 * releasing a slot, an app registration waking runs pinned to its version).
 *
 * Under `newest` and `revert` every scenario asserts that no call was
 * refused, no rescue logged and no dispatch failed. `arrival` is an upper
 * bound nobody has confirmed, so under it the scenarios assert only that
 * every run completes, and print what was refused. The chains a task body
 * makes through the SDK are in the SDK's suite (`dispatch-chain.test.ts`
 * there).
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueDOName, retryDOCall, runDOName, type QueueStats, type RunId, type RunSnapshot } from "../src/index";
import { at, depth, testNamespace, type DepthRule } from "./fixtures/depth";
import { meter } from "./meter";

/**
 * Which reading of the current request (see `depth.ts`) each pass uses, the
 * depth its chains start from, and how many runs its backlogs hold. The two
 * readings the suite holds to zero refusals run from both heads; the upper
 * bound runs once. The 200-run backlogs give the cost figures. Every pass
 * builds its objects in the one isolate the pool runs, which runs out of
 * SQLite memory if a file builds many thousands, so the rest stay smaller.
 */
const PASSES: Array<{ rule: DepthRule; head: number; runs: number; mixed: boolean }> = [
  { rule: "newest", head: 1, runs: 200, mixed: true },
  { rule: "newest", head: 3, runs: 100, mixed: false },
  { rule: "revert", head: 1, runs: 100, mixed: true },
  { rule: "revert", head: 3, runs: 100, mixed: false },
  { rule: "arrival", head: 1, runs: 100, mixed: true },
];

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_CHAIN: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueueMany(args: {
    env: string;
    queue: string;
    items: Array<{ taskId: string; payload: string }>;
  }): Promise<unknown>;
  enqueue(
    item: { env: string; queue: string; taskId: string; payload: string },
    head?: object
  ): Promise<{ runId: RunId }>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(head?: object): Promise<QueueStats>;
  stats(): Promise<QueueStats>;
}

let uniq = 0;
let testEnv = "";
let logged: string[] = [];
const originals = { warn: console.warn, error: console.error };
/** A line logged by one of this test's own objects. */
const mine = () => depth.runningIn()?.startsWith(`${testEnv}:`) === true;
beforeEach(() => {
  testEnv = `chain${++uniq}`;
  logged = [];
  depth.reset();
  console.warn = (...args: unknown[]) => {
    if (mine()) logged.push(args.map(String).join(" "));
    originals.warn(...args);
  };
  console.error = (...args: unknown[]) => {
    if (mine()) logged.push(args.map(String).join(" "));
    originals.error(...args);
  };
});
afterEach(() => {
  console.warn = originals.warn;
  console.error = originals.error;
});
afterAll(() => {
  depth.rule = "newest";
});

const ns = () => testNamespace(env.RUNMILL_CHAIN);
const queue = (name: string) => ns().get(ns().idFromName(queueDOName(testEnv, name))) as unknown as QueueStub;
const runStub = (runId: RunId) =>
  ns().get(ns().idFromName(runDOName(testEnv, runId))) as unknown as { getState(): Promise<RunSnapshot> };

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const ours = (name: string | undefined) => name?.startsWith(`${testEnv}:`) === true;

/** What went wrong on the way, from the depth emulation and this test's objects' logs. */
function trouble() {
  return {
    refused: depth.refused
      .filter((r) => ours(r.from))
      .reduce<Record<string, number>>((by, r) => {
        by[r.method] = (by[r.method] ?? 0) + 1;
        return by;
      }, {}),
    rescues: counted().filter((l) => /never landed|reached no pass|expired; re-dispatching/.test(l)).length,
    failedDispatches: counted().filter((l) => /dispatch of .* failed/.test(l)).length,
  };
}

const runIds = (line: string) => line.match(/run_[0-9a-z]+/g) ?? [];

/**
 * The lines that count against a chain. Local workerd's SQLite runs out of
 * memory now and then (`SQLITE_NOMEM`, which other suites meet as well) and
 * resets the object it happened in; what follows for that run is recovery
 * from the reset, not from depth, and is printed apart.
 */
function counted(): string[] {
  const reset = new Set(logged.filter((l) => l.includes("SQLITE_NOMEM")).flatMap(runIds));
  return logged.filter((l) => !runIds(l).some((id) => reset.has(id)));
}

const nomem = () => logged.filter((l) => l.includes("SQLITE_NOMEM")).length;

const clean = { refused: {}, rescues: 0, failedDispatches: 0 };

/** Deepest call the emulation saw into this test's objects. */
const deepest = () => Math.max(0, ...depth.calls.filter((c) => ours(c.name)).map((c) => c.depth));

/** Print what a scenario met, and hold it to the rule's standard. */
function report(head: number, scenario: string, extra: Record<string, unknown> = {}) {
  const met = trouble();
  console.log(`[depth] ${depth.rule} head=${head} ${scenario} ${JSON.stringify({ deepest: deepest(), ...met, nomem: nomem(), ...extra })}`);
  if (depth.rule === "arrival") return;
  // An out-of-memory reset does not always name the run it hit (workerd
  // logs some as a bare uncaught exception), so a scenario that met one
  // cannot tell its recoveries from a chain's. It still must refuse nothing.
  if (nomem() > 0) expect(met.refused).toEqual({});
  else expect(met).toEqual(clean);
}

/**
 * Wait for `n` calls of `finish` to reach the named queue, read from the
 * emulation's record rather than asked of the objects. A test's own polling
 * call is a request too, and the object it polls would be charged with it,
 * so the chain the test means to measure would look shallower than it is.
 */
function finishes(name: string, n: number) {
  const id = ns().idFromName(queueDOName(testEnv, name)).toString();
  return waitFor(
    async () => depth.calls.filter((c) => c.method === "finish" && c.obj === id).length,
    (seen) => seen >= n,
    170_000
  );
}

async function idle(name: string) {
  await waitFor(
    () => queue(name).stats(),
    (s) => s.pending === 0 && s.executing === 0,
    120_000
  );
}

/** Queue rows written and alarms set per run since the meter was reset. */
function queueCost(runs: number) {
  const rows = meter.rows(testEnv).filter((r) => r.role === "queue");
  return {
    queueRowsPerRun: rows.filter((r) => r.kind !== "setAlarm").reduce((n, r) => n + r.written, 0) / runs,
    queueSetAlarmPerRun: rows.filter((r) => r.kind === "setAlarm").length / runs,
  };
}

/**
 * Hold `runs` trivial runs on a paused queue, let them go from `head`, and
 * wait for the queue to empty. Reports the rows written and alarms set by the
 * queue object per run while it drained.
 */
async function drain(name: string, runs: number, head: number) {
  const q = queue(name);
  await q.pauseQueue();
  for (let from = 0; from < runs; from += 100) {
    await q.enqueueMany({
      env: testEnv,
      queue: name,
      items: Array.from({ length: Math.min(100, runs - from) }, (_, i) => ({
        taskId: "simple",
        payload: superjson.stringify({ n: from + i }),
      })),
    });
  }
  logged = [];
  depth.reset();
  meter.reset();
  await q.resumeQueue(at(head));
  await finishes(name, runs);
  await idle(name);
  return queueCost(runs);
}

/** A seeded generator, so a scenario's durations are the same on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.each(PASSES)("under the $rule rule from a head at depth $head", ({ rule, head, runs, mixed }) => {
  beforeEach(() => {
    depth.rule = rule;
  });

  describe("a backlog", () => {
    for (const [name, slots] of [
      ["chain-one", 1],
      ["chain-ten", 10],
      ["chain-fifty", 50],
    ] as const) {
      it(`drains ${slots} slot(s) wide`, { timeout: 180_000 }, async () => {
        const cost = await drain(name, runs, head);
        report(head, name, cost);
        // One alarm per few runs a slot drains under backlog, never one a run.
        if (rule !== "arrival") expect(cost.queueSetAlarmPerRun).toBeLessThan(1.3);
      });
    }

    // Bodies of 0 to 150 ms on ten slots, a hundred waiting when the queue
    // opens and four hundred more arriving one call at a time while it
    // drains, so finishes, starts and enqueues from outside interleave on
    // the queue object.
    it.runIf(mixed)("drains ten slots of mixed bodies fed from outside", { timeout: 180_000 }, async () => {
      const name = "chain-mixed";
      const q = queue(name);
      const next = seeded(7);
      const item = () => ({ taskId: "varied", payload: superjson.stringify({ ms: Math.floor(next() * 151) }) });
      await q.pauseQueue();
      await q.enqueueMany({ env: testEnv, queue: name, items: Array.from({ length: 100 }, item) });
      logged = [];
      depth.reset();
      meter.reset();
      await q.resumeQueue(at(head));
      // Retried as a caller's are: late in a full run local workerd's SQLite
      // runs out of memory now and then, which resets the queue object and
      // fails the call that met it without storing anything.
      for (let i = 0; i < 400; i++) {
        const one = item();
        await retryDOCall(() => q.enqueue({ env: testEnv, queue: name, ...one }));
      }
      await finishes(name, 500);
      await idle(name);
      report(head, name, queueCost(500));
    });
  });

  describe("a parent awaiting its children", () => {
    async function parent(taskId: string, payload: unknown) {
      const { runId } = await retryDOCall(() =>
        queue("chain-ten").enqueue(
          {
            env: testEnv,
            queue: "chain-ten",
            taskId,
            payload: superjson.stringify(payload),
          },
          at(head)
        )
      );
      // Its own finish reaching its queue, read from the emulation, so the
      // run is asked for its state only once its chains are over.
      await waitFor(
        async () => depth.calls.some((c) => c.method === "finish" && c.key === runId),
        (done) => done,
        170_000
      );
      return waitFor(
        () => runStub(runId).getState(),
        (s) => s.status === "completed" || s.status === "failed",
        30_000
      );
    }

    it("awaits forty children one at a time", { timeout: 180_000 }, async () => {
      const run = await parent("serial-parent", { children: 40 });
      report(head, "serial children");
      expect(run.status).toBe("completed");
      expect(superjson.parse(run.output!)).toBe((39 * 40) / 2);
    });

    // The batch object enqueues its members from its own alarm, so each
    // batch starts a fresh chain and this case stays shallow whatever the
    // count does.
    it("awaits fifteen batches one at a time", { timeout: 180_000 }, async () => {
      const run = await parent("serial-parent", { children: 15, batches: true });
      report(head, "serial batches");
      expect(run.status).toBe("completed");
      expect(superjson.parse(run.output!)).toBe(14 * 15);
    });

    // Four members on a one-slot queue settle the batch at the bound, so
    // the parent wakes deep. The count has to come through the batch's wake
    // for the children after it to be handed to the alarm in time.
    it("awaits a batch and then forty children", { timeout: 180_000 }, async () => {
      const run = await parent("serial-parent", { batchFirst: 4, children: 40 });
      report(head, "batch then children");
      expect(run.status).toBe("completed");
      expect(superjson.parse(run.output!)).toBe((39 * 40) / 2);
    });

    // Each generation awaits the next, so the deepest child's finish wakes
    // its parent, whose finish wakes its own, forty wakes one inside the
    // next unless one is handed to the run's alarm.
    it("awaits a child forty generations deep", { timeout: 180_000 }, async () => {
      const run = await parent("nest", { n: 40 });
      report(head, "nested waits");
      expect(run.status).toBe("completed");
      expect(superjson.parse(run.output!)).toBe(40);
    });
  });
});
