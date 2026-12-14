/**
 * An object whose storage this engine cannot open keeps its alarm.
 *
 * After a rollback, storage a newer engine migrated is refused by every entry
 * point, the alarm included. An alarm that throws is retried a few times by
 * the platform and then never fires again, so a sleeping run, a schedule, or a
 * finished run's retention would be lost for good. The alarm instead puts
 * itself back, a minute out and then twice as far each time up to a quarter
 * of an hour, and does nothing else, until an engine that can read the
 * storage is deployed again. A rung that throws partway (here, a test's
 * own: the engine has none yet) is handled the same way.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENGINE_FORMAT_VERSION,
  queueDOName,
  setTestLadder,
  runDOName,
  type QueueStats,
  type RunSnapshot,
  type RunId,
} from "../src/index";
import { ifTable } from "../src/do/layout";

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
    // The engine has no rungs yet, so this one is the test's: it adds a
    // column and then throws, as a rung that fails partway would, until it
    // is told not to. Its transaction takes the column back each time.
    let failing = true;
    const target = ENGINE_FORMAT_VERSION + 1;
    try {
      await delayedItem();
      await rewrite(pastDelay);
      setTestLadder({
        target,
        rungs: [
          {
            to: target,
            describe: "a column on queue items",
            // Through `ifTable`, as a real rung goes: every object that
            // wakes while the test's rungs are set climbs them.
            up: (sql) =>
              ifTable(sql, "queue_item", () => {
                sql.exec(`ALTER TABLE queue_item ADD COLUMN test_rung INTEGER`);
                if (failing) throw new Error("the test's rung fails partway");
              }),
          },
        ],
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
      expect(errors.mock.calls.some((c) => /fails partway/.test(String(c.join(" "))))).toBe(true);

      // Whatever made the rung fail is gone, and the rung runs once, on
      // storage as format 1 left it.
      failing = false;
      expect(await fire()).toBe(true);
      await drained();
      const version = await reopened(() => runInDurableObject(queue(), async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value
      ));
      expect(version).toBe(String(target));
    } finally {
      setTestLadder(undefined);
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

describe("a format row that is not a format", () => {
  it("is refused on every call, without a write, whatever it holds", async () => {
    await delayedItem();
    const q = () => queue() as unknown as QueueStub;
    const contents = () =>
      reopened(() =>
        runInDurableObject(queue(), async (_i, state) => ({
          meta: state.storage.sql.exec(`SELECT key, value FROM _rm_meta ORDER BY key`).toArray(),
          items: state.storage.sql.exec(`SELECT * FROM queue_item ORDER BY run_id`).toArray(),
          alarm: await state.storage.getAlarm(),
        }))
      );
    // Each a damaged row: none is how an engine writes a format. `1.5` was
    // refused as newer, `1e0` and ` 1 ` opened as format 1, and the rest
    // failed as an incomplete migration.
    for (const value of ["0", "-1", "", "abc", "1.5", "1e0", " 1 ", "01"]) {
      await rewrite((sql) => sql.exec(`UPDATE _rm_meta SET value = ? WHERE key = 'format_version'`, value));
      const before = await contents();
      const refused = `holds ${JSON.stringify(value)}, which is not a format`;
      // The same instance answers each of these in turn.
      await expect(reopened(() => q().stats()), value).rejects.toThrow(refused);
      await expect(reopened(() => q().stats()), value).rejects.toThrow(refused);
      await expect(
        reopened(() => q().enqueue({ env: testEnv, queue: QUEUE, taskId: "simple", payload: "null" })),
        value
      ).rejects.toThrow(refused);
      expect(await contents(), value).toEqual(before);
    }
    // Put back, the queue opens.
    await rewrite((sql) =>
      sql.exec(`UPDATE _rm_meta SET value = ? WHERE key = 'format_version'`, String(ENGINE_FORMAT_VERSION))
    );
    expect((await reopened(() => q().stats())).pending).toBe(1);
  });
});
