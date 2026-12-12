/**
 * A queue item never sits on a run that has settled.
 *
 * A child's run id is derived from its parent, so a repeat of the same spawn
 * or trigger names the same run. When the queue no longer held the key that
 * deduplicates it, the repeat inserted a new item for a run that had already
 * failed. `start` on a settled run did nothing, the run never called `finish`
 * again, and the lease watchdog re-dispatched the item every lease period for
 * good, holding a slot: a `concurrency: 1` queue stopped.
 *
 * Two things now hold. A derived child's `child:` key survives a failed or
 * canceled finish, so the repeat reads the run that exists. And whatever put
 * an item on a settled run, the first dispatch that reaches the run learns
 * it has settled and finishes the item, which frees the slot.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  newRunId,
  queueDOName,
  runDOName,
  setChaosInjector,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { counters } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    idempotencyKey?: string;
    derived?: boolean;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `settleditem${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

/** The fixture's lease, in milliseconds. */
const LEASE_MS = 1_000;

const ns = () => env.RUNMILL;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const queue = (name: string) => stub<QueueStub>(queueDOName(testEnv, name));

async function enqueue(
  queueName: string,
  taskId: string,
  payload: unknown,
  extra: { runId?: RunId; idempotencyKey?: string; derived?: boolean } = {}
) {
  return queue(queueName).enqueue({
    env: testEnv,
    queue: queueName,
    taskId,
    payload: superjson.stringify(payload),
    ...extra,
  });
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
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
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const settled = (runId: RunId) =>
  waitFor(
    () => run(runId).getState(),
    (s) => s.status === "completed" || s.status === "failed" || s.status === "canceled"
  );

const idle = (s: QueueStats) => s.executing === 0 && s.pending === 0;

/**
 * A run on "solo" has settled and its finish has reached the queue. A run
 * reports its status before its finish duty lands on its queue, so a step
 * that needs the queue to have let go of the run (its item, a caller's key)
 * waits for both. A run started as it is enqueued can settle before the
 * enqueue even replies, which puts the first read of its status inside that
 * window.
 */
async function settledOnSolo(runId: RunId): Promise<RunSnapshot> {
  const done = await settled(runId);
  await waitFor(() => queue("solo").stats(), idle);
  return done;
}

/** The queue holds nothing now and still holds nothing three leases later. */
async function staysIdle(name: string): Promise<void> {
  await waitFor(() => queue(name).stats(), idle, 3 * LEASE_MS);
  await new Promise((r) => setTimeout(r, 3 * LEASE_MS));
  expect(await queue(name).stats()).toMatchObject({ executing: 0, pending: 0 });
}

/** A new run on the queue of one slot runs, so nothing holds that slot. */
async function slotIsFree(): Promise<void> {
  const tag = `${testEnv}-after`;
  const { runId } = await enqueue("solo", "count-only", { tag });
  expect((await settled(runId)).status).toBe("completed");
  expect(counters[`count-only.${tag}`]).toBe(1);
}

describe("a spawn retried after its child failed", () => {
  it("reads the failed child and leaves no item behind", async () => {
    // The enqueue lands and its reply is lost, so the spawn step fails and
    // retries five seconds later. By then the child has run and failed.
    setChaosInjector(testEnv, {
      seed: 21,
      rate: 1,
      modes: ["after"],
      roles: ["queue"],
      methods: ["enqueueMany"],
      maxFaults: 1,
    });
    const tag = `${testEnv}-spawn`;
    const { runId: parentId } = await enqueue("spawn-failing", "spawn-failing", { tag });
    await waitFor(
      () => run(parentId).getState(),
      (s) => s.steps.some((e) => e.id === "$spawn" && e.attempts >= 1 && e.status === "pending")
    );
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["enqueueMany"]);
    await waitFor(async () => counters[`fail-counted.${tag}`] ?? 0, (n) => n >= 1);
    await waitFor(() => queue("solo").stats(), idle);
    await run(parentId).advanceClock(6_000);

    const done = await settled(parentId);
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toBe("err:Error");
    expect(counters[`fail-counted.${tag}`]).toBe(1);
    await staysIdle("solo");
    await slotIsFree();
  });
});

describe("a derived child's key", () => {
  it("still answers a repeat after the child failed", async () => {
    const runId = newRunId();
    const key = `child:${runId}`;
    const tag = `${testEnv}-key`;
    const first = await enqueue("solo", "fail-counted", { tag }, { runId, idempotencyKey: key });
    expect(first).toEqual({ runId, deduplicated: false });
    expect((await settledOnSolo(runId)).status).toBe("failed");

    const repeat = await enqueue("solo", "fail-counted", { tag }, { runId, idempotencyKey: key });
    expect(repeat).toEqual({ runId, deduplicated: true });
    expect(await queue("solo").stats()).toMatchObject({ executing: 0, pending: 0 });
    expect(counters[`fail-counted.${tag}`]).toBe(1);
  });

  it("is held beside a caller's own key, which a failed run still releases", async () => {
    const runId = newRunId();
    const tag = `${testEnv}-both`;
    const key = `own-${tag}`;
    const extra = { runId, idempotencyKey: key, derived: true };
    expect(await enqueue("solo", "fail-counted", { tag }, extra)).toEqual({ runId, deduplicated: false });
    expect((await settledOnSolo(runId)).status).toBe("failed");

    // The repeat of the call that derived the run reads it.
    expect(await enqueue("solo", "fail-counted", { tag }, extra)).toEqual({ runId, deduplicated: true });
    expect(await queue("solo").stats()).toMatchObject({ executing: 0, pending: 0 });
    // Another trigger under the caller's key starts new work, as before.
    const other = await enqueue("solo", "fail-counted", { tag }, { idempotencyKey: key });
    expect(other.deduplicated).toBe(false);
    expect(other.runId).not.toBe(runId);
    await settled(other.runId);
    expect(counters[`fail-counted.${tag}`]).toBe(2);
  });

  it("is not kept for a caller's own key, which a failed run releases", async () => {
    const tag = `${testEnv}-own`;
    const key = `own-${tag}`;
    const first = await enqueue("solo", "fail-counted", { tag }, { idempotencyKey: key });
    expect((await settledOnSolo(first.runId)).status).toBe("failed");
    const again = await enqueue("solo", "fail-counted", { tag }, { idempotencyKey: key });
    expect(again.deduplicated).toBe(false);
    expect(again.runId).not.toBe(first.runId);
    await settled(again.runId);
    expect(counters[`fail-counted.${tag}`]).toBe(2);
  });
});

describe("an item admitted for a run that has settled", () => {
  it("is finished by the dispatch that reaches the run", async () => {
    const tag = `${testEnv}-direct`;
    const { runId } = await enqueue("solo", "fail-counted", { tag });
    expect((await settledOnSolo(runId)).status).toBe("failed");

    // Any route that names the run again without its key: the item lands.
    const again = await enqueue("solo", "fail-counted", { tag }, { runId });
    expect(again).toEqual({ runId, deduplicated: false });
    const started = Date.now();
    await waitFor(() => queue("solo").stats(), idle, LEASE_MS);
    expect(Date.now() - started).toBeLessThanOrEqual(LEASE_MS);
    expect(counters[`fail-counted.${tag}`]).toBe(1);
    await staysIdle("solo");
    await slotIsFree();
  });

  it("is finished by the lease watchdog when the dispatch's reply was lost", async () => {
    const tag = `${testEnv}-lost`;
    const { runId } = await enqueue("solo", "fail-counted", { tag });
    expect((await settledOnSolo(runId)).status).toBe("failed");

    // The start reaches the settled run and its reply is lost, so the
    // queue learns nothing from it. The lost-dispatch check then finds a
    // run that needs no pass, and the watchdog's re-dispatch a lease later
    // is what finishes the item.
    setChaosInjector(testEnv, {
      seed: 22,
      rate: 1,
      modes: ["after"],
      roles: ["run"],
      methods: ["start"],
      maxFaults: 1,
    });
    await enqueue("solo", "fail-counted", { tag }, { runId });
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 1, LEASE_MS);
    const faulted = Date.now();
    expect(await queue("solo").stats()).toMatchObject({ executing: 1 });
    // One lease, plus the alarm's own scheduling slack.
    await waitFor(() => queue("solo").stats(), idle, LEASE_MS + 1_500);
    expect(Date.now() - faulted).toBeLessThanOrEqual(LEASE_MS + 1_500);
    expect(counters[`fail-counted.${tag}`]).toBe(1);
    await staysIdle("solo");
    await slotIsFree();
  });
});
