/**
 * A sealed batch healing itself when its members' reports are lost.
 *
 * A batch learns that a child finished by being told, exactly once, on that
 * child's terminal duty list. That was the fast path and it was also the only
 * path, which made it a single point of failure for the whole batch. Kill the
 * process holding those reports and you get `sealed=true total=800 created=800
 * settled=788`, with all twelve stragglers already terminal on disk: the work
 * is done, the answer is sitting in each member run's own storage, and the
 * batch is waiting for a message that no longer exists. The parent parked on
 * that batch waits with it, forever.
 *
 * Nothing else reached that state either. A batch waiting on children armed no
 * alarm at all, so there was no timer; the heal-on-read in `batchProgress` only
 * fires when the counters disagree with the members, and here they agree
 * perfectly (twelve members really are unsettled); and a completed child run is
 * read by nobody, so the re-drive that would have fixed it never runs.
 *
 * The first test establishes which of those two states the dead reports
 * actually left behind, because the fix differs: a duty that was cleared before
 * the report landed is lost information, while a duty left in the list is
 * recoverable by any touch. The rest prove the batch now recovers with no touch
 * at all.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  setChaosInjector,
  batchDOName,
  queueDOName,
  runDOName,
  type BatchId,
  type BatchProgress,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_BATCH: DurableObjectNamespace;
    RUNMILL_BATCH_HEAL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  children(): Promise<Array<{ runId: RunId; taskId: string; waited: boolean }>>;
  dropAlarm(): Promise<boolean>;
}

interface BatchStub {
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `brec${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string, ns: DurableObjectNamespace) =>
  ns.get(ns.idFromName(name)) as unknown as T;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 25_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Drop every settle report a batch would receive, for the whole test.
 *
 * `before` faults throw without reaching the batch object, with a message the
 * retry classifier reads as transient, so the child's `retryDOCall` burns its
 * attempts and `#notifyBatch` reports the duty undone. Restricting the fault to
 * this one method leaves everything else working, which is the point: the run
 * still finishes, the run still records its result, and the batch simply never
 * hears about it. The reconcile reads members with `getState`, so it is not
 * affected by this and can still do its job while the reports stay broken.
 */
function killSettleReports(): void {
  setChaosInjector(testEnv, {
    seed: 7,
    rate: 1,
    modes: ["before"],
    roles: ["batch"],
    methods: ["settleBatchMember", "settleBatchMembers"],
  });
}

/**
 * Start a waiting parent over `rows` children and return everything a test
 * needs to watch the batch: the parent, the batch id the spawn minted, and the
 * member run ids. Stops once every member is placed and every child run has
 * finished, with the reports dying the whole way.
 *
 * It deliberately does not assert that the batch is still at zero. On a
 * namespace whose reconcile is fast, healing is allowed to happen before this
 * helper returns, and that is the behavior under test rather than a race to
 * work around. What the helper does guarantee is the part that makes the
 * conclusion sound: chaos is filtered to `settleBatchMember`, so however the
 * batch ends up settled, it was not by being told.
 */
async function strandedBatch(
  ns: DurableObjectNamespace,
  rows: number[],
  opts: { touchChildren?: boolean } = {}
): Promise<{ parentId: RunId; batchId: BatchId; children: RunId[]; batch: () => Promise<BatchProgress | undefined> }> {
  killSettleReports();
  const q = stub<QueueStub>(queueDOName(testEnv, "batch-echo"), ns);
  const { runId: parentId } = await q.enqueue({
    env: testEnv,
    queue: "batch-echo",
    taskId: "batch-echo",
    payload: superjson.stringify({ rows }),
  });

  // The spawn memo carries the batch id, and it is written before any member
  // runs, so it is readable long before the parent could finish.
  const spawned = await waitFor(
    () => stub<RunStub>(runDOName(testEnv, parentId), ns).getState(),
    (s) => s.steps.some((step) => step.id === "$spawn" && step.result !== undefined)
  );
  const { batchId } = superjson.parse(
    spawned.steps.find((step) => step.id === "$spawn")!.result!
  ) as { batchId: BatchId };

  const batch = () =>
    stub<BatchStub>(batchDOName(testEnv, batchId), ns).batchProgress({ env: testEnv, batchId });

  // Every member placed, and none of them settled: the reports are all dying.
  await waitFor(batch, (p) => p !== undefined && p.created === rows.length);
  const children = (
    await stub<RunStub>(runDOName(testEnv, parentId), ns).children()
  ).map((child) => child.runId);
  expect(children).toHaveLength(rows.length);

  // Reading a child is itself a touch: `getState` re-drives that child's duty
  // list. With the reports faulted it cannot settle anything, but a test whose
  // whole claim is "nothing touched this" should not be doing it at all, so it
  // opts out and infers the children from the batch instead.
  if (opts.touchChildren !== false) {
    for (const child of children) {
      await waitFor(
        () => stub<RunStub>(runDOName(testEnv, child), ns).getState(),
        (s) => s.status === "completed"
      );
    }
  }

  return { parentId, batchId, children, batch };
}

describe("a sealed batch whose member reports died", () => {
  /**
   * The state question, answered by experiment rather than by reading the
   * code. `#driveDuties` rewrites the persisted duty list only after the duty
   * reports success, and initializes its verdict to false, so a report that
   * throws should leave `notify` in the list. If that is right, the duty is
   * still there and any touch of the child re-drives it; if it is wrong, the
   * duty was cleared and the report is gone for good.
   *
   * Run on the default batch namespace, whose reconcile cadence is thirty
   * seconds, so the reconcile cannot be the thing that settles the batch inside
   * this test and the touch is the only explanation available.
   */
  it("leaves the notify duty un-cleared, so a touch of the child still settles it", async () => {
    const ns = env.RUNMILL_BATCH;
    const { children, batch } = await strandedBatch(ns, [1, 2, 3]);
    // Every member placed, every child finished, and the batch told about none
    // of them. This is the state the round two probe found on disk.
    expect((await batch())!.created).toBe(3);
    expect((await batch())!.settled).toBe(0);

    // While the reports keep failing, nothing moves. Every child has been read
    // at least once by now, so this is not a batch waiting to be looked at: the
    // information is simply not reaching it, and no timer on this namespace is
    // due for another thirty seconds.
    await new Promise((r) => setTimeout(r, 400));
    expect((await batch())!.settled).toBe(0);

    // Repair the reports, then take away the children's alarms, which is the
    // part of the recovery a killed process destroys. Best effort: while the
    // duty was failing it kept re-arming, so whether one is pending at this
    // exact instant is a race and not the point.
    setChaosInjector(testEnv, undefined);
    for (const child of children) {
      await stub<RunStub>(runDOName(testEnv, child), ns).dropAlarm();
    }

    // One read of one child. `#reDriveDuties` runs on the run read path and
    // finds work only if `notify` is still in the persisted duty list.
    await stub<RunStub>(runDOName(testEnv, children[0]!), ns).getState();

    // It was still listed. The dead reports left recoverable state, not lost
    // state: the information was always there, nothing was ever going to ask
    // for it.
    const after = await waitFor(batch, (p) => p!.settled >= 1, 10_000);
    expect(after!.settled).toBeGreaterThanOrEqual(1);
    expect(after!.succeeded).toBeGreaterThanOrEqual(1);
  });

  /**
   * The fix. Same stranding, no touch of anything: the batch's own alarm runs
   * the reconcile, reads each outstanding member's run, settles the ones that
   * are terminal, and the parent wakes with the totals.
   */
  it("settles itself and wakes the parent with no external touch", async () => {
    const ns = env.RUNMILL_BATCH_HEAL;
    const rows = [1, 2, 3, 4];
    const { parentId, batchId, children, batch } = await strandedBatch(ns, rows, {
      touchChildren: false,
    });

    // No child is ever read in this test, and the reports stay faulted from
    // the first member to the last, so `settleBatchMember` never once reaches
    // the batch object. Whatever settles these members, it is not being told.
    //
    // Taking each child's alarm away is the one thing done to them, and it only
    // removes a recovery path: the duty retry that would eventually have
    // re-reported is the thing a killed process loses, so this leaves the batch
    // with strictly less help than production had.
    for (const child of children) {
      await stub<RunStub>(runDOName(testEnv, child), ns).dropAlarm();
    }

    const healed = await waitFor(batch, (p) => p !== undefined && p.settled === rows.length);
    expect(healed!.succeeded).toBe(rows.length);
    expect(healed!.failed).toBe(0);
    // Each member settled through the sweep keeps its run's `dataRole` stamp
    // on its outcome row, as its own report would have: the engine's default.
    const page = await stub<{
      batchOutcomes(a: { env: string; batchId: BatchId }): Promise<{ outcomes: Array<{ dataRole?: string }> }>;
    }>(batchDOName(testEnv, batchId), ns).batchOutcomes({ env: testEnv, batchId });
    expect(page.outcomes.map((o) => o.dataRole)).toEqual(rows.map(() => "operator"));
    // The reports really were dying the whole time, so the settle above cannot
    // be one that slipped through.
    const faults = chaosFaults(testEnv);
    expect(faults.length).toBeGreaterThan(0);
    expect(faults.every((f) => f.method === "settleBatchMember" || f.method === "settleBatchMembers")).toBe(true);

    // And the wake actually reached the parent, which is the whole point: a
    // batch that settles without waking its parent has moved the stall rather
    // than fixed it.
    const parent = await waitFor(
      () => stub<RunStub>(runDOName(testEnv, parentId), ns).getState(),
      (s) => s.status === "completed"
    );
    const output = superjson.parse(parent.output!) as {
      batchId: BatchId;
      total: number;
      succeeded: number;
    };
    expect(output.batchId).toBe(batchId);
    expect(output.total).toBe(rows.length);
    expect(output.succeeded).toBe(rows.length);
  });

  /**
   * The notify latch. A parent that answers "not yet" burns one of eight notify
   * attempts each time, and at the end of the budget the batch records itself
   * notified and never asks again, which is a permanent give-up. When a
   * reconcile pass is what completes the batch, the wake it owes the parent has
   * to start from a fresh budget rather than inherit a spent one.
   *
   * Reaching that here means completing a batch through the reconcile while
   * chaos is still eating cross-object calls, so the notify has to survive on
   * the retry the reset gives it.
   */
  it("gives the parent wake a fresh budget when a reconcile completes the batch", async () => {
    const ns = env.RUNMILL_BATCH_HEAL;
    const rows = [5, 6];
    const { parentId, batch } = await strandedBatch(ns, rows);

    // Widen the chaos to the parent wake as well, so the notify attempts burn
    // for real while the batch is still short of its total. The reconcile's own
    // reads are untouched, so it can still finish the batch underneath.
    setChaosInjector(testEnv, {
      seed: 11,
      rate: 1,
      modes: ["before"],
      methods: ["settleBatchMember", "completeWaitpoint"],
      maxFaults: 24,
    });

    // The reconcile reclaims both members and the batch reaches its total.
    const healed = await waitFor(batch, (p) => p !== undefined && p.settled === rows.length);
    expect(healed!.succeeded).toBe(rows.length);

    // The budget is spent, so the wake has to come from the reset the reconcile
    // performed. Once the fault budget runs out the parent is woken and
    // completes; a latched batch would leave it parked here forever.
    setChaosInjector(testEnv, undefined);
    const parent = await waitFor(
      () => stub<RunStub>(runDOName(testEnv, parentId), ns).getState(),
      (s) => s.status === "completed",
      25_000
    );
    const output = superjson.parse(parent.output!) as { total: number; succeeded: number };
    expect(output.total).toBe(rows.length);
    expect(output.succeeded).toBe(rows.length);
  });
});
