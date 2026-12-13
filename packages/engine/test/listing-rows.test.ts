/**
 * A run's listing rows (its index row and one row per tag) live exactly as
 * long as its run object does: a deleted run leaves no row, and a kept run
 * keeps its rows.
 *
 * Retention runs on `RUNMILL_PRUNE`, which keeps completed runs 300 ms and
 * failed runs 600 ms. Nothing on an index shard or a tag object decides that
 * a row has expired: a finished run kept past that period, whatever keeps it,
 * stays listed, and a run is not deleted until its rows are. Environment
 * destroys run on `RUNMILL_DESTROY`, where the destroyer removes the rows of
 * the runs it deleted, and only those.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chaosFaults,
  DEFAULT_INDEX_BUCKET_MS,
  destroyerDOName,
  indexDOName,
  queueDOName,
  runDOName,
  setChaosInjector,
  tagDOName,
  type DestroyProgress,
  type IndexRow,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { setAlarmFault } from "../src/test-hooks";
import { editRun, readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_PRUNE: DurableObjectNamespace;
    RUNMILL_DESTROY: DurableObjectNamespace;
  }
}

type NS = DurableObjectNamespace;
const prune = () => env.RUNMILL_PRUNE;
const named = (name: string, ns: NS = prune()) => ns.get(ns.idFromName(name));

let seq = 0;
const chaosEnvs: string[] = [];
afterEach(() => {
  for (const e of chaosEnvs.splice(0)) setChaosInjector(e, undefined);
  setAlarmFault(undefined);
});

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timeout; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const stateOf = (envName: string, runId: RunId, ns: NS = prune()) =>
  (named(runDOName(envName, runId), ns) as unknown as { getState(): Promise<RunSnapshot> }).getState();

/** Start `runId` through queue `pq`, with `tags`, and wait for it to complete. */
async function completed(envName: string, runId: RunId, tags: string[] = [], ns: NS = prune()): Promise<void> {
  const queue = named(queueDOName(envName, "pq"), ns) as unknown as {
    enqueue(item: {
      env: string;
      queue: string;
      taskId: string;
      payload: string;
      runId: RunId;
      tags?: string[];
    }): Promise<{ runId: RunId }>;
  };
  await queue.enqueue({ env: envName, queue: "pq", taskId: "simple", payload: superjson.stringify({ n: 1 }), runId, tags });
  await waitFor(
    () => stateOf(envName, runId, ns),
    (s) => s.status === "completed"
  );
}

/** Run ids on an index shard or a tag object. */
const rowsOn = (name: string, ns: NS = prune()) =>
  runInDurableObject(named(name, ns), async (_i, state) => {
    const tables = state.storage.sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'index_run'`)
      .toArray();
    if (tables.length === 0) return [];
    return state.storage.sql
      .exec(`SELECT run_id FROM index_run`)
      .toArray()
      .map((r) => String(r.run_id));
  });

/** The run's record, or undefined once its storage is gone. */
const recordOf = (envName: string, runId: RunId, ns: NS = prune()) =>
  runInDurableObject(named(runDOName(envName, runId), ns), async (_i, state) => readRun(state));

/** The run's record and alarm, read together. */
const keptOf = (envName: string, runId: RunId) =>
  runInDurableObject(named(runDOName(envName, runId)), async (_i, state) => ({
    status: readRun(state)?.status,
    alarm: (await state.storage.getAlarm()) ?? 0,
  }));

/** Where the run's index row is: its shard's name and key. */
async function shardOf(envName: string, runId: RunId, ns: NS = prune()): Promise<{ name: string; key: string }> {
  const name = (await recordOf(envName, runId, ns))!.indexState.at as string;
  return { name, key: name.split(":").slice(-2).join(":") };
}

/** Whether the run is on its index shard and on its tag object. */
async function listed(envName: string, runId: RunId, tag: string, ns: NS = prune()) {
  const shard = await shardOf(envName, runId, ns);
  return {
    index: (await rowsOn(shard.name, ns)).includes(runId),
    tag: (await rowsOn(tagDOName(envName, tag), ns)).includes(runId),
  };
}

/** A write to the shard and to the tag, from a run that is still live. */
async function writeAlongside(envName: string, shard: { name: string; key: string }, tag: string): Promise<void> {
  const live: IndexRow = {
    runId: `run_01listingrowslive${++seq}`.padEnd(30, "0") as RunId,
    taskId: "simple",
    status: "running",
    createdAt: Date.now(),
    listedAt: Date.now(),
    updatedAt: Date.now(),
  };
  await (named(shard.name) as unknown as {
    upsertIndexRun(a: { env: string; key: string; row: IndexRow }): Promise<void>;
  }).upsertIndexRun({ env: envName, key: shard.key, row: live });
  await (named(tagDOName(envName, tag)) as unknown as {
    upsertTagRun(a: { env: string; key: string; row: IndexRow }): Promise<void>;
  }).upsertTagRun({ env: envName, key: tag, row: live });
}

/** Reset the object, so the next call meets a new instance. */
const reset = (name: string, ns: NS = prune()) =>
  runInDurableObject(named(name, ns), async (_i, state) => {
    try {
      state.abort("reset");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});

describe("a finished run kept past its retention period", () => {
  it("stays listed while its archive refuses it, though its shard is written past its retention", async () => {
    const envName = `rows-archive-${++seq}`;
    const runId = `run_01rowsarchive${seq}`.padEnd(30, "0") as RunId;
    const tag = "kept";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The archive refuses every summary, so the run's prune keeps the run.
      let refused = 0;
      await runInDurableObject(named(runDOName(envName, runId)), async (instance) => {
        const self = instance as unknown as { env: Record<string, unknown> };
        self.env = {
          ...self.env,
          R2_ARCHIVE: {
            put: async () => {
              refused++;
              throw new Error("the archive is down");
            },
          },
        };
      });
      await completed(envName, runId, [tag]);
      const shard = await shardOf(envName, runId);
      await waitFor(async () => refused, (n) => n > 0);
      await sleep(400);
      const kept = await runInDurableObject(named(runDOName(envName, runId)), async (_i, state) => ({
        status: readRun(state)?.status,
        pruneAt: readRun(state)?.pruneAt as number,
        alarm: await state.storage.getAlarm(),
      }));
      expect(kept.status).toBe("completed");
      expect(kept.pruneAt).toBeLessThan(Date.now());
      expect(kept.alarm).toBeGreaterThan(Date.now() + 30 * 60_000);

      await writeAlongside(envName, shard, tag);
      expect(await rowsOn(shard.name)).toContain(runId);
      expect(await rowsOn(tagDOName(envName, tag))).toContain(runId);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("a run's prune", () => {
  for (const method of ["deleteIndexRun", "deleteTagRun"] as const) {
    it(`keeps the run listed when its ${method === "deleteIndexRun" ? "index" : "tag"} row cannot be deleted, and deletes it all once it can`, async () => {
      const envName = `rows-${method}-${++seq}`;
      const runId = `run_01rowsdelete${seq}`.padEnd(30, "0") as RunId;
      const tag = "held";
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        // Every delete of this kind fails, through its retries.
        chaosEnvs.push(envName);
        setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: [method] });
        await completed(envName, runId, [tag]);
        // The prune has tried the delete through its retries, and finished.
        await waitFor(async () => chaosFaults(envName).length, (n) => n >= 3);
        await sleep(200);
        const kept = await keptOf(envName, runId);
        expect(kept.status).toBe("completed");
        expect(kept.alarm).toBeGreaterThan(Date.now() + 30 * 60_000);
        // A kept run keeps both its rows: a tag row deleted before the index
        // delete failed is written back.
        expect(await listed(envName, runId, tag)).toEqual({ index: true, tag: true });

        // The deletes go through again; the retry deletes the run.
        const shard = await shardOf(envName, runId);
        setChaosInjector(envName, undefined);
        expect(await runDurableObjectAlarm(named(runDOName(envName, runId)))).toBe(true);
        expect(await recordOf(envName, runId)).toBeUndefined();
        expect(await rowsOn(shard.name)).not.toContain(runId);
        expect(await rowsOn(tagDOName(envName, tag))).not.toContain(runId);
      } finally {
        errors.mockRestore();
      }
    });
  }

  it("keeps the run listed when its index row is deleted but every answer is lost", async () => {
    const envName = `rows-lost-${++seq}`;
    const runId = `run_01rowslost${seq}`.padEnd(30, "0") as RunId;
    const tag = "lost";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Each delete lands on the shard, and its answer does not come back.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["after-retry"], methods: ["deleteIndexRun"] });
      await completed(envName, runId, [tag]);
      await waitFor(async () => chaosFaults(envName).length, (n) => n >= 3);
      await sleep(200);
      expect((await keptOf(envName, runId)).status).toBe("completed");
      expect(await listed(envName, runId, tag)).toEqual({ index: true, tag: true });
    } finally {
      errors.mockRestore();
    }
  });

  it("deletes the index row last, so a run whose rows cannot be written back is still found by it", async () => {
    const envName = `rows-order-${++seq}`;
    const runId = `run_01rowsorder${seq}`.padEnd(30, "0") as RunId;
    const tag = "order";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // The prune is held until the faults below are in place.
    setAlarmFault(envName);
    try {
      await completed(envName, runId, [tag]);
      const pruneAt = (await waitFor(() => recordOf(envName, runId), (r) => r?.duties?.p.length === 0))!.pruneAt!;
      await sleep(Math.max(0, pruneAt - Date.now()) + 50);
      // The tag delete fails, and so does every write back.
      chaosEnvs.push(envName);
      setChaosInjector(envName, {
        seed: 1,
        rate: 1,
        modes: ["before"],
        methods: ["deleteTagRun", "upsertTagRun", "upsertIndexRun"],
      });
      setAlarmFault(undefined);
      await runDurableObjectAlarm(named(runDOName(envName, runId)));
      expect(chaosFaults(envName).filter((f) => f.method === "deleteTagRun").length).toBe(3);
      expect((await keptOf(envName, runId)).status).toBe("completed");
      // The index delete was never sent.
      expect((await listed(envName, runId, tag)).index).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it("cut off by a reset between its row deletes and deleting the run, runs again and leaves nothing", async () => {
    const envName = `rows-reset-${++seq}`;
    const runId = `run_01rowsreset${seq}`.padEnd(30, "0") as RunId;
    const tag = "cut";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The index delete, the last of the row deletes, lands and its answer
      // is held, which is where the reset falls.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["delay-after"], delayMs: 3_000, methods: ["deleteIndexRun"], maxFaults: 1 });
      await completed(envName, runId, [tag]);
      const shard = await shardOf(envName, runId);
      await waitFor(() => rowsOn(shard.name), (rows) => !rows.includes(runId));
      expect(await rowsOn(tagDOName(envName, tag))).not.toContain(runId);
      expect((await recordOf(envName, runId))?.status).toBe("completed");
      await reset(runDOName(envName, runId));
      // The prune runs again, deletes rows already gone, and deletes the run.
      await waitFor(
        () => recordOf(envName, runId).catch(() => "reopening" as const),
        (r) => r === undefined,
        20_000
      );
      expect(await rowsOn(shard.name)).not.toContain(runId);
      expect(await rowsOn(tagDOName(envName, tag))).not.toContain(runId);
    } finally {
      errors.mockRestore();
    }
  });

  it("leaves an instance that lists the run again if the same run is started on it", async () => {
    const envName = `rows-again-${++seq}`;
    const runId = `run_01rowsagain${seq}`.padEnd(30, "0") as RunId;
    await completed(envName, runId);
    await waitFor(() => recordOf(envName, runId), (r) => r === undefined);
    // The same instance starts the run again; its prune is held this time.
    setAlarmFault(envName);
    await (named(runDOName(envName, runId)) as unknown as {
      start(a: { env: string; runId: RunId; taskId: string; payload: string }): Promise<unknown>;
    }).start({ env: envName, runId, taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    await waitFor(() => recordOf(envName, runId), (r) => r?.status === "completed" && r.duties?.p.length === 0);
    const shard = await shardOf(envName, runId);
    expect(await rowsOn(shard.name)).toContain(runId);
  });
});

describe("a run canceled before it started", () => {
  it("is never listed, so its cancellation record goes with no row behind it", async () => {
    const envName = `rows-cancel-${++seq}`;
    const runId = `run_01rowscancel${seq}`.padEnd(30, "0") as RunId;
    const run = () => named(runDOName(envName, runId));
    expect(await (run() as unknown as { cancel(): Promise<{ canceled: boolean }> }).cancel()).toMatchObject({
      canceled: true,
    });
    // Its record is due now, and its alarm prunes it.
    await runInDurableObject(run(), async (_i, state) => {
      const held = state.storage.kv.get<Record<string, unknown>>("run")!;
      state.storage.kv.put("run", { ...held, pruneAt: Date.now() - 1 });
    });
    expect(await runDurableObjectAlarm(run())).toBe(true);
    expect(await runInDurableObject(run(), async (_i, state) => [...state.storage.kv.list()].length)).toBe(0);
    // No index shard of this hour holds it: only a run that started writes a row.
    const bucket = Math.floor(Date.now() / 3_600_000);
    for (const b of [bucket - 1, bucket]) {
      for (let shard = 0; shard < 4; shard++) expect(await rowsOn(indexDOName(envName, b, shard))).not.toContain(runId);
    }
  });

  it("and then started, is listed as canceled, and its prune leaves no row", async () => {
    const envName = `rows-born-canceled-${++seq}`;
    const runId = `run_01rowsborn${seq}`.padEnd(30, "0") as RunId;
    const tag = "born-canceled";
    const run = () => named(runDOName(envName, runId));
    // Its prune is held until the rows are checked.
    setAlarmFault(envName);
    expect(await (run() as unknown as { cancel(): Promise<{ canceled: boolean }> }).cancel()).toMatchObject({
      canceled: true,
    });
    await (named(queueDOName(envName, "pq")) as unknown as {
      enqueue(item: { env: string; queue: string; taskId: string; payload: string; runId: RunId; tags: string[] }): Promise<unknown>;
    }).enqueue({ env: envName, queue: "pq", taskId: "simple", payload: superjson.stringify({ n: 1 }), runId, tags: [tag] });
    await waitFor(() => recordOf(envName, runId), (r) => r?.status === "canceled" && r.duties?.p.length === 0);
    expect(await listed(envName, runId, tag)).toEqual({ index: true, tag: true });
    const shard = await shardOf(envName, runId);
    // It keeps the cancellation's prune time, days out; that time comes.
    await runInDurableObject(run(), async (_i, state) => {
      editRun(state, (r) => {
        r.pruneAt = Date.now() - 1;
      });
    });
    await reset(runDOName(envName, runId));
    setAlarmFault(undefined);
    await waitFor(
      () =>
        runDurableObjectAlarm(run())
          .catch(() => false)
          .then(() => recordOf(envName, runId))
          .catch(() => "reopening" as const),
      (r) => r === undefined
    );
    expect(await rowsOn(shard.name)).not.toContain(runId);
    expect(await rowsOn(tagDOName(envName, tag))).not.toContain(runId);
  });
});

describe("an environment destroy", () => {
  const ns = () => env.RUNMILL_DESTROY;

  interface Destroyer {
    startDestroy(a: { env: string; since: number; until: number; queueKeys: string[]; scheduleKeys: string[] }): Promise<unknown>;
    kickDestroy(a: { env: string }): Promise<DestroyProgress | undefined>;
  }
  async function destroyEnv(envName: string, since: number): Promise<DestroyProgress> {
    const d = named(destroyerDOName(envName), ns()) as unknown as Destroyer;
    await d.startDestroy({ env: envName, since, until: Date.now() + DEFAULT_INDEX_BUCKET_MS, queueKeys: ["pq"], scheduleKeys: [] });
    return (await waitFor(
      () => d.kickDestroy({ env: envName }),
      (p) => p !== undefined && p.status !== "running",
      60_000
    ))!;
  }
  const settled = async (envName: string, runId: RunId, tags: string[]) => {
    await completed(envName, runId, tags, ns());
    await waitFor(() => recordOf(envName, runId, ns()), (r) => r?.duties?.p.length === 0);
  };

  it("with a window removes the rows of the runs it destroyed and of no other", async () => {
    const envName = `rows-window-${++seq}`;
    const older = `run_01rowswindowa${seq}`.padEnd(30, "0") as RunId;
    const newer = `run_01rowswindowb${seq}`.padEnd(30, "0") as RunId;
    const tag = "shared";
    await settled(envName, older, [tag]);
    await sleep(20);
    const since = Date.now();
    await sleep(20);
    await settled(envName, newer, [tag]);
    const olderShard = await shardOf(envName, older, ns());
    const newerShard = await shardOf(envName, newer, ns());
    const progress = await destroyEnv(envName, since);
    expect(progress.status).toBe("completed");
    expect(progress.destroyed.runs).toBe(1);
    // The run listed before the window is kept, and so are its rows.
    expect((await recordOf(envName, older, ns()))?.status).toBe("completed");
    expect(await rowsOn(olderShard.name, ns())).toContain(older);
    expect(await rowsOn(tagDOName(envName, tag), ns())).toContain(older);
    expect(await recordOf(envName, newer, ns())).toBeUndefined();
    expect(await rowsOn(newerShard.name, ns())).not.toContain(newer);
    expect(await rowsOn(tagDOName(envName, tag), ns())).not.toContain(newer);
  });

  it("leaves a run's rows to the destroyer, which removes them after the runs", async () => {
    const envName = `rows-destroy-own-${++seq}`;
    const runId = `run_01rowsdestroyown${seq}`.padEnd(30, "0") as RunId;
    const tag = "own";
    await settled(envName, runId, [tag]);
    const shard = await shardOf(envName, runId, ns());
    // The run's own part of a destroy: its object goes, its rows stay, so a
    // destroy cut off here still finds the run by them.
    expect(await (named(runDOName(envName, runId), ns()) as unknown as { destroy(): Promise<{ destroyed: boolean }> }).destroy()).toMatchObject({
      destroyed: true,
    });
    expect(await recordOf(envName, runId, ns())).toBeUndefined();
    expect(await rowsOn(shard.name, ns())).toContain(runId);
    expect(await rowsOn(tagDOName(envName, tag), ns())).toContain(runId);
    const progress = await destroyEnv(envName, Date.now() - 3_600_000);
    expect(progress.status).toBe("completed");
    expect(await rowsOn(shard.name, ns())).not.toContain(runId);
    expect(await rowsOn(tagDOName(envName, tag), ns())).not.toContain(runId);
  });

  it("removes the tag rows of a run whose destroy answer was lost", async () => {
    const envName = `rows-destroy-lost-${++seq}`;
    const runId = `run_01rowsdestroylost${seq}`.padEnd(30, "0") as RunId;
    const tag = "unnamed";
    await settled(envName, runId, [tag]);
    // The run is destroyed and its answer, which names its tags, is lost; the
    // retry finds no run.
    chaosEnvs.push(envName);
    setChaosInjector(envName, { seed: 1, rate: 1, modes: ["after-retry"], methods: ["destroy"], maxFaults: 1 });
    const progress = await destroyEnv(envName, Date.now() - 3_600_000);
    expect(chaosFaults(envName).length).toBe(1);
    expect(progress.status).toBe("completed");
    expect(await recordOf(envName, runId, ns())).toBeUndefined();
    expect(await rowsOn(tagDOName(envName, tag), ns())).not.toContain(runId);
  });

  it("whose row delete fails tries it again, and leaves no row", async () => {
    const envName = `rows-destroy-fail-${++seq}`;
    const runId = `run_01rowsdestroyfail${seq}`.padEnd(30, "0") as RunId;
    const tag = "refusing";
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await settled(envName, runId, [tag]);
      // The tag object's row delete fails through one call's retries.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: ["deleteListedRows"], maxFaults: 3 });
      const progress = await destroyEnv(envName, Date.now() - 3_600_000);
      expect(chaosFaults(envName).length).toBe(3);
      expect(progress.status).toBe("completed");
      expect(await rowsOn(tagDOName(envName, tag), ns())).not.toContain(runId);
    } finally {
      warnings.mockRestore();
    }
  });
});
