/**
 * Dynamic schedules: rows read and written by one create, one tick, one list
 * page of an owner, and one list page of everything, at 100,000 schedules
 * across 10,000 owners. A tick must touch no directory.
 *
 * The 100,000 rows are seeded straight into the sixteen directory shards,
 * each on the shard its key hashes to. Of the 10,000 owner directories only
 * the measured owner's is seeded (its ten rows): an owner directory holds that
 * owner's rows and nothing else, so the other 9,999 cannot change what one
 * owner's page costs.
 *
 * The alert hub's watchdog registry is seeded too, with one row per schedule,
 * each due well in the future: every active schedule has a row there, and a
 * create, a tick and a sweep each touch the hub. The minute schedule shows
 * what the hub pays per tick of a schedule that fires often, averaged over
 * two hours of ticks.
 */
import { describe, it } from "vitest";
import superjson from "superjson";
import {
  scheduleDOName,
  scheduleOwnerDOName,
  scheduleShardDOName,
  shardIndexFor,
  SCHEDULE_DIR_SHARDS,
} from "../src/index";
import { fmt, instrument, seed, stub, take, topOf, type Counts } from "./lib";

const SCHEDULES = 100_000;
const OWNERS = 10_000;
const PAGE = 100;
const MINUTE_TICKS = 120;

const INSERT = `INSERT INTO sched_dir (task_id, schedule_id, external_id, active, cron, every_ms, timezone, anchor, created_at, updated_at, version)
  VALUES ('noop', ?, ?, 1, NULL, 3600000, NULL, ?, ?, ?, 1)`;

const line = (label: string, c: Counts, per = 1) =>
  `${label.padEnd(34)} read=${fmt(c.read / per)} written=${fmt(c.written / per)} stmts=${fmt(c.stmts / per)}` +
  (c.read > 0 ? `; top: ${topOf(c, per)}` : "");

const sum = (cs: Counts[]): Counts => ({
  read: cs.reduce((n, c) => n + c.read, 0),
  written: cs.reduce((n, c) => n + c.written, 0),
  stmts: cs.reduce((n, c) => n + c.stmts, 0),
  top: cs.flatMap((c) => c.top).sort((a, b) => b[1] - a[1]).slice(0, 3),
});

describe("dynamic schedule cost at 100,000 schedules over 10,000 owners", () => {
  it("create, tick, owner page, everything page", async () => {
    const e = `bench-sched-${Date.now()}`;
    const now = Date.now();
    const shardNames = Array.from({ length: SCHEDULE_DIR_SHARDS }, (_, i) => scheduleShardDOName(e, i));
    const owner = "o42";
    const ownerName = scheduleOwnerDOName(e, owner);

    // Give every directory its identity and tables, then seed it.
    const bootstrap = (name: string, role: "schedshard" | "schedowner", key: string) =>
      stub(name).scheduleDirRemove({ env: e, role, key, taskId: "noop", id: "-", version: 0 });
    for (let i = 0; i < SCHEDULE_DIR_SHARDS; i++) await bootstrap(shardNames[i]!, "schedshard", String(i));
    await bootstrap(ownerName, "schedowner", owner);
    const byShard: number[][] = Array.from({ length: SCHEDULE_DIR_SHARDS }, () => []);
    for (let i = 0; i < SCHEDULES; i++) {
      byShard[shardIndexFor(`noop::s${i}`, SCHEDULE_DIR_SHARDS)]!.push(i);
    }
    const id = (i: number) => `s${String(i).padStart(6, "0")}`;
    for (let s = 0; s < SCHEDULE_DIR_SHARDS; s++) {
      const rows = byShard[s]!;
      await seed(shardNames[s]!, INSERT, rows.length, (k) => {
        const i = rows[k]!;
        return [id(i), `o${i % OWNERS}`, now, now, now];
      });
    }
    // The hub's registry: one row per schedule, none of them overdue.
    const hubName = `${e}:alert:hub`;
    await stub(hubName).registerSchedule({
      env: e,
      key: "noop::boot",
      taskId: "noop",
      nextTick: now + 86_400_000,
      until: now + 86_400_000,
      version: 0,
    });
    await seed(
      hubName,
      `INSERT INTO schedule_registry (key, task_id, next_tick, updated_at, due_at, version) VALUES (?, 'noop', ?, ?, ?, 0)`,
      SCHEDULES,
      (i) => {
        const at = now + 86_400_000 + i * 1000;
        return [`noop::${id(i)}`, at, now, at];
      }
    );
    const mine = Array.from({ length: SCHEDULES / OWNERS }, (_, k) => 42 + k * OWNERS);
    await seed(ownerName, INSERT, mine.length, (k) => [id(mine[k]!), owner, now, now, now]);

    // Warm the alert hub with another schedule, so the create below does not
    // also pay for the hub's first wake in this environment.
    await stub(scheduleDOName(e, "noop::warm")).configureSchedule({
      env: e,
      key: "noop::warm",
      taskId: "noop",
      queue: "noop",
      everyMs: 3_600_000,
      payloadJson: superjson.stringify({ n: 0 }),
      id: "warm",
    });

    // One create: the schedule object, its shard, its owner, and the alert
    // hub's watchdog registry (which every active schedule already pays). A
    // new schedule object migrates its fresh storage on this first call; the
    // update after it shows the steady cost.
    const key = "noop::new-1";
    const scheduleName = scheduleDOName(e, key);
    const shardName = scheduleShardDOName(e, shardIndexFor(key, SCHEDULE_DIR_SHARDS));
    for (const n of [scheduleName, ownerName, hubName, ...shardNames]) await instrument(n);
    for (const n of [scheduleName, ownerName, hubName, ...shardNames]) await take(n);
    await stub(scheduleName).configureSchedule({
      env: e,
      key,
      taskId: "noop",
      queue: "noop",
      everyMs: 3_600_000,
      payloadJson: superjson.stringify({ n: 1 }),
      id: "new-1",
      externalId: owner,
    });
    const create = {
      schedule: await take(scheduleName),
      shard: await take(shardName),
      owner: await take(ownerName),
      hub: await take(hubName),
    };
    for (const n of shardNames) await take(n);
    const configure = (everyMs: number) =>
      stub(scheduleName).configureSchedule({
        env: e,
        key,
        taskId: "noop",
        queue: "noop",
        everyMs,
        payloadJson: superjson.stringify({ n: 1 }),
        id: "new-1",
        externalId: owner,
      });
    await configure(7_200_000);
    const update = {
      schedule: await take(scheduleName),
      shard: await take(shardName),
      owner: await take(ownerName),
      hub: await take(hubName),
    };
    for (const n of shardNames) await take(n);

    // One tick: the schedule object fires; the directories must see nothing.
    await stub(scheduleName).advanceClock(7_200_000 + 1_000);
    const tick = {
      schedule: await take(scheduleName),
      hub: await take(hubName),
      owner: await take(ownerName),
      shards: sum(await Promise.all(shardNames.map((n) => take(n)))),
    };

    // An owner page, as `schedules.list({ externalId })` asks for it: one
    // row past the page, to learn whether another follows.
    await stub(ownerName).scheduleDirList({ env: e, role: "schedowner", key: owner, limit: PAGE + 1 });
    const ownerPage = await take(ownerName);

    // One watchdog sweep: the hub's clock carried past its sweep interval.
    await take(hubName);
    await stub(hubName).advanceClock(3_600_000 + 1_000);
    const sweep = await take(hubName);

    // A schedule that fires every minute, over two hours of ticks.
    const minuteKey = "noop::minute";
    const minuteName = scheduleDOName(e, minuteKey);
    await stub(minuteName).configureSchedule({
      env: e,
      key: minuteKey,
      taskId: "noop",
      queue: "noop",
      everyMs: 60_000,
      payloadJson: superjson.stringify({ n: 2 }),
      id: "minute",
    });
    await take(hubName);
    for (let i = 0; i < MINUTE_TICKS; i++) await stub(minuteName).advanceClock(60_000);
    const minute = await take(hubName);

    // A page of everything, first and from the middle: every shard asked for
    // a page past the cursor, which is what the merge needs.
    const everything = async (after?: { taskId: string; id: string }) => {
      await Promise.all(
        shardNames.map((n, i) =>
          stub(n).scheduleDirList({ env: e, role: "schedshard", key: String(i), after, limit: PAGE + 1 })
        )
      );
      return sum(await Promise.all(shardNames.map((n) => take(n))));
    };
    const first = await everything();
    const middle = await everything({ taskId: "noop", id: id(SCHEDULES / 2) });

    const out = [
      `registry=${SCHEDULES} schedules=${SCHEDULES} owners=${OWNERS} shards=${SCHEDULE_DIR_SHARDS} page=${PAGE}`,
      line("create: schedule object", create.schedule),
      line("create: directory shard", create.shard),
      line("create: owner directory", create.owner),
      line("create: alert hub (watchdog)", create.hub),
      line("update: schedule object", update.schedule),
      line("update: directory shard", update.shard),
      line("update: owner directory", update.owner),
      line("update: alert hub (watchdog)", update.hub),
      line("tick: schedule object", tick.schedule),
      line("tick: alert hub (watchdog)", tick.hub),
      line("tick: owner directory", tick.owner),
      line("tick: all 16 shards", tick.shards),
      line("watchdog sweep: alert hub", sweep),
      line(`1-minute schedule: hub, ${MINUTE_TICKS} ticks`, minute),
      line(`1-minute schedule: hub per tick`, minute, MINUTE_TICKS),
      line("owner page (101 asked)", ownerPage),
      line("everything, first page (16x101)", first),
      line("everything, middle page (16x101)", middle),
    ];
    console.log(`\n${out.join("\n")}\n`);
    if (tick.owner.read + tick.owner.written + tick.shards.read + tick.shards.written > 0) {
      throw new Error("a tick touched a directory");
    }
  });
});
