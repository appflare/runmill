/**
 * Every index row carries the run that triggered
 * it, the fairness lane it dispatched through, and the schedule that produced
 * it. These tests seed runs of each shape and read them back through the
 * filters `queryRuns` exposes, then follow a three-level parent chain to check
 * that every run under a root points at that root. The same row carries the
 * run's tags and its attempt count.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  parseDuration,
  queryRuns,
  queueDOName,
  runDOName,
  scheduleDOName,
  type RunId,
  type RunSnapshot,
  type ScheduleState,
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
    concurrencyKey?: string;
    tags?: string[];
  }): Promise<{ runId: RunId }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  children(): Promise<Array<{ runId: RunId; taskId: string }>>;
}

interface ScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    everyMs?: number;
    active: boolean;
  }): Promise<ScheduleState>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `ixf${++uniq}`;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const window = () => ({
  since: Date.now() - parseDuration("1h"),
  until: Date.now() + parseDuration("4h"),
});

async function pollQuery(
  args: Parameters<typeof queryRuns>[1],
  pred: (rows: Awaited<ReturnType<typeof queryRuns>>) => boolean
) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = await queryRuns(env.RUNMILL, args);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) {
      throw new Error(`query never converged; last: ${JSON.stringify(rows)}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Wait until a run object reports a terminal status. */
async function settled(runId: RunId): Promise<RunSnapshot> {
  const deadline = Date.now() + 20_000;
  let last = "never started";
  for (;;) {
    try {
      const snap = await stub<RunStub>(runDOName(testEnv, runId)).getState();
      if (snap.status === "completed" || snap.status === "failed") return snap;
      last = snap.status;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} did not settle; last: ${last}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("index row filters", () => {
  it("filters by concurrency key, and leaves keyless runs out", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "lane-info"));
    const laned = await q.enqueue({
      env: testEnv,
      queue: "lane-info",
      taskId: "lane-info",
      payload: superjson.stringify(null),
      concurrencyKey: "acct-8812",
    });
    const other = await q.enqueue({
      env: testEnv,
      queue: "lane-info",
      taskId: "lane-info",
      payload: superjson.stringify(null),
      concurrencyKey: "acct-9000",
    });
    const keyless = await q.enqueue({
      env: testEnv,
      queue: "lane-info",
      taskId: "lane-info",
      payload: superjson.stringify(null),
    });
    for (const r of [laned, other, keyless]) await settled(r.runId);

    const rows = await pollQuery(
      { env: testEnv, ...window(), concurrencyKey: "acct-8812" },
      (r) => r.length === 1
    );
    expect(rows[0]!.runId).toBe(laned.runId);
    expect(rows[0]!.concurrencyKey).toBe("acct-8812");

    // The unfiltered listing still holds all three, so the filter narrows
    // rather than the index dropping rows.
    await pollQuery({ env: testEnv, ...window() }, (r) => r.length === 3);
    expect(
      await queryRuns(env.RUNMILL, { env: testEnv, ...window(), concurrencyKey: "nobody" })
    ).toHaveLength(0);
  });

  it("filters by parentage, so a root-only listing drops awaited children", async () => {
    const { runId: topId } = await stub<QueueStub>(queueDOName(testEnv, "chain-top")).enqueue({
      env: testEnv,
      queue: "chain-top",
      taskId: "chain-top",
      payload: superjson.stringify(null),
    });
    const top = await settled(topId);
    expect(superjson.parse(top.output!)).toBe("top:mid:leaf");

    // Three runs in the chain, one of which has no parent.
    const all = await pollQuery({ env: testEnv, ...window() }, (r) => r.length === 3);
    const roots = await pollQuery(
      { env: testEnv, ...window(), rootOnly: true },
      (r) => r.length === 1
    );
    expect(roots[0]!.runId).toBe(topId);
    expect(roots[0]!.parentRunId).toBeUndefined();
    for (const row of all.filter((r) => r.runId !== topId)) {
      expect(row.parentRunId).toBeDefined();
    }
  });

  it("filters by the schedule that produced the run", async () => {
    const schedule = stub<ScheduleStub>(scheduleDOName(testEnv, "nightly"));
    await schedule.configureSchedule({
      env: testEnv,
      key: "nightly",
      taskId: "tick-log",
      queue: "tick-log",
      everyMs: parseDuration("15m"),
      active: true,
    });
    // A run of the same task that no schedule produced, to prove the filter
    // reads the origin rather than the task.
    await stub<QueueStub>(queueDOName(testEnv, "tick-log")).enqueue({
      env: testEnv,
      queue: "tick-log",
      taskId: "tick-log",
      payload: superjson.stringify({ scheduledAt: new Date() }),
    });
    await schedule.advanceClock(parseDuration("16m"));

    const all = await pollQuery({ env: testEnv, ...window(), taskId: "tick-log" }, (r) => r.length === 2);
    const scheduled = await pollQuery(
      { env: testEnv, ...window(), scheduleKey: "nightly" },
      (r) => r.length === 1
    );
    expect(scheduled[0]!.scheduleKey).toBe("nightly");
    expect(all.filter((r) => r.scheduleKey === undefined)).toHaveLength(1);
    expect(
      await queryRuns(env.RUNMILL, { env: testEnv, ...window(), scheduleKey: "other" })
    ).toHaveLength(0);
  });
});

describe("index row tags and attempts", () => {
  it("carries the run's tags and its attempt count", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "retry-once"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "retry-once",
      taskId: "retry-once",
      payload: superjson.stringify({ key: testEnv }),
      tags: ["org:acme", "kind:retry"],
    });
    const { runId: plainId } = await q.enqueue({
      env: testEnv,
      queue: "retry-once",
      taskId: "retry-once",
      payload: superjson.stringify({ key: `${testEnv}-plain` }),
    });
    for (const id of [runId, plainId]) await settled(id);

    // The retrying run opened two attempt records, so the row reports 2 while
    // the tags stay in trigger order.
    const rows = await pollQuery(
      { env: testEnv, ...window() },
      (r) => r.length === 2 && r.every((row) => row.attempts === 2)
    );
    const tagged = rows.find((r) => r.runId === runId)!;
    expect(tagged.tags).toEqual(["org:acme", "kind:retry"]);
    // An untagged run leaves the column NULL rather than storing an empty list.
    expect(rows.find((r) => r.runId === plainId)!.tags).toBeUndefined();
  });
});

describe("run parentage on the snapshot", () => {
  it("points every run in a three-level chain at the same root", async () => {
    const { runId: topId } = await stub<QueueStub>(queueDOName(testEnv, "chain-top")).enqueue({
      env: testEnv,
      queue: "chain-top",
      taskId: "chain-top",
      payload: superjson.stringify(null),
    });
    const top = await settled(topId);
    expect(top.parentRunId).toBeUndefined();
    expect(top.rootRunId).toBe(topId); // A run with no parent is its own root.

    const [midRef] = await stub<RunStub>(runDOName(testEnv, topId)).children();
    const mid = await settled(midRef!.runId);
    expect(mid.taskId).toBe("chain-mid");
    expect(mid.parentRunId).toBe(topId);
    expect(mid.rootRunId).toBe(topId);

    const [leafRef] = await stub<RunStub>(runDOName(testEnv, midRef!.runId)).children();
    const leaf = await settled(leafRef!.runId);
    expect(leaf.taskId).toBe("chain-leaf");
    // The grandchild names its own parent and still reports the top of the
    // chain as its root.
    expect(leaf.parentRunId).toBe(midRef!.runId);
    expect(leaf.rootRunId).toBe(topId);
  });

  it("carries the trigger payload, queue, and resolved retry policy", async () => {
    const { runId } = await stub<QueueStub>(queueDOName(testEnv, "lane-info")).enqueue({
      env: testEnv,
      queue: "lane-info",
      taskId: "lane-info",
      payload: superjson.stringify({ hello: "world" }),
      concurrencyKey: "acct-1",
    });
    const snap = await settled(runId);
    expect(superjson.parse(snap.payloadJson)).toEqual({ hello: "world" });
    expect(snap.queueName).toBe("lane-info");
    expect(snap.concurrencyKey).toBe("acct-1");
    // The policy comes from the deployed task with the engine defaults filled
    // in, because a run stores no retry configuration of its own.
    expect(snap.retry).toEqual({
      maxAttempts: expect.any(Number),
      backoff: expect.any(String),
      minDelayMs: expect.any(Number),
      maxDelayMs: expect.any(Number),
    });
  });
});
