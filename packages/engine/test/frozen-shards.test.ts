/**
 * Lean shards frozen at each format (see `fixtures/frozen-shards.ts`),
 * rebuilt from that format's frozen lean layout and rows, and opened by this
 * engine: it climbs whatever rungs came since, reads the same answers from
 * them, and finishes their work.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ENGINE_FORMAT_VERSION,
  indexDOName,
  queueDirDOName,
  queueDOName,
  runDOName,
  scheduleDOName,
  tagDOName,
  type IndexRow,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { writeStoredObject } from "../src/do/layout";
import type { DORole } from "../src/do/naming";
import { events } from "./fixtures/worker";
import { FROZEN_LEAN_LAYOUTS } from "./fixtures/lean-layouts";
import { FROZEN_SHARDS, type FrozenShard } from "./fixtures/frozen-shards";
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

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = String(err);
    }
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(last)}`);
    await sleep(25);
  }
}

/** Rebuild `shard` as a lean `role` object of format `version` under `name`, in environment `e`. */
async function rebuild(version: number, role: DORole, name: string, e: string, shard: FrozenShard): Promise<void> {
  const layout = FROZEN_LEAN_LAYOUTS[version]!;
  const { eager } = layout.roles[role]!;
  // Its eager tables, and each lazy one it had written to.
  const tables = [...new Set(["_rm_meta", ...eager, ...Object.keys(shard.rows)])];
  await runInDurableObject(raw(name), async (_i, state) => {
    const sql = state.storage.sql;
    const statements = tables.map((t) => layout.tables[t]!);
    const later = statements.flatMap((s) => s.slice(1));
    // Tables and indexes, then the rows, then the triggers: the frozen rows
    // already hold what the triggers wrote when the work was done.
    for (const s of statements) sql.exec(s[0]!);
    for (const s of later.filter((x) => !/^CREATE TRIGGER/i.test(x))) sql.exec(s);
    for (const [table, rows] of Object.entries(shard.rows)) {
      for (const row of rows) {
        const cols = Object.keys(row);
        sql.exec(
          `INSERT INTO "${table}" (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          ...cols.map((c) => row[c]!)
        );
      }
    }
    for (const s of later.filter((x) => /^CREATE TRIGGER/i.test(x))) sql.exec(s);
    writeStoredObject(sql, { layout: "lean", role, env: e, key: shard.key });
  });
}

const formatOf = (name: string) =>
  runInDurableObject(raw(name), async (_i, state) =>
    String(state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value)
  );

for (const [v, frozen] of Object.entries(FROZEN_SHARDS)) {
  const version = Number(v);
  describe(`lean shards frozen at format ${version}`, () => {
    it("a queue shard: the same stats and key, then every run finished in step", { timeout: 60_000 }, async () => {
      const e = `frozenq${version}x${++seq}`;
      const shard = frozen.queue!;
      const name = queueDOName(e, shard.key);
      // The key's expiry is moved out, so the frozen key has not aged out
      // by the time the test runs.
      const rows = {
        ...shard.rows,
        idem: shard.rows.idem!.map((r) => ({ ...r, expires_at: Date.now() + 86_400_000 })),
      };
      await rebuild(version, "queue", name, e, { ...shard, rows });
      type Q = { stats(): Promise<QueueStats>; resumeQueue(): Promise<QueueStats>; enqueue(a: unknown): Promise<unknown> };
      const q = () => stubOf<Q>(name);
      expect(await q().stats()).toMatchObject({ pending: 4, executing: 1, parked: 0, lanes: 2, paused: true });
      expect(await formatOf(name)).toBe(String(ENGINE_FORMAT_VERSION));
      await expectQueueLanesInStep(name);
      expect(
        await q().enqueue({ env: e, queue: shard.key, taskId: "record", payload: "null", idempotencyKey: "order-1" })
      ).toEqual({ runId: "run_frozenq1", deduplicated: true });
      await q().resumeQueue();
      const runs = shard.rows.queue_item!.map((r) => String(r.run_id) as RunId);
      for (const runId of runs) {
        await waitFor(() => stubOf<{ getState(): Promise<RunSnapshot> }>(runDOName(e, runId)).getState(), (s) => s.status === "completed");
      }
      // Each frozen run ran once, under its own payload.
      const tags = shard.rows.queue_item!.map((r) => JSON.parse(String(r.payload)).json.tag as string);
      for (const tag of tags) expect(events.filter((ev) => ev.tag === tag && ev.kind === "start"), tag).toHaveLength(1);
      await waitFor(() => q().stats(), (s) => s.pending + s.executing === 0);
      await expectQueueLanesInStep(name);
    });

    it("an index shard and a tag object: the same rows, newest created first", async () => {
      const e = `frozeni${version}x${++seq}`;
      const index = frozen.index!;
      const [bucket, shardNo] = index.key.split(":").map(Number) as [number, number];
      const indexName = indexDOName(e, bucket, shardNo);
      await rebuild(version, "index", indexName, e, index);
      const tag = frozen.tag!;
      const tagName = tagDOName(e, tag.key);
      await rebuild(version, "tag", tagName, e, tag);
      const expected = [...index.rows.index_run!]
        .sort((a, b) => Number(b.created_at) - Number(a.created_at) || String(b.run_id).localeCompare(String(a.run_id)))
        .map((r) => r.run_id);
      const times = index.rows.index_run!.map((r) => Number(r.created_at));
      type I = { indexQuery(a: unknown): Promise<IndexRow[]>; tagQuery(a: unknown): Promise<IndexRow[]> };
      const listed = await stubOf<I>(indexName).indexQuery({
        env: e,
        key: index.key,
        since: Math.min(...times) - 1,
        until: Math.max(...times) + 1,
        limit: 10,
      });
      expect(listed.map((r) => r.runId)).toEqual(expected);
      expect(listed.find((r) => r.status === "failed")?.errorName).toBe("AbortRunError");
      const tagged = await stubOf<I>(tagName).tagQuery({ env: e, key: tag.key, limit: 10 });
      expect(tagged.map((r) => r.runId)).toEqual(expected);
      expect(await stubOf<I>(tagName).tagQuery({ env: e, key: tag.key, status: "failed", limit: 10 })).toHaveLength(1);
      for (const name of [indexName, tagName]) expect(await formatOf(name)).toBe(String(ENGINE_FORMAT_VERSION));
    });

    it("the queue directory and a schedule: the same queues, and the schedule ticks from its stored time", { timeout: 60_000 }, async () => {
      const e = `frozens${version}x${++seq}`;
      const dir = frozen.queuedir!;
      await rebuild(version, "queuedir", queueDirDOName(e), e, dir);
      expect(await stubOf<{ queueDirList(a: unknown): Promise<string[]> }>(queueDirDOName(e)).queueDirList({ env: e })).toEqual(
        dir.rows.queue_dir!.map((r) => r.shard_key)
      );
      const sched = frozen.schedule!;
      const name = scheduleDOName(e, sched.key);
      await rebuild(version, "schedule", name, e, sched);
      type S = {
        scheduleState(): Promise<{ nextTick?: number; lastTick?: number; active: boolean }>;
        advanceClock(ms: number): Promise<void>;
        deleteSchedule(): Promise<boolean>;
      };
      const ticks = JSON.parse(String(sched.rows._rm_meta!.find((r) => r.key === "sched_ticks")!.value)) as { n: number };
      const state = await stubOf<S>(name).scheduleState();
      expect(state).toMatchObject({ active: true, nextTick: ticks.n });
      // The clock moved on to its stored next tick fires it.
      await stubOf<S>(name).advanceClock(Math.max(1, ticks.n - Date.now() + 1_000));
      const after = await waitFor(() => stubOf<S>(name).scheduleState(), (s) => s.lastTick !== undefined);
      expect(after.lastTick).toBeGreaterThanOrEqual(ticks.n);
      expect(after.nextTick!).toBeGreaterThan(after.lastTick!);
      expect(await stubOf<S>(name).deleteSchedule()).toBe(true);
    });
  });
}
