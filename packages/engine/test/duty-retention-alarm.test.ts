/**
 * A finished run whose duty pass outlasts the retry alarm standing for it.
 *
 * A finished run works through a list of duties (release the queue slot,
 * notify the parent, arm retention) and arms a retry alarm before each pass.
 * When a pass fails one duty and the pass after it takes longer than that
 * retry, the alarm fires while the pass is still running and is spent. The
 * pass then landed everything and armed nothing, because it armed retention
 * only when its own retry was still the alarm: the run was left with no alarm,
 * and was never pruned or archived.
 *
 * The queue's `finish` is made to time out once and then to answer late, which
 * is that sequence.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chaosFaults, queueDOName, runDOName, setChaosInjector, type RunId } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}
interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
}
let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `dutyalarm${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});
const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;

describe("a duty pass that outlasts the retry alarm standing for it", () => {
  // Seeds whose first two faults are a timeout and then a delay.
  for (const seed of [1, 2]) {
    it(`arms retention once every duty has landed (seed ${seed})`, async () => {
      setChaosInjector(testEnv, {
        seed,
        rate: 1,
        methods: ["finish"],
        modes: ["timeout", "delay"],
        delayMs: 1_200,
        maxFaults: 2,
      });
      const { runId } = await stub<QueueStub>(queueDOName(testEnv, "solo")).enqueue({
        env: testEnv,
        queue: "solo",
        taskId: "simple",
        payload: superjson.stringify({ n: 3 }),
      });
      const read = () =>
        runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => {
          let duties: string | undefined;
          let pruneAt: number | undefined;
          try {
            const row = state.storage.sql.exec(`SELECT duties, prune_at FROM run`).toArray()[0];
            duties = (row?.duties ?? undefined) as string | undefined;
            pruneAt = Number(row?.prune_at ?? NaN);
          } catch {
            // Not created yet.
          }
          return { alarm: await state.storage.getAlarm(), duties, pruneAt };
        });
      const deadline = Date.now() + 15_000;
      for (;;) {
        const s = await read();
        const landed = s.duties !== undefined && JSON.parse(s.duties).p.length === 0;
        if (landed && chaosFaults(testEnv).length >= 2) break;
        if (Date.now() > deadline) throw new Error(`duties never landed: ${JSON.stringify(s)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
      // The sequence this test is about, so a change to how the injector
      // picks a mode fails here instead of passing without testing anything.
      expect(chaosFaults(testEnv).map((f) => f.mode)).toEqual(["timeout", "delay"]);
      const after = await read();
      expect(JSON.parse(after.duties!).p).toEqual([]);
      expect(after.alarm).not.toBeNull();
      expect(after.alarm).toBe(after.pruneAt);
    });
  }
});

/** The run row's duty list, retention time and alarm. */
const readDuties = (runId: RunId) =>
  runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => {
    let row: Record<string, SqlStorageValue> | undefined;
    try {
      row = state.storage.sql.exec(`SELECT duties, prune_at FROM run`).toArray()[0];
    } catch {
      // Not created yet.
    }
    return {
      alarm: await state.storage.getAlarm(),
      duties: row?.duties == null ? undefined : (JSON.parse(String(row.duties)) as { p: string[]; a: number }),
      pruneAt: row?.prune_at == null ? undefined : Number(row.prune_at),
    };
  });

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const enqueueSimple = async () =>
  (
    await stub<QueueStub>(queueDOName(testEnv, "solo")).enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "simple",
      payload: superjson.stringify({ n: 3 }),
    })
  ).runId;

describe("retention", () => {
  it("starts with the first duty pass, while a duty that does not land stays owed", async () => {
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["finish"], modes: ["timeout"], maxFaults: 1_000 });
    const runId = await enqueueSimple();
    const s = await until(() => readDuties(runId), (v) => v.pruneAt !== undefined, "retention never started");
    expect(s.duties!.p).toContain("finish");
    expect(s.pruneAt! - Date.now()).toBeGreaterThan(60_000);
    setChaosInjector(testEnv, undefined);
  });

  it("starts for a run whose list an earlier engine recorded with its old prune duty", async () => {
    const runId = await enqueueSimple();
    await until(() => readDuties(runId), (v) => v.duties?.p.length === 0, "duties never landed");
    // The list as an earlier engine left it: retention still owed as a duty.
    await runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => {
      state.storage.sql.exec(`UPDATE run SET duties = '{"p":["notify","prune"],"a":0}', prune_at = NULL`);
      await state.storage.deleteAlarm();
      try {
        state.abort("reset after a raw edit");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
    await until(
      () => stub<{ getState(): Promise<unknown> }>(runDOName(testEnv, runId)).getState().then(() => readDuties(runId)),
      (v) => v.duties?.p.length === 0,
      "the old list never drained"
    );
    const after = await readDuties(runId);
    expect(after.pruneAt).toBeGreaterThan(Date.now() + 60_000);
    expect(after.alarm).toBe(after.pruneAt);
  });
});
