/**
 * A child or a batch that settles before the run awaiting it has written the
 * waitpoint entry its completion lands on.
 *
 * The parent creates that entry only once its spawn returns, and the spawn
 * can return late: the queue starts the child inside `enqueueMany` and does
 * more work before it replies, and a batch seal can be answered after its
 * members already ran. A completion that arrives in that gap found no entry,
 * was told nothing was waiting, and the child's notify duty took that answer
 * as discharged. The parent then parked on a token nobody would ever complete.
 *
 * The run now keeps such a completion and applies it when it parks on the
 * token. These tests open the gap on purpose with a `delay-after` fault: the
 * spawn call lands at once and its reply is held back, so the child finishes
 * while the parent is still waiting for that reply.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  batchDOName,
  chaosFaults,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_BATCH: DurableObjectNamespace;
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
  completeWaitpoint(
    tokenId: string,
    resultJson: string,
    opts?: { keepIfEarly?: boolean }
  ): Promise<boolean>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `early${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string, ns: DurableObjectNamespace = env.RUNMILL) =>
  ns.get(ns.idFromName(name)) as unknown as T;
const runStub = (runId: RunId, ns?: DurableObjectNamespace) =>
  stub<RunStub>(runDOName(testEnv, runId), ns);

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
    await new Promise((r) => setTimeout(r, 40));
  }
}

const terminal = (s: RunSnapshot) =>
  s.status === "completed" || s.status === "failed" || s.status === "canceled";

async function start(
  taskId: string,
  payload: unknown,
  ns: DurableObjectNamespace = env.RUNMILL
): Promise<RunId> {
  const { runId } = await stub<QueueStub>(queueDOName(testEnv, taskId), ns).enqueue({
    env: testEnv,
    queue: taskId,
    taskId,
    payload: superjson.stringify(payload),
  });
  return runId;
}

// A new run object creates the table on the first completion it keeps.
const keptRows = (runId: RunId, ns: DurableObjectNamespace = env.RUNMILL) =>
  runInDurableObject(runStub(runId, ns) as unknown as DurableObjectStub, async (_i, state) =>
    state.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'kept_completion'`).toArray().length === 0
      ? []
      : state.storage.sql
          .exec(`SELECT token_id, result FROM kept_completion ORDER BY token_id`)
          .toArray()
          .map((r) => ({ tokenId: String(r.token_id), result: String(r.result) }))
  );

describe("a child that settles before its parent registered the wait", () => {
  it("wakes the parent with the child's result", { timeout: 60_000 }, async () => {
    // The spawn lands at once and its reply is held for three seconds, which
    // is far longer than the child takes to run and report.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["enqueueMany"],
      modes: ["delay-after"],
      delayMs: 3_000,
      maxFaults: 1,
    });
    const parentId = await start("chain-mid", null);
    const parent = await waitFor(() => runStub(parentId).getState(), terminal, 30_000);
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual([
      "enqueueMany:delay-after",
    ]);
    expect(parent.status).toBe("completed");
    expect(superjson.parse(parent.output!)).toBe("mid:leaf");

    // The window really opened: the child had finished before the parent
    // wrote the entry its completion was addressed to.
    const entry = parent.steps.find((s) => s.tokenId?.startsWith("$child:"));
    expect(entry).toBeDefined();
    const childId = entry!.tokenId!.slice("$child:".length) as RunId;
    const child = await runStub(childId).getState();
    expect(child.status).toBe("completed");
    expect(child.finishedAt!).toBeLessThan(entry!.createdAt);

    // Nothing is left kept once the run has settled.
    expect(await keptRows(parentId)).toEqual([]);
  });
});

describe("a batch that settles before its parent registered the wait", () => {
  it("wakes the parent with the batch's totals", { timeout: 60_000 }, async () => {
    setChaosInjector(testEnv, {
      seed: 2,
      rate: 1,
      methods: ["sealBatch"],
      modes: ["delay-after"],
      delayMs: 4_000,
      maxFaults: 1,
    });
    const parentId = await start("batch-echo", { rows: [1, 2] }, env.RUNMILL_BATCH);
    const parent = await waitFor(
      () => runStub(parentId, env.RUNMILL_BATCH).getState(),
      terminal,
      30_000
    );
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["sealBatch"]);
    expect(parent.status).toBe("completed");
    const output = superjson.parse(parent.output!) as {
      total: number;
      succeeded: number;
      outputs: number[];
    };
    expect(output.total).toBe(2);
    expect(output.succeeded).toBe(2);
    expect(output.outputs).toEqual([2, 4]);
    expect(await keptRows(parentId, env.RUNMILL_BATCH)).toEqual([]);
  });
});

describe("a kept batch completion whose push lost its reply", () => {
  /**
   * The batch's push is kept and answered "accepted", but the answer is lost
   * on the way back, so the batch climbs its notify ladder. Once the parent
   * has applied the kept row every push is answered "nothing waiting", and
   * only the parent saying it took the completion, or the parent settling,
   * ends the ladder. The parent used to say so only for a completion it
   * pulled from the batch itself, never for one it kept.
   */
  it("is acknowledged to the batch when the parent applies it", { timeout: 60_000 }, async () => {
    // Seed 491 draws `delay-after` for the seal and then `after` for the
    // batch's first eight pushes: each lands, and each reply is lost, for as
    // long as the parent is still waiting for its seal to return.
    setChaosInjector(testEnv, {
      seed: 491,
      rate: 1,
      methods: ["sealBatch", "completeWaitpoint"],
      modes: ["delay-after", "after"],
      delayMs: 4_000,
      maxFaults: 9,
    });
    const token = `tok-${testEnv}`;
    const parentId = await start("batch-then-gate", { rows: [1, 2], token }, env.RUNMILL_BATCH);
    const parked = await waitFor(
      () => runStub(parentId, env.RUNMILL_BATCH).getState(),
      (s) => s.status === "waiting" && s.steps.some((st) => st.tokenId === token),
      30_000
    );
    const faults = chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`);
    expect(faults[0]).toBe("sealBatch:delay-after");
    // The batch's push reached the parent before its entry existed, and its
    // reply was lost.
    expect(faults[1]).toBe("completeWaitpoint:after");
    const batchStep = parked.steps.find((st) => st.tokenId?.startsWith("$batch:"));
    expect(batchStep?.status).toBe("completed");
    const batchId = batchStep!.tokenId!.slice("$batch:".length);

    const notified = () =>
      runInDurableObject(
        env.RUNMILL_BATCH.get(
          env.RUNMILL_BATCH.idFromName(batchDOName(testEnv, batchId as never))
        ) as unknown as DurableObjectStub,
        async (_i, state) =>
          Number(state.storage.sql.exec(`SELECT notified FROM batch_meta`).toArray()[0]?.notified ?? 0)
      );
    // The parent is still alive, so only its acknowledgement can tell the
    // batch the wake was taken.
    expect(await waitFor(notified, (n) => n === 1, 5_000)).toBe(1);
    expect((await runStub(parentId, env.RUNMILL_BATCH).getState()).status).toBe("waiting");

    // Faults left unspent would land on the gate's own completion.
    setChaosInjector(testEnv, undefined);
    expect(
      await stub<TokenStub>(tokenDOName(testEnv, token), env.RUNMILL_BATCH).completeTokenById({
        env: testEnv,
        key: token,
        resultJson: superjson.stringify({ go: true }),
      })
    ).toBe(true);
    const done = await waitFor(() => runStub(parentId, env.RUNMILL_BATCH).getState(), terminal, 30_000);
    expect(done.status).toBe("completed");
    expect(await keptRows(parentId, env.RUNMILL_BATCH)).toEqual([]);
  });
});

describe("kept completions", () => {
  it("are engine-only, first-wins, and cleared when the run settles", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const runId = await start("gate", { token });
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");
    const run = () => runStub(runId);
    const result = (v: unknown) => superjson.stringify(v);

    // Only an engine caller asking to keep, and only for an engine token.
    expect(await run().completeWaitpoint("$child:run_missing", result({ ok: true }))).toBe(false);
    expect(
      await run().completeWaitpoint("user-token", result({ ok: true }), { keepIfEarly: true })
    ).toBe(false);
    expect(await keptRows(runId)).toEqual([]);

    // Kept, then a repeat with another value is accepted and changes nothing.
    expect(
      await run().completeWaitpoint("$child:run_missing", result({ ok: true, output: 1 }), {
        keepIfEarly: true,
      })
    ).toBe(true);
    expect(
      await run().completeWaitpoint("$child:run_missing", result({ ok: true, output: 2 }), {
        keepIfEarly: true,
      })
    ).toBe(true);
    expect(await keptRows(runId)).toEqual([
      { tokenId: "$child:run_missing", result: result({ ok: true, output: 1 }) },
    ]);

    // A token the run already holds an entry for is never kept: its own
    // pending entry takes the completion as before.
    expect(
      await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
        env: testEnv,
        key: token,
        resultJson: result({ go: true }),
      })
    ).toBe(true);
    const done = await waitFor(() => run().getState(), terminal);
    expect(done.status).toBe("completed");

    // The settled run dropped what it kept, and keeps nothing more.
    expect(await keptRows(runId)).toEqual([]);
    expect(
      await run().completeWaitpoint("$child:run_other", result({ ok: true }), { keepIfEarly: true })
    ).toBe(false);
    expect(await keptRows(runId)).toEqual([]);
  });
});

describe("kept completions at the cap", () => {
  /**
   * A spawn that landed and then threw, or a `triggerAndWait` raced against a
   * wait that parked first, leaves a child whose completion is kept for an
   * entry the run never writes. A long-lived run collects those. At the cap
   * the run used to refuse every new completion, which is the lost early
   * completion all over again; it now drops the oldest kept rows instead.
   */
  it("drops the oldest to keep a new one", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const runId = await start("gate", { token });
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");
    // A thousand orphans, the oldest first, as a long life would leave them.
    // The first is kept by the engine, which creates the table a new run
    // object holds them in; the rest are planted behind it.
    expect(
      await runStub(runId).completeWaitpoint("$child:orphan-0000", superjson.stringify({ ok: true, output: 0 }), {
        keepIfEarly: true,
      })
    ).toBe(true);
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      const sql = state.storage.sql;
      const base = Date.now() - 1_000_000;
      for (let i = 1; i < 1_000; i++) {
        sql.exec(
          `INSERT INTO kept_completion (token_id, result, kept_at) VALUES (?, ?, ?)`,
          `$child:orphan-${String(i).padStart(4, "0")}`,
          superjson.stringify({ ok: true, output: i }),
          // Out of id order on purpose: age, not the id, picks the victim.
          base + (i === 7 ? -1 : i)
        );
      }
    });

    const fresh = superjson.stringify({ ok: true, output: "fresh" });
    expect(
      await runStub(runId).completeWaitpoint("$child:fresh", fresh, { keepIfEarly: true })
    ).toBe(true);
    const rows = await keptRows(runId);
    expect(rows).toHaveLength(1_000);
    expect(rows.find((r) => r.tokenId === "$child:fresh")?.result).toBe(fresh);
    // The oldest went, and only it.
    expect(rows.some((r) => r.tokenId === "$child:orphan-0007")).toBe(false);
    expect(rows.some((r) => r.tokenId === "$child:orphan-0000")).toBe(true);
    expect(rows.some((r) => r.tokenId === "$child:orphan-0999")).toBe(true);

    // A repeat of one it keeps is still first-wins and evicts nothing.
    expect(
      await runStub(runId).completeWaitpoint("$child:fresh", superjson.stringify({ ok: false }), {
        keepIfEarly: true,
      })
    ).toBe(true);
    expect(await keptRows(runId)).toEqual(rows);
  });
});

describe("a kept child completion the cap evicts", () => {
  /**
   * A parent awaiting one child has no other way to learn the child's
   * outcome: the child's notify was answered "kept", so its duty is done.
   * If the cap then evicts that row before the parent parks, the parent used
   * to wait forever. It now asks the child when it parks on a child wait
   * with nothing kept, once it has ever evicted a kept completion.
   */
  it("still wakes the parent awaiting that child", { timeout: 60_000 }, async () => {
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["enqueueMany"],
      modes: ["delay-after"],
      delayMs: 6_000,
      maxFaults: 1,
    });
    const parentId = await start("chain-mid", null);
    // The child finished inside the held reply, and its completion was kept.
    const [real] = await waitFor(
      () => keptRows(parentId),
      (rows) => rows.length === 1,
      5_000
    );
    expect(real!.tokenId.startsWith("$child:")).toBe(true);
    // Fill the cap with newer rows, then one more: the oldest, the real
    // child's, is the one that goes.
    await runInDurableObject(runStub(parentId) as unknown as DurableObjectStub, async (_i, state) => {
      const at = Date.now() + 1_000;
      for (let i = 0; i < 999; i++) {
        state.storage.sql.exec(
          `INSERT INTO kept_completion (token_id, result, kept_at) VALUES (?, ?, ?)`,
          `$child:orphan-${i}`,
          superjson.stringify({ ok: true, output: i }),
          at + i
        );
      }
    });
    expect(
      await runStub(parentId).completeWaitpoint(
        "$child:newest",
        superjson.stringify({ ok: true, output: "x" }),
        { keepIfEarly: true }
      )
    ).toBe(true);
    expect((await keptRows(parentId)).some((r) => r.tokenId === real!.tokenId)).toBe(false);

    const parent = await waitFor(() => runStub(parentId).getState(), terminal, 30_000);
    expect(parent.status).toBe("completed");
    expect(superjson.parse(parent.output!)).toBe("mid:leaf");
  });
});
