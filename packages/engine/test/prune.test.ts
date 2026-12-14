/**
 * A run's prune always finishes: its archive is written once, a spilled value
 * that is gone does not stop it, each run deletes only the spilled objects it
 * owns, and a prune that cannot finish is tried again on a wait that grows.
 *
 * `RUNMILL_PRUNE` keeps completed runs 300 ms and archives to `R2_ARCHIVE`;
 * `RUNMILL_SPILL_PRUNE` does the same and spills values over 256 bytes to
 * `R2_PAYLOADS`.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chaosFaults,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { setAlarmFault } from "../src/test-hooks";
import { editRun, readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_PRUNE: DurableObjectNamespace;
    RUNMILL_SPILL_PRUNE: DurableObjectNamespace;
    R2_PAYLOADS: R2Bucket;
    R2_ARCHIVE: R2Bucket;
  }
}

type NS = DurableObjectNamespace;
const named = (ns: NS, name: string) => ns.get(ns.idFromName(name));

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

const runOf = (ns: NS, envName: string, runId: RunId) => named(ns, runDOName(envName, runId));
const stateOf = (ns: NS, envName: string, runId: RunId) =>
  (runOf(ns, envName, runId) as unknown as { getState(): Promise<RunSnapshot> }).getState();
const recordOf = (ns: NS, envName: string, runId: RunId) =>
  runInDurableObject(runOf(ns, envName, runId), async (_i, state) => readRun(state));
const alarmOf = async (ns: NS, envName: string, runId: RunId) => {
  const shardName = (await recordOf(ns, envName, runId))?.indexState?.at as string | undefined;
  const target = shardName ? named(ns, shardName) : runOf(ns, envName, runId);
  return runInDurableObject(target, async (_i, state) => (await state.storage.getAlarm()) ?? 0);
};

async function shardStubOf(ns: NS, envName: string, runId: RunId): Promise<DurableObjectStub | undefined> {
  const shardName = (await recordOf(ns, envName, runId))?.indexState?.at as string | undefined;
  return shardName ? named(ns, shardName) : undefined;
}

async function setPruneDue(ns: NS, envName: string, runId: RunId, at: number, editRunRecord = true): Promise<void> {
  const shard = await shardStubOf(ns, envName, runId);
  if (editRunRecord) {
    await runInDurableObject(runOf(ns, envName, runId), async (_i, state) => {
      editRun(state, (run) => {
        run.pruneAt = at;
      });
    });
  }
  if (shard) {
    await runInDurableObject(shard, async (_i, state) => {
      state.storage.sql.exec(`UPDATE index_run SET prune_at = ? WHERE run_id = ?`, at, runId);
    });
  }
}

async function firePrune(ns: NS, envName: string, runId: RunId): Promise<boolean> {
  const shard = await shardStubOf(ns, envName, runId);
  if (!shard) return false;
  return runDurableObjectAlarm(shard).catch(() => false);
}

async function enqueue(
  ns: NS,
  envName: string,
  queue: string,
  taskId: string,
  payload: unknown,
  runId: RunId,
  extra: { replayOf?: RunId; raw?: string; tags?: string[] } = {}
): Promise<void> {
  const q = named(ns, queueDOName(envName, queue)) as unknown as {
    enqueue(item: {
      env: string;
      queue: string;
      taskId: string;
      payload: string;
      runId: RunId;
      replayOf?: RunId;
      tags?: string[];
    }): Promise<unknown>;
  };
  await q.enqueue({
    env: envName,
    queue,
    taskId,
    payload: extra.raw ?? superjson.stringify(payload),
    runId,
    ...(extra.replayOf ? { replayOf: extra.replayOf } : {}),
    ...(extra.tags ? { tags: extra.tags } : {}),
  });
}

/** Reset the object, so the next call meets a new instance. */
const reset = (ns: NS, name: string) =>
  runInDurableObject(named(ns, name), async (_i, state) => {
    try {
      state.abort("reset");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});

/** The bucket's methods the engine uses, bound to it. */
const bucketOf = (real: R2Bucket) => ({
  put: (k: string, v: ReadableStream | string) => real.put(k, v),
  get: (k: string) => real.get(k),
  head: (k: string) => real.head(k),
  list: (o: R2ListOptions) => real.list(o),
  delete: (keys: string | string[]) => real.delete(keys),
});

/** Give the run's current instance another `R2_PAYLOADS`, or none. */
const withBucket = (ns: NS, envName: string, runId: RunId, make: (real: R2Bucket) => unknown) =>
  runInDurableObject(runOf(ns, envName, runId), async (instance) => {
    const self = instance as unknown as { env: Record<string, unknown> };
    self.env = { ...self.env, R2_PAYLOADS: make(self.env.R2_PAYLOADS as R2Bucket) };
  });

/** Fire the index shard's alarm until the run's storage is gone. */
const prunedAway = async (ns: NS, envName: string, runId: RunId, ms = 20_000) => {
  const shard = await shardStubOf(ns, envName, runId);
  return waitFor(
    async () => {
      if (shard) await runDurableObjectAlarm(shard).catch(() => false);
      return recordOf(ns, envName, runId).catch(() => "reopening" as const);
    },
    (r) => r === undefined,
    ms
  );
};

const spilledOf = async (envName: string, runId: RunId) =>
  (await env.R2_PAYLOADS.list({ prefix: `runmill/spill/${envName}/${runId}/` })).objects.map((o) => o.key);

async function archiveOf(envName: string, runId: RunId): Promise<Record<string, unknown> | undefined> {
  const listed = await env.R2_ARCHIVE.list({ prefix: `runmill/${envName}/runs/` });
  const key = listed.objects.find((o) => o.key.endsWith(`/${runId}.json`))?.key;
  if (key === undefined) return undefined;
  return JSON.parse(await (await env.R2_ARCHIVE.get(key))!.text()) as Record<string, unknown>;
}

describe("a run's archive", () => {
  it("is written once, however often the prune is tried", async () => {
    const ns = env.RUNMILL_PRUNE;
    const envName = `prune-archive-once-${++seq}`;
    const runId = `run_01pruneonce${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let puts = 0;
      await runInDurableObject(runOf(ns, envName, runId), async (instance) => {
        const self = instance as unknown as { env: Record<string, unknown> };
        self.env = { ...self.env, R2_ARCHIVE: { put: async () => void puts++ } };
      });
      // The tag row cannot be deleted, so every attempt keeps the run.
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: ["deleteTagRun"] });
      await enqueue(ns, envName, "pq", "simple", { n: 1 }, runId, { tags: ["once"] });
      await waitFor(async () => chaosFaults(envName).length, (n) => n >= 3);
      await sleep(200);
      for (let i = 0; i < 3; i++) {
        await setPruneDue(ns, envName, runId, Date.now() - 1, false);
        await firePrune(ns, envName, runId);
      }
      expect(chaosFaults(envName).length).toBeGreaterThanOrEqual(12);
      expect((await recordOf(ns, envName, runId))?.status).toBe("completed");
      expect(puts).toBe(1);
    } finally {
      errors.mockRestore();
    }
  });

  it("takes a run whose spilled values are gone, names them, and the run is deleted", async () => {
    const ns = env.RUNMILL_SPILL_PRUNE;
    const envName = `prune-missing-${++seq}`;
    const runId = `run_01prunemissing${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // The prune is held until the spilled values are gone.
    setAlarmFault(envName);
    try {
      await enqueue(ns, envName, "sq", "big-output", { size: 2_000, pad: "p".repeat(1_000) }, runId);
      await waitFor(() => recordOf(ns, envName, runId), (r) => r?.status === "completed" && r.duties?.p.length === 0);
      // A bucket lifecycle rule, say, removes them; a new instance holds none in memory.
      const spilled = await spilledOf(envName, runId);
      expect(spilled.length).toBe(2);
      await env.R2_PAYLOADS.delete(spilled);
      await reset(ns, runDOName(envName, runId));
      setAlarmFault(undefined);
      await setPruneDue(ns, envName, runId, Date.now() - 1);
      await prunedAway(ns, envName, runId);
      const archived = await archiveOf(envName, runId);
      expect((archived?.unreadable as string[]).sort()).toEqual([...spilled].sort());
      expect((archived?.run as RunSnapshot).output).toMatch(/^\{"/);
    } finally {
      errors.mockRestore();
    }
  });

  it("is refused, and the run kept, while R2 fails to read a spilled value", async () => {
    const ns = env.RUNMILL_SPILL_PRUNE;
    const envName = `prune-read-error-${++seq}`;
    const runId = `run_01prunereaderror${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    setAlarmFault(envName);
    try {
      await enqueue(ns, envName, "sq", "big-output", { size: 2_000, pad: "p".repeat(1_000) }, runId);
      await waitFor(() => recordOf(ns, envName, runId), (r) => r?.status === "completed" && r.duties?.p.length === 0);
      // A new instance, which holds no value in memory, and whose reads fail.
      await reset(ns, runDOName(envName, runId));
      await withBucket(ns, envName, runId, (real) => ({
        ...bucketOf(real),
        get: async () => {
          throw new Error("R2 is having a bad day");
        },
      }));
      setAlarmFault(undefined);
      await setPruneDue(ns, envName, runId, Date.now() - 1);
      await waitFor(
        () => firePrune(ns, envName, runId),
        () => errors.mock.calls.some((c) => String(c[0]).includes(`archive of ${runId} failed`))
      );
      expect((await recordOf(ns, envName, runId))?.status).toBe("completed");
      expect(await archiveOf(envName, runId)).toBeUndefined();
      expect(await spilledOf(envName, runId)).toHaveLength(2);
    } finally {
      errors.mockRestore();
    }
  });

  it("waits seven days for a missing payloads binding before it archives the values as unreadable", async () => {
    const ns = env.RUNMILL_SPILL_PRUNE;
    const envName = `prune-unconfigured-${++seq}`;
    const runId = `run_01pruneunconfigured${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    setAlarmFault(envName);
    try {
      await enqueue(ns, envName, "sq", "big-output", { size: 2_000, pad: "p".repeat(1_000) }, runId);
      await waitFor(() => recordOf(ns, envName, runId), (r) => r?.status === "completed" && r.duties?.p.length === 0);
      const spilled = await spilledOf(envName, runId);
      // A deploy that lost the binding: the run is kept.
      await reset(ns, runDOName(envName, runId));
      await withBucket(ns, envName, runId, () => undefined);
      setAlarmFault(undefined);
      await setPruneDue(ns, envName, runId, Date.now() - 1);
      await waitFor(
        () => firePrune(ns, envName, runId),
        () => errors.mock.calls.some((c) => String(c[0]).includes(`archive of ${runId} waits`))
      );
      expect((await recordOf(ns, envName, runId))?.status).toBe("completed");
      expect(await archiveOf(envName, runId)).toBeUndefined();

      // Eight days past its prune time, the run is archived without them.
      await setPruneDue(ns, envName, runId, Date.now() - 8 * 86_400_000);
      await reset(ns, runDOName(envName, runId));
      await withBucket(ns, envName, runId, () => undefined);
      await prunedAway(ns, envName, runId);
      expect(((await archiveOf(envName, runId))?.unreadable as string[]).sort()).toEqual([...spilled].sort());
    } finally {
      errors.mockRestore();
    }
  });

  it("is not written again by a prune cut off after it deleted the spilled values", async () => {
    const ns = env.RUNMILL_SPILL_PRUNE;
    const envName = `prune-spill-reset-${++seq}`;
    const runId = `run_01prunespillreset${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let cuts = 0;
      await runInDurableObject(runOf(ns, envName, runId), async (instance, state) => {
        const self = instance as unknown as { env: Record<string, unknown> };
        const real = self.env.R2_PAYLOADS as R2Bucket;
        self.env = {
          ...self.env,
          R2_PAYLOADS: {
            put: (k: string, v: string) => real.put(k, v),
            get: (k: string) => real.get(k),
            head: (k: string) => real.head(k),
            list: (o: R2ListOptions) => real.list(o),
            // The delete lands, and the object is reset before anything after it.
            delete: async (keys: string[]) => {
              await real.delete(keys);
              cuts++;
              try {
                state.abort("reset after the spill delete");
              } catch {
                // abort() throws by design once it has scheduled the reset.
              }
              await new Promise(() => {});
            },
          },
        };
      });
      await enqueue(ns, envName, "sq", "big-output", { size: 2_000, pad: "p".repeat(1_000) }, runId);
      await waitFor(async () => cuts, (n) => n > 0, 15_000);
      expect(await spilledOf(envName, runId)).toEqual([]);
      await setPruneDue(ns, envName, runId, Date.now() - 1);
      await prunedAway(ns, envName, runId);
      // The summary is the one written before the values went.
      const archived = await archiveOf(envName, runId);
      expect(archived?.unreadable).toBeUndefined();
      expect(superjson.parse((archived?.run as RunSnapshot).output!)).toBe("y".repeat(2_000));
    } finally {
      errors.mockRestore();
    }
  });
});

describe("a run's spilled values", () => {
  it("stay until its rows are gone, so a run its prune kept still reads them", async () => {
    const ns = env.RUNMILL_SPILL_PRUNE;
    const envName = `prune-spill-kept-${++seq}`;
    const runId = `run_01prunespillkept${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: ["deleteTagRun"] });
      await enqueue(ns, envName, "sq", "big-output", { size: 2_000, pad: "p".repeat(1_000) }, runId, { tags: ["kept"] });
      await waitFor(async () => chaosFaults(envName).length, (n) => n >= 3);
      await sleep(200);
      // A new instance, which reads the output from R2.
      await reset(ns, runDOName(envName, runId));
      const state = await waitFor(
        () => stateOf(ns, envName, runId).catch((err: unknown) => String(err)),
        (s) => typeof s !== "string" || !s.includes("reset")
      );
      expect(typeof state === "string" ? state : superjson.parse(state.output!)).toBe("y".repeat(2_000));
    } finally {
      errors.mockRestore();
    }
  });

  it("are a replay's own, so the replay outlives its source's prune and is pruned itself", async () => {
    const ns = env.RUNMILL_SPILL_PRUNE;
    const envName = `prune-replay-${++seq}`;
    const source = `run_01prunereplaya${seq}`.padEnd(30, "0") as RunId;
    const replay = `run_01prunereplayb${seq}`.padEnd(30, "0") as RunId;
    const token = `tok-replay-${seq}`;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Both runs park on one token, with a payload kept in R2.
      await enqueue(ns, envName, "sq", "gate", { token, pad: "p".repeat(1_000) }, source);
      await waitFor(() => stateOf(ns, envName, source), (s) => s.status === "waiting");
      const from = await (runOf(ns, envName, source) as unknown as {
        replaySource(): Promise<{ taskId: string; payload: string }>;
      }).replaySource();
      await enqueue(ns, envName, "sq", from.taskId, undefined, replay, { replayOf: source, raw: from.payload });
      await waitFor(() => stateOf(ns, envName, replay), (s) => s.status === "waiting");
      expect(await spilledOf(envName, replay)).toHaveLength(1);

      // The source is canceled and pruned, with what it spilled.
      await (runOf(ns, envName, source) as unknown as { cancel(): Promise<unknown> }).cancel();
      await prunedAway(ns, envName, source);
      expect(await spilledOf(envName, source)).toEqual([]);

      // The replay's next pass reads its payload, and the run completes.
      await (named(ns, tokenDOName(envName, token)) as unknown as {
        completeTokenById(a: { env: string; key: string; resultJson: string }): Promise<boolean>;
      }).completeTokenById({ env: envName, key: token, resultJson: superjson.stringify(null) });
      await waitFor(
        () => recordOf(ns, envName, replay).then((r) => r?.status),
        (s) => s !== "waiting" && s !== "running"
      ).then((s) => expect(s).toBe("completed"));
      await prunedAway(ns, envName, replay);
      const archived = await archiveOf(envName, replay);
      expect(superjson.parse((archived?.run as RunSnapshot).output!)).toBe(`gated:${token}`);
      expect(archived?.unreadable).toBeUndefined();
      expect(await spilledOf(envName, replay)).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("a replay", () => {
  it("whose source payload is gone from R2 is refused, and starts no run", async () => {
    const ns = env.RUNMILL_SPILL_PRUNE;
    const envName = `prune-replay-gone-${++seq}`;
    const source = `run_01prunereplaygonea${seq}`.padEnd(30, "0") as RunId;
    const replay = `run_01prunereplaygoneb${seq}`.padEnd(30, "0") as RunId;
    setAlarmFault(envName);
    await enqueue(ns, envName, "sq", "payload-size", { blob: "x".repeat(5_000) }, source);
    await waitFor(() => recordOf(ns, envName, source), (r) => r?.status === "completed");
    const from = await (runOf(ns, envName, source) as unknown as {
      replaySource(): Promise<{ taskId: string; payload: string }>;
    }).replaySource();
    await env.R2_PAYLOADS.delete(await spilledOf(envName, source));
    await expect(
      enqueue(ns, envName, "sq", from.taskId, undefined, replay, { replayOf: source, raw: from.payload })
    ).rejects.toThrow(/runmill_replay_payload_unavailable/);
    expect(await recordOf(ns, envName, replay)).toBeUndefined();
  });
});

describe("a prune that cannot finish", () => {
  it("is tried again after as long as it has waited, from an hour up to a day", async () => {
    const ns = env.RUNMILL_PRUNE;
    const envName = `prune-retry-${++seq}`;
    const runId = `run_01pruneretry${seq}`.padEnd(30, "0") as RunId;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const hour = 3_600_000;
    try {
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: ["deleteTagRun"] });
      await enqueue(ns, envName, "pq", "simple", { n: 1 }, runId, { tags: ["retry"] });
      await waitFor(async () => chaosFaults(envName).length, (n) => n >= 3);
      await sleep(200);
      const first = (await alarmOf(ns, envName, runId)) - Date.now();
      expect(first).toBeGreaterThan(0.95 * hour);
      expect(first).toBeLessThan(1.25 * hour);

      // Kept for ten hours past its prune time, then for three days.
      for (const [waited, least, most] of [
        [10 * hour, 10 * hour, 12.5 * hour],
        [72 * hour, 24 * hour, 30 * hour],
      ] as const) {
        await setPruneDue(ns, envName, runId, Date.now() - waited);
        await reset(ns, runDOName(envName, runId));
        const faults = chaosFaults(envName).length;
        await waitFor(
          () => firePrune(ns, envName, runId),
          () => chaosFaults(envName).length >= faults + 3
        );
        const next = (await alarmOf(ns, envName, runId)) - Date.now();
        expect(next).toBeGreaterThan(least - 60_000);
        expect(next).toBeLessThan(most);
      }
      expect((await recordOf(ns, envName, runId))?.status).toBe("completed");
    } finally {
      errors.mockRestore();
    }
  });

  it("is tried again at a time of its own, not with every run kept as long", async () => {
    const ns = env.RUNMILL_PRUNE;
    const envName = `prune-jitter-${++seq}`;
    const runIds = [0, 1, 2].map((i) => `run_01prunejitter${seq}x${i}`.padEnd(30, "0") as RunId);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      chaosEnvs.push(envName);
      setChaosInjector(envName, { seed: 1, rate: 1, modes: ["before"], methods: ["deleteTagRun"] });
      for (const runId of runIds) await enqueue(ns, envName, "pq", "simple", { n: 1 }, runId, { tags: ["jitter"] });
      await waitFor(async () => chaosFaults(envName).length, (n) => n >= 9);
      await sleep(200);
      // The three were due at the same moment ten hours ago, and are tried now.
      const due = Date.now() - 10 * 3_600_000;
      const waits: number[] = [];
      for (const runId of runIds) {
        await setPruneDue(ns, envName, runId, due);
        await reset(ns, runDOName(envName, runId));
        const res = await (runOf(ns, envName, runId) as unknown as {
          pruneRun(callerDeletesIndex?: boolean): Promise<{ pruned: boolean; retryAt?: number }>;
        }).pruneRun(true);
        expect(res.pruned).toBe(false);
        waits.push(res.retryAt! - due);
      }
      // Without the random part the three would be due within the few
      // seconds these attempts took of each other.
      expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(60_000);
    } finally {
      errors.mockRestore();
    }
  });
});
