/**
 * Queue and index shards an older engine built, at formats 25 and 31, with
 * work in them, opened by this one.
 *
 * Such a shard is full: it climbs the real rungs and keeps the ladder's
 * tables, indexes and lane triggers (see `queue-shape.ts`), however many items
 * it holds, since no rung converts a large table. These tests fill a shard as
 * the older engine left it (items waiting, due and delayed, executing under a
 * lease, parked; a deduplication key; lane records where the format has them;
 * index rows) and show this engine reading the same numbers and order from it
 * and finishing every piece of that work.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  bootstrapMeta,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  ensureFormat,
  indexDOName,
  queryRuns,
  queueDOName,
  runDOName,
  shardOf,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { events } from "./fixtures/worker";
import { expectQueueLanesInStep } from "./lanes";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

let seq = 0;
const raw = (name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name));
const stubOf = <T>(name: string) => raw(name) as unknown as T;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const payload = (v: unknown) => superjson.stringify(v);

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await sleep(25);
  }
}

type QueueStub = {
  enqueue(a: unknown): Promise<{ runId: RunId; deduplicated: boolean }>;
  stats(): Promise<QueueStats>;
};

for (const version of [25, 31]) {
  describe(`queue and index shards written at format ${version}`, () => {
    it("read the same and finish their work: order, counts, keys, listings", { timeout: 90_000 }, async () => {
      const e = `upg${version}x${++seq}`;
      const now = Date.now();
      const old = now - 2 * 3_600_000;

      /** Build `name` at `version` through the real ladder, named, then fill it. */
      const build = (name: string, role: string, key: string, fill: (sql: SqlStorage, has: (c: string) => boolean) => void) =>
        runInDurableObject(raw(name), async (_i, state) => {
          const sql = state.storage.sql;
          ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, version);
          for (const [k, v] of [["do_env", e], ["do_role", role], ["do_key", key]]) {
            sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?)`, k, v);
          }
          const cols = new Set(
            role === "queue"
              ? sql.exec(`PRAGMA table_info(queue_item)`).toArray().map((c) => String(c.name))
              : []
          );
          fill(sql, (c) => cols.has(c));
        });
      /** Insert an item with the columns this format has. */
      const item = (sql: SqlStorage, has: (c: string) => boolean, values: Record<string, unknown>) => {
        const entries = Object.entries(values).filter(([c]) => has(c));
        sql.exec(
          `INSERT INTO queue_item (${entries.map(([c]) => c).join(", ")}) VALUES (${entries.map(() => "?").join(", ")})`,
          ...(entries.map(([, v]) => v) as SqlStorageValue[])
        );
      };

      // A one-slot queue with three due items of equal score, stored in an
      // order their run ids do not have: admission keeps the stored order.
      const order = ["run_upz", "run_upa", "run_upm"].map((r) => `${r}${version}x${seq}`);
      await build(queueDOName(e, "solo"), "queue", "solo", (sql, has) => {
        for (const [i, runId] of order.entries()) {
          item(sql, has, {
            run_id: runId,
            task_id: "record",
            payload: payload({ tag: `${e}:${i}` }),
            score: now - 1_000,
            state: "pending",
            enqueued_at: now - 1_000,
          });
        }
      });

      // A queue holding one item in each state, and a key.
      const runs = {
        executing: `run_upexec${version}x${seq}` as RunId,
        parked: `run_uppark${version}x${seq}` as RunId,
        delayed: `run_updelay${version}x${seq}` as RunId,
        keyed: `run_upkey${version}x${seq}` as RunId,
      };
      await build(queueDOName(e, "simple"), "queue", "simple", (sql, has) => {
        const base = { task_id: "simple", payload: payload({ n: 3 }), enqueued_at: old };
        item(sql, has, { ...base, run_id: runs.executing, score: old, state: "executing", started: 1, leased_at: old, dispatch_ack: 1, dispatch_lease: old });
        item(sql, has, { ...base, run_id: runs.parked, score: old, state: "parked", started: 1, resume_at: old, parked_at: old });
        item(sql, has, { ...base, run_id: runs.delayed, score: now + 1_500, state: "pending" });
        item(sql, has, { ...base, run_id: runs.keyed, score: now + 1_500, state: "pending", concurrency_key: "tenant-1" });
        sql.exec(`INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)`, "order-1", runs.keyed, now + 86_400_000);
      });

      // An index shard holding three finished runs.
      const bucket = Math.floor(now / DEFAULT_INDEX_BUCKET_MS);
      const listed: RunId[] = [];
      while (listed.length < 3) {
        const id = `run_uplist${version}x${seq}n${listed.length}${Math.random().toString(36).slice(2, 6)}` as RunId;
        if (shardOf(id, DEFAULT_INDEX_SHARDS) === 0) listed.push(id);
      }
      await build(indexDOName(e, bucket, 0), "index", `${bucket}:0`, (sql) => {
        for (const [i, id] of listed.entries()) {
          const at = now - 10_000 + i * 1_000;
          sql.exec(
            `INSERT INTO index_run (run_id, task_id, status, queue, created_at, updated_at, started_at, finished_at)
             VALUES (?, 'simple', ?, 'simple', ?, ?, ?, ?)`,
            id,
            i === 1 ? "failed" : "completed",
            at - 500,
            at,
            at - 500,
            at
          );
        }
      });

      // The first call migrates. The counts are the ones the items say.
      const simple = stubOf<QueueStub>(queueDOName(e, "simple"));
      expect(await simple.stats()).toMatchObject({ pending: 2, executing: 1, parked: 1, duePending: 0, lanes: 2 });
      expect(await stubOf<QueueStub>(queueDOName(e, "solo")).stats()).toMatchObject({
        pending: 3,
        executing: 0,
        duePending: 3,
      });
      const rows = await queryRuns(env.RUNMILL, { env: e, since: now - 3_600_000, until: now + 3_600_000 });
      expect(rows.map((r) => r.runId)).toEqual([...listed].reverse());

      // The key still deduplicates.
      expect(
        await simple.enqueue({ env: e, queue: "simple", taskId: "simple", payload: payload({ n: 3 }), idempotencyKey: "order-1" })
      ).toEqual({ runId: runs.keyed, deduplicated: true });

      // Every piece of work finishes: the one-slot queue in its stored order.
      await stubOf<QueueStub>(queueDOName(e, "solo")).enqueue({
        env: e,
        queue: "solo",
        taskId: "record",
        payload: payload({ tag: `${e}:3` }),
      });
      for (const runId of [...order, ...Object.values(runs)]) {
        await waitFor(
          () => stubOf<{ getState(): Promise<RunSnapshot> }>(runDOName(e, runId as RunId)).getState().catch(() => undefined),
          (s) => s?.status === "completed",
          60_000
        );
      }
      expect(events.filter((ev) => ev.tag.startsWith(`${e}:`)).map((ev) => ev.tag)).toEqual(
        [0, 1, 2, 3].map((i) => `${e}:${i}`)
      );
      for (const q of ["simple", "solo"]) {
        await waitFor(() => stubOf<QueueStub>(queueDOName(e, q)).stats(), (s) => s.pending + s.executing + s.parked === 0);
        await expectQueueLanesInStep(queueDOName(e, q));
        const meta = await runInDurableObject(raw(queueDOName(e, q)), async (_i, state) =>
          Object.fromEntries(
            state.storage.sql.exec(`SELECT key, value FROM _rm_meta WHERE key IN ('format_version', 'object')`).toArray().map((r) => [r.key, r.value])
          )
        );
        // Still full: at the current format, with no `object` row.
        expect(meta).toEqual({ format_version: String(ENGINE_FORMAT_VERSION) });
      }
      // The old rows are listed with the new runs, newest first.
      const after = await queryRuns(env.RUNMILL, { env: e, since: now - 3_600_000, until: Date.now() + 3_600_000 });
      expect(after.map((r) => r.runId).slice(-3)).toEqual([...listed].reverse());
    });
  });
}
