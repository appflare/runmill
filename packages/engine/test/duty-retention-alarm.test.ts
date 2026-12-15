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
import { editRun, readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}
interface RunStartStub {
  start(args: { env: string; runId: RunId; taskId: string; payload: string; queue?: string }): Promise<unknown>;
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
    it(`clears the run's retry alarm and arms retention on its index shard once every duty has landed (seed ${seed})`, async () => {
      setChaosInjector(testEnv, {
        seed,
        rate: 1,
        methods: ["upsertIndexRun"],
        modes: ["timeout", "delay"],
        delayMs: 1_200,
        maxFaults: 2,
      });
      const runId = `run_01dutyalarm${seed}${uniq}`.padEnd(30, "0") as RunId;
      // Direct start drives the run's own `index` duty so the timeout/delay
      // sequence exercises `#dutyPassOnce` directly.
      await stub<RunStartStub>(runDOName(testEnv, runId)).start({
        env: testEnv,
        runId,
        taskId: "simple",
        payload: superjson.stringify({ n: 3 }),
      });
      const read = () =>
        runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => {
          const run = readRun(state);
          const duties = run?.duties === undefined ? undefined : JSON.stringify(run.duties);
          const pruneAt = Number(run?.pruneAt ?? NaN);
          const shard = run?.indexState?.at as string | undefined;
          return { alarm: await state.storage.getAlarm(), duties, pruneAt, shard };
        });
      const deadline = Date.now() + 15_000;
      for (;;) {
        const s = await read();
        const landed = s.duties !== undefined && JSON.parse(s.duties).p.length === 0;
        if (landed && chaosFaults(testEnv).length >= 2) break;
        if (Date.now() > deadline) throw new Error(`duties never landed: ${JSON.stringify(s)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(chaosFaults(testEnv).map((f) => f.mode)).toEqual(["timeout", "delay"]);
      const after = await read();
      expect(JSON.parse(after.duties!).p).toEqual([]);
      expect(after.alarm).toBeNull();
      const shardAlarm = await runInDurableObject(
        stub<DurableObjectStub>(after.shard!),
        async (_i, state) => await state.storage.getAlarm()
      );
      expect(shardAlarm).not.toBeNull();
      expect(shardAlarm!).toBeLessThanOrEqual(after.pruneAt);
    });
  }
});

/** The run row's duty list, retention time and alarm. */
const readDuties = (runId: RunId) =>
  runInDurableObject(stub<DurableObjectStub>(runDOName(testEnv, runId)), async (_i, state) => {
    const run = readRun(state);
    return {
      alarm: await state.storage.getAlarm(),
      duties: run?.duties as { p: string[]; a: number } | undefined,
      pruneAt: run?.pruneAt as number | undefined,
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

const startDirect = async () => {
  const runId = `run_01dutyret${++uniq}`.padEnd(30, "0") as RunId;
  await stub<RunStartStub>(runDOName(testEnv, runId)).start({
    env: testEnv,
    runId,
    taskId: "simple",
    payload: superjson.stringify({ n: 3 }),
  });
  return runId;
};

describe("retention", () => {
  it("starts with the first duty pass, while a duty that does not land stays owed", async () => {
    setChaosInjector(testEnv, { seed: 1, rate: 1, methods: ["upsertIndexRun"], modes: ["timeout"], maxFaults: 1_000 });
    const runId = await startDirect();
    const s = await until(() => readDuties(runId), (v) => v.pruneAt !== undefined, "retention never started");
    expect(s.duties!.p).toContain("index");
    expect(s.pruneAt! - Date.now()).toBeGreaterThan(60_000);
    setChaosInjector(testEnv, undefined);
  });

});
