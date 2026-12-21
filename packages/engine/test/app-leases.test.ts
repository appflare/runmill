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
  setTimeCompression,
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
    RUNMILL_APPS: DurableObjectNamespace;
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

/** Register the fake app's tasks for this test's environment in `namespace`. */
const registerApp = (namespace: DurableObjectNamespace) =>
  (namespace.get(namespace.idFromName(appsDOName(testEnv))) as unknown as AppsStub).registerApp({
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

beforeEach(async () => {
  testEnv = `appl${++uniq}`;
  appControl.mode = "normal";
  appControl.rejectAll = false;
  appControl.rejectTask = undefined;
  appControl.dieAfterHello = false;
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
  await registerApp(ns());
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

/**
 * A failed app pass backs off 200 ms, 500 ms, 1 s, 5 s, 15 s, 60 s, then
 * 5 min (`RUN_RETRY_BACKOFF_MS`), and the run waits it out parked, with its
 * slot given back, as a step retry delay does. Held in its slot instead, the
 * run's lease ran out mid-backoff and the lease watchdog opened a pass for it
 * (issue #43): with a 12 s lease, passes began at 0.05, 0.25, 0.8, 1.8, 6.8,
 * 18.8, 30.8, 42.8 and 54.9 s, so the ladder never climbed past one lease.
 */
describe("an app that is down", () => {
  /** The gap after each failed pass, in the order the failures come. */
  const STEPS_MS = [200, 500, 1_000, 5_000, 15_000, 60_000];

  const nsOf = (binding: "RUNMILL_APPS" | "RUNMILL_APPS_LOST") => env[binding];
  const stubIn = <T>(namespace: DurableObjectNamespace, name: string) =>
    namespace.get(namespace.idFromName(name)) as unknown as T;
  const passTimes = (runId: RunId) => appControl.calls.filter((c) => c.runId === runId).map((c) => c.now);
  const sessionOf = async (namespace: DurableObjectNamespace, runId: RunId) =>
    (await stubIn<RunStub>(namespace, runDOName(testEnv, runId)).getState()).session;
  /** Wait for the run's latest pass to be `pass` and to have failed. */
  const failedPass = (namespace: DurableObjectNamespace, runId: RunId, pass: number, ms = 30_000) =>
    waitFor(
      () => sessionOf(namespace, runId),
      (s) => s?.pass === pass && s.state === "failed",
      ms
    );
  /** Each gap between passes is at least the backoff step it follows. */
  const expectOnTheLadder = (times: number[], compression: number) => {
    for (let i = 1; i < times.length; i++) {
      const step = STEPS_MS[i - 1]! / compression;
      expect(times[i]! - times[i - 1]!, `gap before pass ${i + 1}`).toBeGreaterThanOrEqual(step * 0.95 - 5);
    }
  };
  /** Cancel what a test left running, and wait for its queue to let it go. */
  const cleanUp = async (namespace: DurableObjectNamespace, runIds: RunId[]) => {
    appControl.rejectAll = false;
    appControl.rejectTask = undefined;
    appControl.dieAfterHello = false;
    setTimeCompression(1);
    for (const runId of runIds) await stubIn<RunStub>(namespace, runDOName(testEnv, runId)).cancel();
    const q = stubIn<QueueStub>(namespace, queueDOName(testEnv, "solo"));
    await waitFor(
      async () => await q.stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  };

  // Several leases against the same ladder: a 12 s lease, which the 15 s step
  // outlasts; a 1 s lease, which runs out a dozen times inside the 5 s and
  // 15 s steps; and a 12 s lease with time compressed tenfold (1.2 s), which
  // reaches the 60 s step (6 s) with five leases running out inside it.
  const LADDERS = [
    { name: "a 12 s lease", binding: "RUNMILL_APPS_LOST", compression: 1, passes: 6 },
    { name: "a 1 s lease", binding: "RUNMILL_APPS", compression: 1, passes: 6 },
    { name: "a 12 s lease, time compressed 10x", binding: "RUNMILL_APPS_LOST", compression: 10, passes: 7 },
  ] as const;

  it.each(LADDERS)(
    "is asked again on the backoff with $name, and no lease runs a pass in between",
    { timeout: 60_000 },
    async (c) => {
      const namespace = nsOf(c.binding);
      const leaseMs = (c.binding === "RUNMILL_APPS" ? 1_000 : LEASE_MS) / c.compression;
      if (c.binding !== "RUNMILL_APPS_LOST") await registerApp(namespace);
      appControl.ns = namespace;
      const queueName = touchQueue(queueDOName(testEnv, "solo"), namespace);
      const q = stubIn<QueueStub>(namespace, queueName);
      setTimeCompression(c.compression);
      appControl.rejectAll = true;
      const runIds: RunId[] = [];
      try {
        const { runId } = await q.enqueue({ env: testEnv, queue: "solo", taskId: "app-n-steps", payload: payload({ n: 1 }) });
        runIds.push(runId);
        await failedPass(namespace, runId, c.passes, 40_000);
        // Backed off, the run holds no slot: its item is parked.
        expect(await q.stats()).toMatchObject({ executing: 0, parked: 1 });
        // Half again a lease later, nothing has run another pass: the next
        // step is 60 s or 5 min away.
        await new Promise((r) => setTimeout(r, Math.min(1.5 * leaseMs, 3_000)));
        const times = passTimes(runId);
        expect(times).toHaveLength(c.passes);
        expectOnTheLadder(times, c.compression);
        if (c.compression === 1) expect(times[5]! - times[0]!).toBeGreaterThanOrEqual(21_000);
      } finally {
        await cleanUp(namespace, runIds);
      }
    }
  );

  it("starts the ladder over after a pass gets through", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    appControl.rejectAll = true;
    const runIds: RunId[] = [];
    try {
      const { runId } = await enqueue("app-gate-hold", { token });
      runIds.push(runId);
      await failedPass(ns(), runId, 3, BEFORE_WATCHDOG_MS);
      // Pass 4 reaches the app, which says hello and parks on the token.
      appControl.rejectAll = false;
      await waitFor(
        async () => await runStub(runId).getState(),
        (s) => s.session?.pass === 4 && s.status === "waiting"
      );
      await waitFor(async () => await itemOf(runId), (i) => i?.state === "parked");
      // The token's wake runs pass 5, which fails. Counted from four, its
      // retry would come 5 s later; counted from one, 200 ms later.
      appControl.rejectAll = true;
      await complete(token);
      await failedPass(ns(), runId, 6, BEFORE_WATCHDOG_MS);
      const times = passTimes(runId);
      expect(times[5]! - times[4]!).toBeGreaterThanOrEqual(190);
      expect(times[5]! - times[4]!).toBeLessThan(2_000);
    } finally {
      await cleanUp(ns(), runIds);
    }
  });

  it("climbs the ladder when the app says hello and then dies", { timeout: 60_000 }, async () => {
    // A hello is not progress. Counted from hello, every pass started the
    // ladder over, and the run was retried 200 ms apart forever.
    setTimeCompression(10);
    appControl.dieAfterHello = true;
    const runIds: RunId[] = [];
    try {
      const { runId } = await enqueue("app-n-steps", { n: 1 });
      runIds.push(runId);
      await waitFor(
        async () => (await runStub(runId).getState()).session,
        (s) => s?.pass === 6 && s.state === "lost",
        10_000
      );
      expectOnTheLadder(passTimes(runId), 10);
    } finally {
      await cleanUp(ns(), runIds);
    }
  });

  it("lets the next run on its queue in while it backs off", { timeout: 60_000 }, async () => {
    // `solo` runs one at a time, so the second run can start only in the
    // slot the first gave back.
    appControl.rejectTask = "app-gate-hold";
    const runIds: RunId[] = [];
    try {
      const { runId: down } = await enqueue("app-gate-hold", { token: `tok-${testEnv}` });
      runIds.push(down);
      // After its fourth failure, its next pass is 5 s away.
      await failedPass(ns(), down, 4, BEFORE_WATCHDOG_MS);
      expect(await queue().stats()).toMatchObject({ executing: 0, parked: 1 });
      const { runId: next } = await enqueue("app-n-steps", { n: 1 });
      runIds.push(next);
      const done = await waitFor(
        async () => await runStub(next).getState(),
        (s) => s.status === "completed",
        4_000
      );
      expect(done.output).toBe(payload(1));
      expect(passTimes(down)).toHaveLength(4);
    } finally {
      await cleanUp(ns(), runIds);
    }
  });

  it("sends its park again, not a pass, when its queue re-dispatches it before the retry", { timeout: 60_000 }, async () => {
    // Pass 4's release never lands, so its item stays executing under the
    // lease of the dispatch pass 4 ran on, with the retry 5 s away. When that
    // lease runs out, the queue's re-dispatch reaches a run whose retry is
    // still pending: it must release again under the new lease, and open no
    // pass before the retry.
    appControl.rejectAll = true;
    const runIds: RunId[] = [];
    try {
      const { runId } = await enqueue("app-n-steps", { n: 1 });
      runIds.push(runId);
      await failedPass(ns(), runId, 3, BEFORE_WATCHDOG_MS);
      setChaosInjector(testEnv, {
        seed: 11,
        rate: 1,
        methods: ["release"],
        targets: [queueName()],
        modes: ["before"],
        maxFaults: 3,
      });
      await failedPass(ns(), runId, 4, BEFORE_WATCHDOG_MS);
      await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 3, 5_000);
      expect((await itemOf(runId))?.state).toBe("executing");
      const fourth = passTimes(runId)[3]!;
      await expireLease(runId);
      await waitFor(async () => (await itemOf(runId))?.state, (s) => s === "parked", 2_000);
      // Until the 5 s step is nearly up, still four passes.
      await new Promise((r) => setTimeout(r, Math.max(0, fourth + 4_500 - Date.now())));
      expect(passTimes(runId)).toHaveLength(4);
      // And the retry comes on its own alarm.
      await failedPass(ns(), runId, 5, 5_000);
      expect(passTimes(runId)[4]! - fourth).toBeGreaterThanOrEqual(5_000 * 0.95);
    } finally {
      await cleanUp(ns(), runIds);
    }
  });

  it("is let go by a cancel while it backs off, and asked nothing more", { timeout: 60_000 }, async () => {
    setTimeCompression(10);
    appControl.rejectAll = true;
    const runIds: RunId[] = [];
    try {
      const { runId } = await enqueue("app-n-steps", { n: 1 });
      runIds.push(runId);
      // Pass 6 is 1.5 s away (the 15 s step, compressed).
      await failedPass(ns(), runId, 5);
      expect(await runStub(runId).cancel()).toMatchObject({ canceled: true });
      await waitFor(
        async () => await queue().stats(),
        (s) => s.executing === 0 && s.pending === 0 && s.parked === 0,
        1_000
      );
      await new Promise((r) => setTimeout(r, 2_000));
      expect(passTimes(runId)).toHaveLength(5);
      expect((await runStub(runId).getState()).status).toBe("canceled");
    } finally {
      await cleanUp(ns(), runIds);
    }
  });

  it("comes back on its own alarm after its object resets", { timeout: 60_000 }, async () => {
    setTimeCompression(10);
    appControl.rejectAll = true;
    const runIds: RunId[] = [];
    try {
      const { runId } = await enqueue("app-n-steps", { n: 1 });
      runIds.push(runId);
      // Pass 7 is 6 s away (the 60 s step, compressed).
      await failedPass(ns(), runId, 6);
      await resetObject(runStub(runId) as unknown as DurableObjectStub);
      appControl.rejectAll = false;
      const done = await waitFor(
        async () => await runStub(runId).getState(),
        (s) => s.status === "completed",
        15_000
      );
      expect(done.output).toBe(payload(1));
      const times = passTimes(runId);
      expect(times).toHaveLength(7);
      expectOnTheLadder(times, 10);
      await waitFor(
        async () => await queue().stats(),
        (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
      );
    } finally {
      await cleanUp(ns(), runIds);
    }
  });

  it("is started again by its queue's parked sweep after its storage is lost", { timeout: 60_000 }, async () => {
    // The run's alarm goes with its storage, so only its queue can bring it
    // back: the item is parked until the retry, and the parked sweep starts
    // it once it is a grace (60 s, 6 s compressed) past that.
    setTimeCompression(10);
    appControl.rejectAll = true;
    const runIds: RunId[] = [];
    try {
      const { runId } = await enqueue("app-n-steps", { n: 1 });
      runIds.push(runId);
      // Pass 6 is 1.5 s away.
      await failedPass(ns(), runId, 5);
      const raw = runStub(runId) as unknown as DurableObjectStub;
      await runInDurableObject(raw, async (_i, state) => {
        await state.storage.deleteAlarm();
        await state.storage.deleteAll();
        await state.storage.sync();
      });
      await resetObject(raw);
      const lostAt = Date.now();
      expect((await itemOf(runId))?.state).toBe("parked");
      appControl.rejectAll = false;
      await waitFor(
        async () => await queue().stats(),
        (s) => s.executing === 0 && s.pending === 0 && s.parked === 0,
        20_000
      );
      const times = passTimes(runId);
      expect(times).toHaveLength(6);
      // A pass of a new run, not the lost one's sixth, and not before the sweep.
      expect(appControl.calls.filter((call) => call.runId === runId).at(-1)!.pass).toBe(1);
      expect(times[5]! - lostAt).toBeGreaterThanOrEqual(6_000);
      expect((await runStub(runId).getState()).status).toBe("completed");
    } finally {
      await cleanUp(ns(), runIds);
    }
  });
});

/** Reset the object: its instance goes, and every call after it gets a new one. */
async function resetObject(raw: DurableObjectStub): Promise<void> {
  await runInDurableObject(raw, async (_i, state) => {
    try {
      state.abort("reset while backed off");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}
