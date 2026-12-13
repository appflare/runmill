/**
 * A run's listing rows (its index row and one row per tag) live exactly as
 * long as its run object does, and only the run removes them.
 *
 * Every test here runs on `RUNMILL_PRUNE`, which keeps completed runs 300 ms
 * and failed runs 600 ms. Nothing on an index shard or a tag object decides
 * that a row has expired: a finished run kept past that period, whatever
 * keeps it, stays listed, and a run is not deleted until its rows are.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chaosFaults,
  indexDOName,
  queueDOName,
  runDOName,
  setChaosInjector,
  tagDOName,
  type IndexRow,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { setAlarmFault } from "../src/test-hooks";
import { editRun, readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_PRUNE: DurableObjectNamespace;
  }
}

const ns = () => env.RUNMILL_PRUNE;
const named = (name: string) => ns().get(ns().idFromName(name));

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

/** Start `runId` through its queue, with `tags`, and wait for it to complete. */
async function completed(envName: string, runId: RunId, tags: string[] = []): Promise<void> {
  const queue = named(queueDOName(envName, "pq")) as unknown as {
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
    () => (named(runDOName(envName, runId)) as unknown as { getState(): Promise<RunSnapshot> }).getState(),
    (s) => s.status === "completed"
  );
}

/** Run ids on an index shard or a tag object. */
const rowsOn = (name: string) =>
  runInDurableObject(named(name), async (_i, state) => {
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
const recordOf = (envName: string, runId: RunId) =>
  runInDurableObject(named(runDOName(envName, runId)), async (_i, state) => readRun(state));

/** Where the run's index row is: its shard's name and key. */
async function shardOf(envName: string, runId: RunId): Promise<{ name: string; key: string }> {
  const name = (await recordOf(envName, runId))!.indexState.at as string;
  return { name, key: name.split(":").slice(-2).join(":") };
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

  it("stays listed until its own prune time, whatever the retention configured now", async () => {
    // A run that finished under a longer retention than this engine's: its
    // prune time is an hour out, and this engine keeps runs 300 ms.
    const envName = `rows-lowered-${++seq}`;
    const runId = `run_01rowslowered${seq}`.padEnd(30, "0") as RunId;
    const tag = "lowered";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // Held off until the prune time is moved, so the 300 ms one never runs.
    setAlarmFault(envName);
    try {
      await completed(envName, runId, [tag]);
      await waitFor(() => recordOf(envName, runId), (r) => r?.duties?.p.length === 0);
      const later = Date.now() + 3_600_000;
      await runInDurableObject(named(runDOName(envName, runId)), async (_i, state) => {
        editRun(state, (run) => {
          run.pruneAt = later;
        });
        await state.storage.setAlarm(later);
      });
      // A new instance reads the record as it is now.
      await runInDurableObject(named(runDOName(envName, runId)), async (_i, state) => {
        try {
          state.abort("reread the record");
        } catch {
          // abort() throws by design once it has scheduled the reset.
        }
      }).catch(() => {});
    } finally {
      setAlarmFault(undefined);
      errors.mockRestore();
    }
    const shard = await shardOf(envName, runId);
    await sleep(700);
    // Past this engine's retention from the run's finish, across writes to
    // its shard and its tag, the rows stay with the run.
    for (let i = 0; i < 3; i++) await writeAlongside(envName, shard, tag);
    expect((await recordOf(envName, runId))?.status).toBe("completed");
    expect(await rowsOn(shard.name)).toContain(runId);
    expect(await rowsOn(tagDOName(envName, tag))).toContain(runId);
  });
});

describe("a run's prune", () => {
  for (const method of ["deleteIndexRun", "deleteTagRun"] as const) {
    it(`keeps the run when its ${method === "deleteIndexRun" ? "index" : "tag"} row cannot be deleted, and deletes it all once it can`, async () => {
      const envName = `rows-${method}-${++seq}`;
      const runId = `run_01rowsdelete${seq}`.padEnd(30, "0") as RunId;
      const tag = "held";
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        // Every delete of this kind fails, through its retries.
        chaosEnvs.push(envName);
        setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: [method] });
        await completed(envName, runId, [tag]);
        const shard = await shardOf(envName, runId);
        // The prune has tried the delete through its retries, and finished.
        await waitFor(async () => chaosFaults(envName).length, (n) => n >= 3);
        await sleep(200);
        const kept = await runInDurableObject(named(runDOName(envName, runId)), async (_i, state) => ({
          status: readRun(state)?.status,
          alarm: await state.storage.getAlarm(),
        }));
        expect(kept.status).toBe("completed");
        expect(kept.alarm).toBeGreaterThan(Date.now() + 30 * 60_000);
        // The row whose delete failed stays with the run; the other one's
        // delete landed. No row is ever left without its run.
        expect(await rowsOn(tagDOName(envName, tag)).then((r) => r.includes(runId))).toBe(method === "deleteTagRun");
        expect(await rowsOn(shard.name).then((r) => r.includes(runId))).toBe(method === "deleteIndexRun");

        // The deletes go through again; the retry deletes the run.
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

  it("cut off by a reset between its row deletes and deleting the run, runs again and leaves nothing", async () => {
    const envName = `rows-reset-${++seq}`;
    const runId = `run_01rowsreset${seq}`.padEnd(30, "0") as RunId;
    const tag = "cut";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The tag delete, the last of the row deletes, lands and its answer is
      // held, which is where the reset falls.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["delay-after"], delayMs: 3_000, methods: ["deleteTagRun"], maxFaults: 1 });
      await completed(envName, runId, [tag]);
      const shard = await shardOf(envName, runId);
      await waitFor(() => rowsOn(tagDOName(envName, tag)), (rows) => !rows.includes(runId));
      expect(await rowsOn(shard.name)).not.toContain(runId);
      expect((await recordOf(envName, runId))?.status).toBe("completed");
      await runInDurableObject(named(runDOName(envName, runId)), async (_i, state) => {
        try {
          state.abort("reset during the prune");
        } catch {
          // abort() throws by design once it has scheduled the reset.
        }
      }).catch(() => {});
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
});
