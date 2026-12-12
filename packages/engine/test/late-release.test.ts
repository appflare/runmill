/**
 * A release that lands after its run was already woken and put back in line.
 *
 * A run that parks gives its slot back with `release`, inside a retry. A copy
 * whose first attempt landed and whose reply was lost arrives again, and in
 * the gap the run's token can complete: the run wakes, asks its queue for a
 * slot, finds the lane full, and its item goes back in line as `pending`.
 * The late copy used to park that item. Nothing dispatches a parked item that
 * has no resume time, the run had already consumed its wake, and it waited
 * forever. The copy is delivered by hand here so the interleaving is exact.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectTouchedQueuesInStep, touchQueue } from "./lanes";
import {
  chaosFaults,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { counters, passHold, slotHold } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_LOST: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  release(
    runId: RunId,
    resumeAt?: number,
    pendingVersion?: boolean,
    pass?: undefined,
    lease?: number
  ): Promise<{ tracked: boolean; pendingVersion: boolean }>;
  acquire(runId: RunId): Promise<number | boolean>;
  requeuePendingVersion(runId: RunId): Promise<{ tracked: boolean }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  resume(args?: { lease?: number }): Promise<void>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `late${++uniq}`;
  slotHold.release = undefined;
  passHold.holdPass = 0;
  passHold.passes = new Map();
  passHold.release = undefined;
  passHold.reached = undefined;
});
// Every queue a test used ends with lane records that agree with its items.
afterEach(() => expectTouchedQueuesInStep());
afterEach(() => {
  setChaosInjector(testEnv, undefined);
  slotHold.release?.();
});

/** The lease this namespace is configured with. */
const LEASE_MS = 12_000;
/**
 * How long the gate's park-time release keeps its reply back. Long enough
 * that a loaded machine still gets the gate admitted inside it.
 */
const RELEASE_TAIL_MS = 6_000;
/**
 * The bound that shows a run came back without the lease watchdog: measured
 * from when its current lease was taken, the watchdog cannot act before
 * `LEASE_MS`, so anything under this was something else.
 */
const BEFORE_WATCHDOG_MS = LEASE_MS - 1_000;

// A twelve second lease, so nothing here is rescued by the lease watchdog
// inside the window the test waits.
const ns = () => env.RUNMILL_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);
const queue = () => stub<QueueStub>(touchQueue(queueDOName(testEnv, "solo"), ns()));
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));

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

describe("a late release after a denied wake", () => {
  it("leaves the item in line, and the run completes", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");

    // Hold the single slot, then wake the gate into the full lane.
    const holdsBefore = counters["hold-slot.runs"] ?? 0;
    await queue().enqueue({ env: testEnv, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => counters["hold-slot.runs"] ?? 0, (n) => n > holdsBefore);
    expect(
      await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
        env: testEnv,
        key: token,
        resultJson: payload({ ok: true }),
      })
    ).toBe(true);
    await waitFor(async () => await queue().stats(), (s) => s.pending === 1 && s.executing === 1);

    // The duplicate of the gate's park-time release arrives now.
    const reply = await queue().release(runId, undefined, false);
    expect(reply.tracked).toBe(true);
    const after = await queue().stats();
    expect(after.pending).toBe(1);
    expect(after.parked).toBe(0);

    // The slot frees and the line hands it to the gate.
    slotHold.release?.();
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      10_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });

  it("still parks an item that is executing or already parked", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    // A repeat on a parked item re-parks it, and a `pending-version` release
    // is confirmed: the run's own re-release path depends on both.
    expect(await queue().release(runId, undefined, true)).toEqual({ tracked: true, pendingVersion: true });
    expect((await queue().stats()).parked).toBe(1);
  });
});

describe("a slot granted to a run that woke itself", () => {
  it("starts a new lease", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    // The stamp from the admission that started the gate, made old. A lease
    // that old reads as expired to the next dispatch, which would kick a run
    // that had only just been given its slot.
    const leasedAt = (set?: number) =>
      runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
        if (set !== undefined) {
          state.storage.sql.exec(`UPDATE queue_item SET leased_at = ? WHERE run_id = ?`, set, runId);
        }
        const row = state.storage.sql
          .exec(`SELECT state, leased_at FROM queue_item WHERE run_id = ?`, runId)
          .toArray()[0];
        return { state: String(row?.state), leasedAt: Number(row?.leased_at) };
      });
    const old = Date.now() - 10 * LEASE_MS;
    expect((await leasedAt(old)).leasedAt).toBe(old);

    // The grant answers with its lease number, which a run on older code
    // reads as `true`.
    const reply = await queue().acquire(runId);
    expect(typeof reply).toBe("number");
    expect(reply).toBeGreaterThan(old);
    const granted = await leasedAt();
    expect(granted.state).toBe("executing");
    expect(granted.leasedAt).toBeGreaterThan(old + 9 * LEASE_MS);

    // Let the gate finish so the item leaves the queue.
    await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
      env: testEnv,
      key: token,
      resultJson: payload({ ok: true }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
  });
});

describe("a run reset after it was handed a completion and before it applied it", () => {
  it("comes back and takes the completion again", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const tokenObj = stub<TokenStub>(tokenDOName(testEnv, token));
    // The completion is there before the gate parks, so the gate is handed it
    // as it registers.
    expect(
      await tokenObj.completeTokenById({ env: testEnv, key: token, resultJson: payload({ ok: true }) })
    ).toBe(true);
    // The park-time release lands and holds its reply back, which keeps the
    // pass between being handed the completion and applying it.
    setChaosInjector(testEnv, {
      seed: 11,
      rate: 1,
      methods: ["release"],
      targets: [queueDOName(testEnv, "solo")],
      modes: ["delay-after"],
      delayMs: RELEASE_TAIL_MS,
      maxFaults: 1,
    });
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual(["release:delay-after"]);
    // The object goes away with the pass still waiting on that reply. Its
    // item is parked, and the wait it parked on has no timeout.
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      state.abort("reset in the park");
    }).catch(() => undefined);

    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 10_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });
});

describe("a resume admitted while the run's last pass is still releasing", () => {
  /**
   * The gate parks and its release lands, but the reply is held back, so the
   * pass that parked is still in flight. In that window the gate's token
   * completes into a full lane (the wake is denied and the item waits in
   * line), the slot frees, and the queue admits the gate and resumes it. The
   * pass in flight used to turn that resume away and ask for nothing after
   * it, and the lost-dispatch sweep then found the lease noted and took the
   * dispatch as landed, so only the lease timeout brought the gate back.
   */
  async function admitDuringReleaseTail(
    opts: { loseResume?: boolean } = {}
  ): Promise<{ runId: RunId; token: string; landedAt: number; admittedAt: number }> {
    setChaosInjector(
      testEnv,
      opts.loseResume
        ? {
            // Seed 42 draws `delay-after` for the release and then `before`
            // for each of the three attempts at the admission's resume, so
            // that dispatch never arrives at all.
            seed: 42,
            rate: 1,
            methods: ["release", "resume"],
            modes: ["delay-after", "before"],
            delayMs: RELEASE_TAIL_MS,
            maxFaults: 4,
          }
        : {
            seed: 11,
            rate: 1,
            methods: ["release"],
            targets: [queueDOName(testEnv, "solo")],
            modes: ["delay-after"],
            delayMs: RELEASE_TAIL_MS,
            maxFaults: 1,
          }
    );
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    // The release landed; its reply is still on the way back.
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    const landedAt = Date.now();
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual(["release:delay-after"]);

    const holdsBefore = counters["hold-slot.runs"] ?? 0;
    await queue().enqueue({ env: testEnv, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => counters["hold-slot.runs"] ?? 0, (n) => n > holdsBefore);
    expect(
      await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
        env: testEnv,
        key: token,
        resultJson: payload({ ok: true }),
      })
    ).toBe(true);
    await waitFor(async () => await queue().stats(), (s) => s.pending === 1 && s.executing === 1);
    slotHold.release?.();
    // The line hands the slot to the gate.
    await waitFor(async () => await queue().stats(), (s) => s.pending === 0 && s.executing === 1);
    const admittedAt = Date.now();
    // All of that happened inside the release's tail, or the test proves
    // nothing: the resume reached a pass that was still finishing its park.
    expect(admittedAt - landedAt).toBeLessThan(RELEASE_TAIL_MS - 500);
    expect((await runStub(runId).getState()).status).toBe("waiting");
    return { runId, token, landedAt, admittedAt };
  }

  it("runs the gate once that pass yields, not a lease later", { timeout: 60_000 }, async () => {
    const { runId, token, admittedAt } = await admitDuringReleaseTail();
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 10_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    // Back once the release's reply arrived, before a lease after the
    // admission, which is when the stale-lease sweep would have re-kicked it.
    expect(Date.now() - admittedAt).toBeLessThan(BEFORE_WATCHDOG_MS);
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });

  it("still runs the gate when a late copy of that release parks its admitted item", { timeout: 60_000 }, async () => {
    const { runId, token } = await admitDuringReleaseTail();
    // The usual shape of a duplicate: the first attempt landed, its reply was
    // lost, and the retry arrives now. It parks the item the admission just
    // made executing, with no resume time, which neither the lease watchdog
    // nor the parked sweep looks at.
    const reply = await queue().release(runId, undefined, false);
    expect(reply.tracked).toBe(true);
    expect((await queue().stats()).parked).toBe(1);

    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 5_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });

  it("rescues the gate when the admission's resume is lost during that tail", { timeout: 60_000 }, async () => {
    // The lost-dispatch sweep asks the run whether a pass opened for the
    // admission. The pass in flight has already given its slot back, so it
    // is no answer, and the sweep's resume is kept for when it yields.
    const { runId, token, admittedAt } = await admitDuringReleaseTail({ loseResume: true });
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 10_000
    );
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual([
      "release:delay-after",
      "resume:before",
      "resume:before",
      "resume:before",
    ]);
    expect(done.output).toBe(payload(`gated:${token}`));
    expect(Date.now() - admittedAt).toBeLessThan(BEFORE_WATCHDOG_MS);
  });
});

/**
 * Releases carry the lease of the pass that sends them.
 *
 * The queue gives every admission, re-dispatch, and granted slot a new lease
 * number, and the run's pass hands it back on its release. A copy of a
 * release that arrives after the queue let the run in again carries an older
 * number than the item now holds, and parks nothing: before, it parked the
 * item under the newer pass, which freed that pass's slot for another run
 * (the lane then ran one over its limit) and could leave the run parked with
 * nothing to bring it back.
 */
describe("a late release from an earlier lease", () => {
  const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
  /** The queue's record of one item, read from its storage. */
  const itemOf = (runId: RunId) =>
    runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      const row = state.storage.sql
        .exec(
          `SELECT state, dispatch_lease, resume_at, pending_version FROM queue_item WHERE run_id = ?`,
          runId
        )
        .toArray()[0];
      if (row === undefined) return undefined;
      return {
        state: String(row.state),
        lease: num(row.dispatch_lease),
        resumeAt: num(row.resume_at),
        pendingVersion: num(row.pending_version) === 1,
      };
    });
  /** Whether the queue has acknowledged the item's current dispatch. */
  const ackOf = (runId: RunId) =>
    runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) =>
      num(state.storage.sql.exec(`SELECT dispatch_ack FROM queue_item WHERE run_id = ?`, runId).toArray()[0]?.dispatch_ack)
    );
  /** The run row's `pass_lease`: the pass number and the lease it holds. */
  const passLeaseOf = (runId: RunId) =>
    runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      const v = state.storage.sql.exec(`SELECT pass_lease AS value FROM run`).toArray()[0]?.value;
      if (v === undefined || v === null) return undefined;
      const [pass, lease] = String(v).split(":");
      return { pass: Number(pass), lease: lease ? Number(lease) : undefined };
    });
  /** The highest lease the run has noted a dispatch for. */
  const notedOf = (runId: RunId) =>
    runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) =>
      num(state.storage.sql.exec(`SELECT dispatch_lease AS value FROM run`).toArray()[0]?.value)
    );
  /** Stop the run's pass numbered `pass` inside the `gate-hold` body. */
  const holdPassAt = (pass: number) => {
    let open!: () => void;
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    passHold.holdPass = pass;
    passHold.reached = () => reached();
    passHold.release = new Promise<void>((r) => (open = r));
    return { reached: at, open };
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
  /** Park a run on its token and return the lease it parked under. */
  const parked = async (taskId: string, token: string) => {
    const { runId } = await enqueue(taskId, { token });
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    const item = (await itemOf(runId))!;
    expect(item.state).toBe("parked");
    expect(item.lease).toBeGreaterThan(0);
    return { runId, lease: item.lease! };
  };
  const drained = () =>
    waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );

  it("does not park the newer pass, and the lane keeps its limit", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(2);
    const { runId, lease: first } = await parked("gate-hold", token);

    // The token completes, the run is granted its slot again, and the new
    // pass stops inside the body with the slot held. The completion returns
    // only once the pass it woke is done.
    const completing = complete(token);
    await hold.reached;
    const now = (await itemOf(runId))!;
    expect(now.state).toBe("executing");
    expect(now.lease).toBeGreaterThan(first);

    // The late copy of the first pass's park-time release.
    expect((await queue().release(runId, undefined, false, undefined, first)).tracked).toBe(true);
    expect((await itemOf(runId))!.state).toBe("executing");

    // The lane is still full, so another run waits its turn.
    const other = await enqueue("simple", { n: 21 });
    await new Promise((r) => setTimeout(r, 300));
    expect(await queue().stats()).toMatchObject({ executing: 1, pending: 1, parked: 0 });

    hold.open();
    await completing;
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed"
    );
    expect(done.output).toBe(payload(`held:${token}`));
    await waitFor(async () => (await runStub(other.runId).getState()).status, (s) => s === "completed");
    await drained();
  });

  it("keeps the resume time a newer pass parked with", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId, lease: first } = await parked("gate", token);
    // A newer pass is granted the slot and parks with a resume time.
    const granted = await queue().acquire(runId);
    expect(typeof granted).toBe("number");
    expect(granted as number).toBeGreaterThan(first);
    const resumeAt = Date.now() + 10 * 60_000;
    await queue().release(runId, resumeAt, false, undefined, granted as number);
    expect(await itemOf(runId)).toMatchObject({ state: "parked", resumeAt });

    // The late copy of the earlier park, with no resume time, changes nothing.
    await queue().release(runId, undefined, false, undefined, first);
    expect(await itemOf(runId)).toMatchObject({ state: "parked", resumeAt });

    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await drained();
  });

  it("a pass that outlives its lease parks under the lease that replaced it", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(1);
    const { runId } = await enqueue("gate-hold", { token });
    await hold.reached;
    const first = (await itemOf(runId))!;
    expect(first.state).toBe("executing");

    // The pass is only slow, but its lease runs out: the queue re-dispatches
    // the run under a new lease, and the pass in flight serves that dispatch.
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(
        `UPDATE queue_item SET leased_at = leased_at - ? WHERE run_id = ?`,
        2 * LEASE_MS,
        runId
      );
    });
    expect(await runDurableObjectAlarm(queue() as unknown as DurableObjectStub)).toBe(true);
    const redispatchedAt = Date.now();
    const second = (await itemOf(runId))!;
    expect(second.lease).toBeGreaterThan(first.lease!);
    await waitFor(() => notedOf(runId), (n) => n !== undefined && n >= second.lease!);

    // Its park lands under the new lease. Held to the old one, it would be
    // taken for a late copy, and the item would stay executing with nothing
    // running it until the new lease ran out as well, and a second pass
    // would park it.
    hold.open();
    await waitFor(
      async () => await queue().stats(),
      (s) => s.parked === 1 && s.executing === 0,
      BEFORE_WATCHDOG_MS
    );
    expect(Date.now() - redispatchedAt).toBeLessThan(BEFORE_WATCHDOG_MS);
    expect(passHold.passes.get(runId)).toBe(1);

    await complete(token);
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed"
    );
    expect(done.output).toBe(payload(`held:${token}`));
    await drained();
  });

  it("rescues the run when the re-dispatch that replaced a slow pass's lease is lost", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(1);
    const { runId } = await enqueue("gate-hold", { token });
    await hold.reached;
    const first = (await itemOf(runId))!;

    // The lease runs out on the slow pass, and every attempt at the resume the
    // re-dispatch sends is lost, so the pass never learns of the new lease.
    setChaosInjector(testEnv, {
      seed: 7,
      rate: 1,
      methods: ["resume"],
      targets: [runDOName(testEnv, runId)],
      modes: ["before"],
      maxFaults: 3,
    });
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(
        `UPDATE queue_item SET leased_at = leased_at - ? WHERE run_id = ?`,
        2 * LEASE_MS,
        runId
      );
    });
    expect(await runDurableObjectAlarm(queue() as unknown as DurableObjectStub)).toBe(true);
    const redispatchedAt = Date.now();
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 3);
    expect((await itemOf(runId))!.lease).toBeGreaterThan(first.lease!);

    // The pass parks under the lease it knows, which the queue has replaced,
    // so the park is set aside and the item stays executing with nothing
    // running it. The lost-dispatch sweep finds that out, as it does for any
    // dispatch, rather than the next lease timeout a whole lease later: it
    // resumes the run for a second pass. On a slow machine the sweep may ask
    // before the hold opens, and then hands the pass the new lease instead
    // (see the next test), so its park lands and there is no second pass.
    hold.open();
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0, BEFORE_WATCHDOG_MS);
    expect(Date.now() - redispatchedAt).toBeLessThan(BEFORE_WATCHDOG_MS);
    expect(passHold.passes.get(runId)).toBeLessThanOrEqual(2);

    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await drained();
  });

  it("parks a slow pass under the lease the lost-dispatch sweep asked about", { timeout: 60_000 }, async () => {
    // As above, but the sweep asks while the slow pass is still running. The
    // run answers that the dispatch reached a pass, so the queue never sends
    // the resume that would have told the pass its new lease: the answer has
    // to raise the pass's lease itself, or its park is set aside and the item
    // stays executing with nothing running it until the lease runs out again.
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(1);
    const { runId } = await enqueue("gate-hold", { token });
    await hold.reached;
    const first = (await itemOf(runId))!;
    setChaosInjector(testEnv, {
      seed: 7,
      rate: 1,
      methods: ["resume"],
      targets: [runDOName(testEnv, runId)],
      modes: ["before"],
      maxFaults: 3,
    });
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(
        `UPDATE queue_item SET leased_at = leased_at - ? WHERE run_id = ?`,
        2 * LEASE_MS,
        runId
      );
    });
    expect(await runDurableObjectAlarm(queue() as unknown as DurableObjectStub)).toBe(true);
    const redispatchedAt = Date.now();
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 3);
    const second = (await itemOf(runId))!;
    expect(second.lease).toBeGreaterThan(first.lease!);

    // The sweep reads the run about a second later and acknowledges the
    // dispatch, with the pass still held.
    await waitFor(() => ackOf(runId), (a) => a === 1, LEASE_MS / 2);
    expect(passHold.passes.get(runId)).toBe(1);

    hold.open();
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0, BEFORE_WATCHDOG_MS);
    expect(Date.now() - redispatchedAt).toBeLessThan(BEFORE_WATCHDOG_MS);
    // The park came from the slow pass itself, not from one a lease
    // re-dispatch ran after it.
    expect(passHold.passes.get(runId)).toBe(1);
    expect((await itemOf(runId))!.lease).toBe(second.lease);

    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await drained();
  });

  it("a pass the parked sweep re-kicks holds a lease, so its late release cannot park a newer pass", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(3);
    const { runId, lease: first } = await parked("gate-hold", token);
    // A timed wait whose alarm was lost: the item is past its resume time, and
    // the parked sweep re-kicks the run. Its pass parks on the token again.
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(`UPDATE queue_item SET resume_at = ? WHERE run_id = ?`, Date.now() - 10 * 60_000, runId);
    });
    expect(await runDurableObjectAlarm(queue() as unknown as DurableObjectStub)).toBe(true);
    await waitFor(async () => passHold.passes.get(runId), (n) => n === 2);
    await waitFor(async () => await itemOf(runId), (i) => i?.state === "parked" && i.resumeAt === undefined);
    const swept = await passLeaseOf(runId);
    expect(swept?.pass).toBe(2);

    // A newer pass is granted the slot and holds it.
    const granted = await queue().acquire(runId);
    expect(typeof granted).toBe("number");
    const resuming = runStub(runId).resume({ lease: granted as number });
    await hold.reached;

    // A copy of the re-kicked pass's release, delivered late, carries the
    // lease that pass held. It parks nothing: the newer pass keeps its slot.
    await queue().release(runId, undefined, false, undefined, swept?.lease);
    expect(await itemOf(runId)).toMatchObject({ state: "executing", lease: granted });
    expect(swept?.lease).toBeGreaterThan(first);

    hold.open();
    await resuming;
    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await drained();
  });

  it("a slot asked for while the item still holds it gets a new lease", { timeout: 60_000 }, async () => {
    // Pass 1 parks, but every attempt at its release fails, so the item stays
    // executing under pass 1's lease. The token then completes, the run asks
    // for its slot, which the item still holds, and pass 2 runs on it. Under
    // the same lease, a copy of pass 1's release delivered late could not be
    // told from pass 2's own and would give pass 2's slot away.
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(2);
    setChaosInjector(testEnv, {
      seed: 9,
      rate: 1,
      methods: ["release"],
      targets: [queueDOName(testEnv, "solo")],
      modes: ["before"],
      maxFaults: 3,
    });
    const { runId } = await enqueue("gate-hold", { token });
    await waitFor(async () => chaosFaults(testEnv).length, (n) => n === 3);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");
    const first = (await itemOf(runId))!;
    expect(first.state).toBe("executing");

    const completing = complete(token);
    await hold.reached;
    await queue().release(runId, undefined, false, undefined, first.lease);
    expect((await itemOf(runId))!.state).toBe("executing");
    expect(await queue().stats()).toMatchObject({ executing: 1, parked: 0 });
    expect((await itemOf(runId))!.lease).toBeGreaterThan(first.lease!);

    hold.open();
    await completing;
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    expect(passHold.passes.get(runId)).toBe(2);
    await drained();
  });

  it("does not park the pass that runs after the run object is reset", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const hold = holdPassAt(2);
    // The park-time release lands and its reply is held back, so the pass is
    // still in flight when the object goes away.
    setChaosInjector(testEnv, {
      seed: 11,
      rate: 1,
      methods: ["release"],
      targets: [queueDOName(testEnv, "solo")],
      modes: ["delay-after"],
      delayMs: RELEASE_TAIL_MS,
      maxFaults: 1,
    });
    const { runId, lease: first } = await parked("gate-hold", token);
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      state.abort("reset in the park");
    }).catch(() => undefined);

    // The new instance takes the completion and runs a pass on a new slot.
    const completing = complete(token);
    await hold.reached;
    expect((await itemOf(runId))!.lease).toBeGreaterThan(first);

    // A copy of the release sent before the reset arrives now.
    await queue().release(runId, undefined, false, undefined, first);
    expect((await itemOf(runId))!.state).toBe("executing");
    expect(await queue().stats()).toMatchObject({ executing: 1, parked: 0 });

    hold.open();
    await completing;
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    expect(passHold.passes.get(runId)).toBe(2);
    await drained();
  });

  it("still confirms a pending-version release", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId, lease: first } = await parked("gate", token);
    expect(typeof (await queue().acquire(runId))).toBe("number");
    // Whatever lease it carries, the mark is applied and confirmed: the run
    // keeps releasing until it is.
    expect(await queue().release(runId, undefined, true, undefined, first)).toEqual({
      tracked: true,
      pendingVersion: true,
    });
    expect(await itemOf(runId)).toMatchObject({ state: "parked", pendingVersion: true });

    // The task is served, so the run goes back in line, parks on its token
    // again, and the completion finishes it.
    expect(await queue().requeuePendingVersion(runId)).toEqual({ tracked: true });
    await waitFor(
      async () => await itemOf(runId),
      (i) => i?.state === "parked" && !i.pendingVersion
    );
    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await drained();
  });
});

/**
 * A rolling deploy puts runs and queue shards on either side of the lease
 * number for a while, and each side must work with the other.
 */
describe("releases across a deploy of the dispatch lease", () => {
  const leaseOf = (runId: RunId) =>
    runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      const v = state.storage.sql
        .exec(`SELECT dispatch_lease FROM queue_item WHERE run_id = ?`, runId)
        .toArray()[0]?.dispatch_lease;
      return v === null || v === undefined ? undefined : Number(v);
    });
  const complete = (token: string) =>
    stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
      env: testEnv,
      key: token,
      resultJson: payload({ ok: true }),
    });

  it("a run on older code: its grant is truthy and its release parks", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    // An older run asks for its slot and reads any truthy answer as a grant.
    const granted = await queue().acquire(runId);
    expect(granted).toBeTruthy();
    expect(typeof granted).toBe("number");
    expect((await queue().stats()).executing).toBe(1);
    // Its release sends no lease, and the item parks as it always did.
    await queue().release(runId, undefined, false);
    expect(await queue().stats()).toMatchObject({ executing: 0, parked: 1 });

    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
  });

  it("an item leased before the number: a new lease is above the stamp it holds", { timeout: 60_000 }, async () => {
    // An item from before storage v28 holds only its lease stamp, which its
    // run noted as the dispatch it served. If the queue's clock has since
    // stepped back, a lease taken from the clock alone would fall below that
    // stamp, and the run would take a lost dispatch for one it served.
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    const ahead = Date.now() + 60 * 60_000;
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(
        `UPDATE queue_item SET dispatch_lease = NULL, leased_at = ? WHERE run_id = ?`,
        ahead,
        runId
      );
    });
    const granted = await queue().acquire(runId);
    expect(typeof granted).toBe("number");
    expect(granted as number).toBeGreaterThan(ahead);
    await queue().release(runId, undefined, false, undefined, granted as number);

    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
  });

  it("a queue on older code: a pass with no lease still parks", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    // The slot is granted, and the run is resumed the way a queue from before
    // the dispatch lease (or the parked sweep) resumes it: with no lease. Its
    // pass parks again, and that release, carrying none, parks the item even
    // though the item holds a lease.
    expect(typeof (await queue().acquire(runId))).toBe("number");
    await runStub(runId).resume();
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1 && s.executing === 0, 5_000);

    // An item an older queue admitted holds no lease: a grant on it answers
    // `true`, as an older queue does, and the run takes that as its slot.
    await runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(
        `UPDATE queue_item SET state = 'executing', dispatch_lease = NULL WHERE run_id = ?`,
        runId
      );
    });
    expect(await leaseOf(runId)).toBeUndefined();
    expect(await queue().acquire(runId)).toBe(true);
    await complete(token);
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });
});
