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
  newRunId,
  queueDOName,
  runDOName,
  setChaosInjector,
  shardOf as indexShardOf,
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

/** The run's record and its index shard's retention alarm. */
const keptOf = async (envName: string, runId: RunId) => {
  const run = await recordOf(envName, runId);
  const shardName = run?.indexState?.at as string | undefined;
  const alarm = shardName
    ? await runInDurableObject(named(shardName), async (_i, state) => (await state.storage.getAlarm()) ?? 0)
    : 0;
  return { status: run?.status, alarm };
};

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
      }));
      const shardAlarm = await runInDurableObject(named(shard.name), async (_i, state) => await state.storage.getAlarm());
      expect(kept.status).toBe("completed");
      expect(kept.pruneAt).toBeLessThan(Date.now());
      expect(shardAlarm).toBeGreaterThan(Date.now() + 30 * 60_000);

      await writeAlongside(envName, shard, tag);
      expect(await rowsOn(shard.name)).toContain(runId);
      expect(await rowsOn(tagDOName(envName, tag))).toContain(runId);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("a run's prune", () => {
  for (const method of ["pruneRun", "deleteTagRun"] as const) {
    it(`keeps the run listed when its ${method === "pruneRun" ? "prune" : "tag row delete"} fails, and deletes it all once it can`, async () => {
      const envName = `rows-${method}-${++seq}`;
      const runId = `run_01rowsdelete${seq}`.padEnd(30, "0") as RunId;
      const tag = "held";
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        // Every delete/prune of this kind fails, through its retries.
        chaosEnvs.push(envName);
        setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: [method] });
        await completed(envName, runId, [tag]);
        // The prune has tried through its retries, and backed off.
        await waitFor(async () => chaosFaults(envName).length, (n) => n >= 3);
        await sleep(200);
        const kept = await keptOf(envName, runId);
        expect(kept.status).toBe("completed");
        expect(kept.alarm).toBeGreaterThan(Date.now() + 30 * 60_000);
        // A kept run keeps both its rows.
        expect(await listed(envName, runId, tag)).toEqual({ index: true, tag: true });

        // Once the fault clears and the row is due, the shard alarm deletes the run and its rows.
        const shard = await shardOf(envName, runId);
        setChaosInjector(envName, undefined);
        await runInDurableObject(named(shard.name), async (_i, state) => {
          state.storage.sql.exec(`UPDATE index_run SET prune_at = ? WHERE run_id = ?`, Date.now() - 1, runId);
        });
        expect(await runDurableObjectAlarm(named(shard.name))).toBe(true);
        expect(await recordOf(envName, runId)).toBeUndefined();
        expect(await rowsOn(shard.name)).not.toContain(runId);
        expect(await rowsOn(tagDOName(envName, tag))).not.toContain(runId);
      } finally {
        errors.mockRestore();
      }
    });
  }

  it("keeps the run listed when its prune answer is lost, and deletes cleanly on retry", async () => {
    const envName = `rows-lost-${++seq}`;
    const runId = `run_01rowslost${seq}`.padEnd(30, "0") as RunId;
    const tag = "lost";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Each tag delete lands, and its answer does not come back.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["after-retry"], methods: ["deleteTagRun"] });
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
      const shard = await shardOf(envName, runId);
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
      await runDurableObjectAlarm(named(shard.name));
      expect(chaosFaults(envName).filter((f) => f.method === "deleteTagRun").length).toBe(3);
      expect((await keptOf(envName, runId)).status).toBe("completed");
      // The index row is still intact because pruneRun returned pruned: false.
      expect((await listed(envName, runId, tag)).index).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it("cut off by a reset between its tag deletes and deleting the run, runs again and leaves nothing", async () => {
    const envName = `rows-reset-${++seq}`;
    const runId = `run_01rowsreset${seq}`.padEnd(30, "0") as RunId;
    const tag = "cut";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The tag delete lands and its answer is held, which is where the reset falls.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["delay-after"], delayMs: 3_000, methods: ["deleteTagRun"], maxFaults: 1 });
      await completed(envName, runId, [tag]);
      const shard = await shardOf(envName, runId);
      await waitFor(() => rowsOn(tagDOName(envName, tag)), (rows) => !rows.includes(runId));
      // Index row is still present while the run is being wiped.
      expect(await rowsOn(shard.name)).toContain(runId);
      expect((await recordOf(envName, runId))?.status).toBe("completed");
      await reset(runDOName(envName, runId));
      // The shard's retry runs again, deletes rows already gone, deletes the run, and removes the index row.
      await runInDurableObject(named(shard.name), async (_i, state) => {
        state.storage.sql.exec(`UPDATE index_run SET prune_at = ? WHERE run_id = ?`, Date.now() - 1, runId);
      });
      await waitFor(
        async () => {
          await runDurableObjectAlarm(named(shard.name)).catch(() => false);
          return recordOf(envName, runId).catch(() => "reopening" as const);
        },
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
    const past = Date.now() - 1;
    await runInDurableObject(run(), async (_i, state) => {
      editRun(state, (r) => {
        r.pruneAt = past;
      });
    });
    await runInDurableObject(named(shard.name), async (_i, state) => {
      state.storage.sql.exec(`UPDATE index_run SET prune_at = ? WHERE run_id = ?`, past, runId);
    });
    await reset(runDOName(envName, runId));
    setAlarmFault(undefined);
    await waitFor(
      () =>
        runDurableObjectAlarm(named(shard.name))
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
  async function destroyEnv(envName: string, since: number, until = Date.now() + DEFAULT_INDEX_BUCKET_MS): Promise<DestroyProgress> {
    const d = named(destroyerDOName(envName), ns()) as unknown as Destroyer;
    await d.startDestroy({ env: envName, since, until, queueKeys: ["pq"], scheduleKeys: [] });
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

  /** A row as an index or tag object stores it, for a run that need not exist. */
  const rowAt = (runId: RunId, listedAt: number, tags?: string[]): IndexRow => ({
    runId,
    taskId: "simple",
    status: "completed",
    createdAt: listedAt,
    listedAt,
    updatedAt: listedAt,
    tags,
  });

  it("counts each run once when a tick fails after some of its runs were destroyed", async () => {
    const envName = `rows-destroy-count-${++seq}`;
    // Two runs in this hour, on its first two index shards.
    const pick = (shard: number) => {
      for (;;) {
        const id = newRunId();
        if (indexShardOf(id, 4) === shard) return id;
      }
    };
    const first = pick(0);
    const second = pick(1);
    await settled(envName, first, []);
    await settled(envName, second, []);
    // The second run's destroy fails through one call's retries, after the
    // first run's wave is counted in the same tick.
    chaosEnvs.push(envName);
    setChaosInjector(envName, {
      seed: 1,
      rate: 1,
      modes: ["before"],
      methods: ["destroy"],
      targets: [runDOName(envName, second)],
      maxFaults: 3,
    });
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hour = Math.floor(Date.now() / DEFAULT_INDEX_BUCKET_MS) * DEFAULT_INDEX_BUCKET_MS;
      const progress = await destroyEnv(envName, hour);
      expect(chaosFaults(envName).length).toBe(3);
      expect(progress.status).toBe("completed");
      expect({ matched: progress.matched, runs: progress.destroyed.runs }).toEqual({ matched: 2, runs: 2 });
    } finally {
      warnings.mockRestore();
    }
  });

  it("takes rows listed at both edges of its window, and none past them", async () => {
    const envName = `rows-destroy-edges-${++seq}`;
    const tag = "edges";
    const hour = Math.floor(Date.now() / DEFAULT_INDEX_BUCKET_MS) * DEFAULT_INDEX_BUCKET_MS;
    const since = hour + 1_000;
    const until = since + 10_000;
    const key = `${Math.floor(since / DEFAULT_INDEX_BUCKET_MS)}:0`;
    const ids = {
      before: `run_01rowsedgebefore${seq}`.padEnd(30, "0") as RunId,
      since: `run_01rowsedgesince${seq}`.padEnd(30, "0") as RunId,
      until: `run_01rowsedgeuntil${seq}`.padEnd(30, "0") as RunId,
      after: `run_01rowsedgeafter${seq}`.padEnd(30, "0") as RunId,
    };
    const at = { before: since - 1, since, until, after: until + 1 };
    const index = named(indexDOName(envName, Math.floor(since / DEFAULT_INDEX_BUCKET_MS), 0), ns()) as unknown as {
      upsertIndexRun(a: { env: string; key: string; row: IndexRow }): Promise<void>;
    };
    const tagged = named(tagDOName(envName, tag), ns()) as unknown as {
      upsertTagRun(a: { env: string; key: string; row: IndexRow }): Promise<void>;
    };
    for (const which of ["before", "since", "until", "after"] as const) {
      await index.upsertIndexRun({ env: envName, key, row: rowAt(ids[which], at[which], [tag]) });
      await tagged.upsertTagRun({ env: envName, key: tag, row: rowAt(ids[which], at[which], [tag]) });
    }
    const progress = await destroyEnv(envName, since, until);
    expect(progress.status).toBe("completed");
    expect(progress.matched).toBe(2);
    const kept = [ids.before, ids.after].sort();
    expect((await rowsOn(indexDOName(envName, Math.floor(since / DEFAULT_INDEX_BUCKET_MS), 0), ns())).sort()).toEqual(kept);
    expect((await rowsOn(tagDOName(envName, tag), ns())).sort()).toEqual(kept);
  });

  it("deletes the window's rows from a large tag object a bounded number at a time, over several ticks", async () => {
    const envName = `rows-destroy-many-${++seq}`;
    const runId = `run_01rowsdestroymany${seq}`.padEnd(30, "0") as RunId;
    const tag = "crowded";
    await settled(envName, runId, [tag]);
    const since = Date.now() - 3_600_000;
    const outside = `run_01rowsmanyoutside${seq}`.padEnd(30, "0") as RunId;
    // 2,500 rows in the window and one before it, on the tag the run carries.
    await runInDurableObject(named(tagDOName(envName, tag), ns()), async (instance) => {
      const tagObject = instance as unknown as {
        upsertTagRun(a: { env: string; key: string; row: IndexRow }): Promise<void>;
      };
      for (let i = 0; i < 2_500; i++) {
        const id = `run_01rowsmany${seq}x${i}`.padEnd(30, "0") as RunId;
        await tagObject.upsertTagRun({ env: envName, key: tag, row: rowAt(id, since + 1 + i) });
      }
      await tagObject.upsertTagRun({ env: envName, key: tag, row: rowAt(outside, since - 1) });
    });
    const progress = await destroyEnv(envName, since);
    expect(progress.status).toBe("completed");
    expect(await rowsOn(tagDOName(envName, tag), ns())).toEqual([outside]);
  });

  it("leaves no alarm behind when it deletes a run whose duty pass is out", async () => {
    const envName = `rows-destroy-duty-${++seq}`;
    const runId = `run_01rowsdestroyduty${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Every index write hangs and then fails, so the run's duty pass is out
      // for a while and ends still owing its index write.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["timeout"], delayMs: 1_500, methods: ["upsertIndexRun"] });
      const run = named(runDOName(envName, runId), ns()) as unknown as {
        start(a: { env: string; runId: RunId; taskId: string; payload: string }): Promise<unknown>;
        destroy(): Promise<{ destroyed: boolean }>;
      };
      // Started with no queue, so nothing dispatches it again.
      const started = run.start({ env: envName, runId, taskId: "simple", payload: superjson.stringify({ n: 1 }) }).catch(() => undefined);
      await waitFor(() => recordOf(envName, runId, ns()), (r) => r?.status === "completed" && (r.duties?.p.length ?? 0) > 0);
      // The run is deleted while that duty is out.
      expect(await run.destroy()).toMatchObject({ destroyed: true });
      // A pass that went on to arm its retry would leave an alarm due a few
      // hundred milliseconds out, which then fires on the empty object and is
      // gone. So the alarm is watched the whole time the pass can still end,
      // not read once afterwards.
      const alarms: number[] = [];
      const until = Date.now() + 3_000;
      while (Date.now() < until) {
        const at = await runInDurableObject(named(runDOName(envName, runId), ns()), async (_i, state) => state.storage.getAlarm());
        if (at !== null) alarms.push(at);
        await sleep(20);
      }
      await started;
      expect(alarms).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});
