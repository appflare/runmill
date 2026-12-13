/**
 * An object whose storage this engine cannot open keeps its alarm.
 *
 * After a rollback, storage a newer engine migrated is refused by every entry
 * point, the alarm included. An alarm that throws is retried a few times by
 * the platform and then never fires again, so a sleeping run, a schedule, or a
 * finished run's retention would be lost for good. The alarm instead puts
 * itself back, a minute out and then twice as far each time up to a quarter
 * of an hour, and does nothing else, until an engine that can read the
 * storage is deployed again. A rung that throws partway is handled the same
 * way.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapMeta,
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  ensureFormat,
  queueDOName,
  runDOName,
  type QueueStats,
  type RunSnapshot,
  type RunId,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    delay?: number;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
  stats(): Promise<QueueStats>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `fmtalarm${++uniq}`;
});

const QUEUE = "solo";
const queue = () => env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(testEnv, QUEUE)));

/** Change the object's storage, then drop the instance so the next call reopens it. */
async function rewrite(change: (sql: SqlStorage) => void): Promise<void> {
  await reopened(() => runInDurableObject(queue(), async (_i, state) => change(state.storage.sql)));
  await runInDurableObject(queue(), async (_i, state) => {
    try {
      state.abort("reopen");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

const pendingAlarm = () =>
  reopened(() => runInDurableObject(queue(), async (_i, state) => state.storage.getAlarm()));

/** Retry a call that lands on the instance `rewrite` dropped. */
async function reopened<T>(call: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await call();
    } catch (err) {
      if (i >= 5 || !/reopen|outputGateBroken/i.test(String(err))) throw err;
    }
  }
}

/** Fire the alarm, as the platform would. */
const fire = () => reopened(() => runDurableObjectAlarm(queue()));

/** A queue holding one item delayed past now, whose alarm is the only thing that will start it. */
async function delayedItem(): Promise<void> {
  const stub = queue();
  const q = stub as unknown as QueueStub;
  const { runId } = await q.enqueue({
    env: testEnv,
    queue: QUEUE,
    taskId: "simple",
    payload: superjson.stringify({}),
    delay: 30_000,
  });
  expect(runId).toBeTruthy();
  expect(await pendingAlarm()).not.toBeNull();
}

/** Move the object's clock past the item's delay without running anything. */
const pastDelay = (sql: SqlStorage) =>
  sql.exec(`INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('clock_offset', '31000')`);

async function drained(): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const s = await reopened(() => (queue() as unknown as QueueStub).stats());
    if (s.pending === 0 && s.executing === 0) return;
    if (Date.now() > deadline) throw new Error(`queue never drained: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("an alarm on storage this engine cannot open", () => {
  it("keeps re-arming while the storage is newer, and runs once it can be read", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await delayedItem();
      await rewrite((sql) => {
        pastDelay(sql);
        sql.exec(
          `UPDATE _rm_meta SET value = ? WHERE key = 'format_version'`,
          String(ENGINE_FORMAT_VERSION + 1)
        );
      });
      const delays: number[] = [];
      for (let i = 0; i < 8; i++) {
        const fired = Date.now();
        expect(await fire()).toBe(true);
        const at = await pendingAlarm();
        expect(at).not.toBeNull();
        delays.push(Math.round((at! - fired) / 60_000));
      }
      // A minute out, then twice as far each time, up to a quarter of an hour.
      expect(delays).toEqual([1, 2, 4, 8, 15, 15, 15, 15]);
      // Nothing else was touched: the version is the newer one still.
      const version = await reopened(() => runInDurableObject(queue(), async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value
      ));
      expect(version).toBe(String(ENGINE_FORMAT_VERSION + 1));
      // Every refusal was logged.
      expect(errors.mock.calls.filter((c) => /storage format/.test(String(c.join(" ")))).length).toBe(8);

      // The newer engine is deployed again (here: the storage is put back to
      // a version this engine reads), and the next firing does the work.
      await rewrite((sql) =>
        sql.exec(
          `UPDATE _rm_meta SET value = ? WHERE key = 'format_version'`,
          String(ENGINE_FORMAT_VERSION)
        )
      );
      expect(await fire()).toBe(true);
      await drained();
    } finally {
      errors.mockRestore();
    }
  });

  it("keeps re-arming while a rung throws partway, and migrates once it can", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // A queue shard an engine at v30 wrote: built through the real rungs,
      // named in its rows, holding one item that is due, and an alarm. One of
      // v31's columns is already there, so rung 31 adds it again without a
      // guard and throws on every wake, as a rung that fails would.
      await runInDurableObject(queue(), async (_i, state) => {
        const sql = state.storage.sql;
        ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, 30);
        for (const [key, value] of [
          ["do_env", testEnv],
          ["do_role", "queue"],
          ["do_key", QUEUE],
        ]) {
          sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?)`, key, value);
        }
        sql.exec(
          `INSERT INTO queue_item (run_id, task_id, payload, score, state, enqueued_at)
           VALUES ('run_fmtalarm', 'simple', ?, ?, 'pending', ?)`,
          superjson.stringify({}),
          Date.now() - 1_000,
          Date.now() - 1_000
        );
        sql.exec(`ALTER TABLE schedule_registry ADD COLUMN due_at INTEGER`);
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      const delays: number[] = [];
      for (let i = 0; i < 3; i++) {
        const fired = Date.now();
        expect(await fire()).toBe(true);
        const at = await pendingAlarm();
        expect(at).not.toBeNull();
        delays.push(Math.round((at! - fired) / 60_000));
      }
      expect(delays).toEqual([1, 2, 4]);
      expect(errors.mock.calls.some((c) => /duplicate column/i.test(String(c.join(" "))))).toBe(true);

      // Whatever made the rung fail is gone (here: the column it adds), and
      // every rung from 31 on runs once, on storage as v30 left it.
      await rewrite((sql) => sql.exec(`ALTER TABLE schedule_registry DROP COLUMN due_at`));
      expect(await fire()).toBe(true);
      await drained();
      const version = await reopened(() => runInDurableObject(queue(), async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value
      ));
      expect(version).toBe(String(ENGINE_FORMAT_VERSION));
    } finally {
      errors.mockRestore();
    }
  });

  it("keeps re-arming on a run object whose format is newer, without touching its run, and resumes once it can be read", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // A run parked on a day's sleep: its alarm is the only thing that
      // will wake it. A run object keeps its format on its `run` key.
      const runId = `run_fmtalarm${uniq}` as RunId;
      const run = () => env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(testEnv, runId)));
      type RunStub = { start(a: unknown): Promise<RunSnapshot>; getState(): Promise<RunSnapshot> };
      const parked = await (run() as unknown as RunStub).start({
        env: testEnv,
        runId,
        taskId: "catch-sleep",
        payload: superjson.stringify(null),
      });
      expect(parked.status).toBe("waiting");
      /** Change the run key and the clock, then drop the instance. */
      const rewriteRun = async (format: number) => {
        await reopened(() =>
          runInDurableObject(run(), async (_i, state) => {
            const held = state.storage.kv.get<Record<string, unknown>>("run")!;
            state.storage.kv.put("run", { ...held, format });
            state.storage.kv.put("meta:clock_offset", String(86_400_000 + 1_000));
          })
        );
        await runInDurableObject(run(), async (_i, state) => {
          try {
            state.abort("reopen");
          } catch {
            // abort() throws by design once it has scheduled the reset.
          }
        }).catch(() => {});
      };
      const runState = () =>
        reopened(() =>
          runInDurableObject(run(), async (_i, state) => ({
            run: state.storage.kv.get("run"),
            keys: [...state.storage.kv.list()].map(([k]) => k).filter((k) => !k.startsWith("runmill:")),
            alarm: await state.storage.getAlarm(),
          }))
        );
      await rewriteRun(ENGINE_FORMAT_VERSION + 1);
      const before = await runState();
      const delays: number[] = [];
      for (let i = 0; i < 4; i++) {
        const fired = Date.now();
        expect(await reopened(() => runDurableObjectAlarm(run()))).toBe(true);
        const after = await runState();
        expect(after.alarm).not.toBeNull();
        delays.push(Math.round((after.alarm! - fired) / 60_000));
        // Nothing but the alarm and the refusal count was touched.
        expect({ ...after, alarm: null }).toEqual({ ...before, alarm: null });
      }
      expect(delays).toEqual([1, 2, 4, 8]);
      expect(errors.mock.calls.filter((c) => /storage format/.test(String(c.join(" ")))).length).toBe(4);

      // Readable again, the next firing wakes the run, which finishes.
      await rewriteRun(ENGINE_FORMAT_VERSION);
      expect(await reopened(() => runDurableObjectAlarm(run()))).toBe(true);
      const deadline = Date.now() + 15_000;
      let done = await reopened(() => (run() as unknown as RunStub).getState());
      while (done.status !== "completed" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        done = await reopened(() => (run() as unknown as RunStub).getState());
      }
      expect(done.status).toBe("completed");
    } finally {
      errors.mockRestore();
    }
  });
});
