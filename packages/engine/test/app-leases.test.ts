/**
 * Queue leases on passes an app runs.
 *
 * An app pass holds its queue slot under the lease of the dispatch that opened
 * it, and its release carries that lease back, the way a local pass's does
 * (see `late-release.test.ts`). These cover the places an app pass learns of a
 * newer lease while it runs, and the one where it has to keep its own: the
 * queue re-dispatches a pass that outlived its lease, and the pass in flight
 * serves that dispatch, so its park has to land under the new lease rather
 * than be taken for a late copy.
 *
 * The namespace has a twelve second lease, so a park that lands within a few
 * seconds landed on its own, not after the lease watchdog ran the run again.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appsDOName,
  chaosFaults,
  chaosMethodCounts,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type AppManifest,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { appControl, appRegistry, passHold } from "./fixtures/worker";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import { readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_APPS_LOST: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}
interface RunStub {
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean }>;
  checkDispatch(args: { lease: number }): Promise<boolean>;
  resume(args?: { lease?: number }): Promise<void>;
}
interface QueueGrant {
  acquire(runId: RunId): Promise<number | boolean>;
}
interface AppsStub {
  registerApp(args: { env: string; manifest: AppManifest; bypass?: string }): Promise<{ changed: boolean }>;
}
interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

const LEASE_MS = 12_000;
/** Under a lease from when it was taken: the lease watchdog cannot have acted. */
const BEFORE_WATCHDOG_MS = LEASE_MS - 1_000;
const ns = () => env.RUNMILL_APPS_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
let uniq = 0;
let testEnv = "";
const queueName = () => touchQueue(queueDOName(testEnv, "solo"), ns());
const queue = () => stub<QueueStub>(queueName());
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const payload = (v: unknown) => superjson.stringify(v);

beforeEach(async () => {
  testEnv = `appl${++uniq}`;
  appControl.mode = "normal";
  appControl.rejectAll = false;
  appControl.deadlineOnce = undefined;
  appControl.deadlineAlways = false;
  // Every wait parks, so a pass gives its slot back the moment it waits.
  appControl.residentMs = 0;
  appControl.calls = [];
  appControl.ns = ns();
  passHold.holdPass = 0;
  passHold.passes = new Map();
  passHold.release = undefined;
  passHold.reached = undefined;
  await stub<AppsStub>(appsDOName(testEnv)).registerApp({
    env: testEnv,
    bypass: "byp",
    manifest: {
      version: 1,
      app: "bots",
      url: "https://bots.test/api/runmill",
      deploymentId: "dpl_test",
      tasks: Object.keys(appRegistry).map((id) => ({
        id,
        kind: "task" as const,
        queue: "solo",
        hasSchema: false,
        retry: appRegistry[id]!.retry,
      })),
      queues: { solo: { concurrency: 1 } },
    },
  });
});
afterEach(() => expectTouchedQueuesInStep());
afterEach(() => setChaosInjector(testEnv, undefined));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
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

const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
const itemOf = (runId: RunId) =>
  runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
    const row = state.storage.sql
      .exec(`SELECT state, dispatch_lease, dispatch_ack FROM queue_item WHERE run_id = ?`, runId)
      .toArray()[0];
    if (row === undefined) return undefined;
    return { state: String(row.state), lease: num(row.dispatch_lease)!, ack: num(row.dispatch_ack)! };
  });
/** The run row's `pass_lease`: the pass number and the lease it holds. */
const passLeaseOf = (runId: RunId) =>
  runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
    const v = readRun(state)?.passLease;
    if (v === undefined || v === null) return undefined;
    const [pass, lease] = String(v).split(":");
    return { pass: Number(pass), lease: lease ? Number(lease) : undefined };
  });
const holdPassAt = (pass: number) => {
  let open!: () => void;
  let reached!: () => void;
  const at = new Promise<void>((r) => (reached = r));
  passHold.holdPass = pass;
  passHold.reached = () => reached();
  passHold.release = new Promise<void>((r) => (open = r));
  return { reached: at, open };
};
/** Age the item's lease past the timeout and run the queue's alarm. */
const expireLease = async (runId: RunId) => {
  await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
    state.storage.sql.exec(
      `UPDATE queue_item SET leased_at = leased_at - ? WHERE run_id = ?`,
      2 * LEASE_MS,
      runId
    );
  });
  expect(await runDurableObjectAlarm(queue() as unknown as DurableObjectStub)).toBe(true);
};
const complete = async (token: string) =>
  expect(
    await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
      env: testEnv,
      key: token,
      resultJson: payload({ ok: true }),
    })
  ).toBe(true);
const enqueue = (taskId: string, body: unknown) =>
  queue().enqueue({ env: testEnv, queue: "solo", taskId, payload: payload(body) });
const finish = async (runId: RunId, token: string) => {
  await complete(token);
  const done = await waitFor(
    async () => await runStub(runId).getState(),
    (s) => s.status === "completed"
  );
  expect(done.output).toBe(payload(`held:${token}`));
  await waitFor(
    async () => await queue().stats(),
    (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
  );
};

describe("an app pass that outlives its lease", () => {
  it("parks under the lease of the re-dispatch it served", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(1);
    const { runId } = await enqueue("app-gate-hold", { token });
    await hold.reached;
    const first = (await itemOf(runId))!;
    expect((await passLeaseOf(runId))?.lease).toBe(first.lease);

    // The re-dispatch reaches the live session, which serves it and takes its
    // lease (`#remotePass`). The lost-dispatch sweep's question would hand the
    // session the lease too, so it fails here: only the dispatch can.
    setChaosInjector(testEnv, {
      seed: 5,
      rate: 1,
      methods: ["checkDispatch"],
      targets: [runDOName(testEnv, runId)],
      modes: ["before"],
    });
    await expireLease(runId);
    const redispatchedAt = Date.now();
    const second = (await itemOf(runId))!;
    expect(second.lease).toBeGreaterThan(first.lease);
    await waitFor(() => passLeaseOf(runId), (p) => p?.lease === second.lease, 5_000);
    expect(appControl.calls).toHaveLength(1);

    hold.open();
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0, BEFORE_WATCHDOG_MS);
    expect(Date.now() - redispatchedAt).toBeLessThan(BEFORE_WATCHDOG_MS);
    expect(passHold.passes.get(runId)).toBe(1);
    await finish(runId, token);
  });

  it("parks under the lease the lost-dispatch sweep asked about when the re-dispatch is lost", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(1);
    const { runId } = await enqueue("app-gate-hold", { token });
    await hold.reached;
    const first = (await itemOf(runId))!;

    // Every attempt at the re-dispatch's resume is lost, so the session never
    // hears of the new lease from it. The sweep then asks the run whether the
    // dispatch reached a pass, and the live session answers yes: the answer is
    // what has to hand the session the lease.
    setChaosInjector(testEnv, {
      seed: 7,
      rate: 1,
      methods: ["resume"],
      targets: [runDOName(testEnv, runId)],
      modes: ["before"],
      maxFaults: 3,
    });
    await expireLease(runId);
    const redispatchedAt = Date.now();
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 3);
    const second = (await itemOf(runId))!;
    expect(second.lease).toBeGreaterThan(first.lease);
    await waitFor(async () => (await itemOf(runId))!.ack, (a) => a === 1, LEASE_MS / 2);
    expect((await passLeaseOf(runId))?.lease).toBe(second.lease);

    hold.open();
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0, BEFORE_WATCHDOG_MS);
    expect(Date.now() - redispatchedAt).toBeLessThan(BEFORE_WATCHDOG_MS);
    expect(passHold.passes.get(runId)).toBe(1);
    expect(appControl.calls).toHaveLength(1);
    await finish(runId, token);
  });
});

describe("an app pass whose settle is still out when the next pass opens", () => {
  it("releases under its own lease, and the next pass keeps the slot", { timeout: 60_000 }, async () => {
    // Pass 1 parks on its token. Its session is marked ended before the
    // settle, and the settle waits on the token's registration, so a
    // re-dispatch that arrives then opens pass 2 under a newer lease. Pass
    // 1's release must still carry pass 1's lease (`heldLease`), which the
    // queue sets aside; carrying none, it would park the item under pass 2.
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(2);
    setChaosInjector(testEnv, {
      seed: 3,
      rate: 1,
      methods: ["registerToken"],
      targets: [tokenDOName(testEnv, token)],
      modes: ["delay"],
      delayMs: 3_000,
      maxFaults: 1,
    });
    const { runId } = await enqueue("app-gate-hold", { token });
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 1);
    const first = (await itemOf(runId))!;
    expect(first.state).toBe("executing");

    await expireLease(runId);
    await hold.reached;
    const second = (await itemOf(runId))!;
    expect(second.lease).toBeGreaterThan(first.lease);
    expect(await passLeaseOf(runId)).toEqual({ pass: 2, lease: second.lease });

    // Pass 1's release goes out once the registration answers.
    await waitFor(async () => chaosMethodCounts(testEnv)["queue.release"] ?? 0, (n) => n >= 1, 10_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(await itemOf(runId)).toMatchObject({ state: "executing", lease: second.lease });
    expect(await queue().stats()).toMatchObject({ executing: 1, parked: 0 });

    hold.open();
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0, LEASE_MS / 2);
    await finish(runId, token);
  });
});

describe("an app pass the parked sweep re-kicks", () => {
  it("holds a lease, so its release cannot park the pass opened after it", { timeout: 60_000 }, async () => {
    // The parked sweep re-kicks a run past its resume time. The pass it opens
    // parks again, and its settle waits on the token's registration; a slot
    // granted meanwhile opens the next pass, because the re-kicked session
    // has ended. The re-kicked pass's release then reaches the queue under
    // the newer pass. Carrying no lease, it parked the item and gave the
    // newer pass's slot away.
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(3);
    const { runId } = await enqueue("app-gate-hold", { token });
    await waitFor(async () => await itemOf(runId), (i) => i?.state === "parked");
    const first = (await itemOf(runId))!;

    setChaosInjector(testEnv, {
      seed: 3,
      rate: 1,
      methods: ["registerToken"],
      targets: [tokenDOName(testEnv, token)],
      modes: ["delay"],
      delayMs: 3_000,
      maxFaults: 1,
    });
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(`UPDATE queue_item SET resume_at = ? WHERE run_id = ?`, Date.now() - 10 * 60_000, runId);
    });
    expect(await runDurableObjectAlarm(queue() as unknown as DurableObjectStub)).toBe(true);
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 1);
    expect(passHold.passes.get(runId)).toBe(2);
    const swept = (await itemOf(runId))!;

    const granted = await stub<QueueGrant>(queueName()).acquire(runId);
    expect(typeof granted).toBe("number");
    await runStub(runId).resume({ lease: granted as number });
    await hold.reached;

    // The re-kicked pass's release goes out once the registration answers.
    await waitFor(async () => chaosMethodCounts(testEnv)["queue.release"] ?? 0, (n) => n >= 1, 10_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(await itemOf(runId)).toMatchObject({ state: "executing", lease: granted });
    expect(await queue().stats()).toMatchObject({ executing: 1, parked: 0 });
    // The sweep gave the re-kick a lease of its own.
    expect(swept.lease).toBeGreaterThan(first.lease);

    hold.open();
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0, LEASE_MS / 2);
    await finish(runId, token);
  });
});

describe("an app that turns every pass away", () => {
  it("is asked again on the retry backoff, not a session grace apart", { timeout: 60_000 }, async () => {
    // The retries come 200 ms, 500 ms, 1 s and 5 s apart, then 15 s. Each
    // pass also arms the session watchdog a grace (5 s) after it opens, so
    // after the fifth failure the alarm that fires first is that watchdog's,
    // ten seconds before the retry. It must not start a pass.
    appControl.rejectAll = true;
    const { runId } = await enqueue("app-n-steps", { n: 1 });
    const passes = () => appControl.calls.filter((c) => c.runId === runId).length;
    await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.session?.pass === 5 && s.session.state === "failed",
      BEFORE_WATCHDOG_MS
    );
    const raw = runStub(runId) as unknown as DurableObjectStub;
    expect(await runDurableObjectAlarm(raw)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(passes()).toBe(5);
    const next = await runInDurableObject(raw, async (_i, state) => state.storage.getAlarm());
    expect(next! - Date.now()).toBeGreaterThan(10_000);

    appControl.rejectAll = false;
    await runStub(runId).cancel();
    await waitFor(async () => await queue().stats(), (s) => s.executing === 0 && s.pending === 0);
  });
});
