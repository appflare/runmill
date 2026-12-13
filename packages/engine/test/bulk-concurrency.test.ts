/**
 * What a bulk action guarantees about the calls it makes for its targets: how
 * many it has out at once, and what an abort, a failed target or a reset of
 * the action's object in the middle of a tick leaves behind.
 *
 * Every target reaches exactly one recorded outcome, and a replay target makes
 * one run however often a reset makes the action act on it again.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bulkDOName,
  chaosMethodCounts,
  newBulkId,
  queryRunsPage,
  queueDOName,
  runDOName,
  setChaosInjector,
  type BulkId,
  type BulkKind,
  type BulkMemberPage,
  type BulkRecord,
  type ChaosConfig,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_BULK: DurableObjectNamespace;
  }
}

interface BulkStub {
  createBulk(args: { env: string; bulkId: BulkId; kind: BulkKind; runIds?: RunId[] }): Promise<BulkRecord>;
  bulkRecord(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  bulkMembers(args: { env: string; bulkId: BulkId; limit?: number }): Promise<BulkMemberPage>;
  kickBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  abortBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bkc${Date.now() % 1_000_000}x${++uniq}`;
});
afterEach(() => setChaosInjector(testEnv, undefined));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stub = <T>(ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name)) as unknown as T;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await sleep(25);
  }
}

/** Start runs of `simple` and wait until every one has completed. */
async function finishedRuns(ns: DurableObjectNamespace, n: number): Promise<RunId[]> {
  const ids: RunId[] = [];
  for (let i = 0; i < n; i++) {
    const q = stub<{ enqueue(a: unknown): Promise<{ runId: RunId }> }>(ns, queueDOName(testEnv, "simple"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "simple",
      taskId: "simple",
      payload: superjson.stringify({ n: i }),
    });
    ids.push(runId);
  }
  for (const runId of ids) {
    await waitFor(
      () => stub<{ getState(): Promise<RunSnapshot> }>(ns, runDOName(testEnv, runId)).getState(),
      (s) => s.status === "completed"
    );
  }
  return ids;
}

async function startBulk(ns: DurableObjectNamespace, kind: BulkKind, runIds: RunId[]): Promise<BulkId> {
  const bulkId = newBulkId();
  await stub<BulkStub>(ns, bulkDOName(testEnv, bulkId)).createBulk({ env: testEnv, bulkId, kind, runIds });
  return bulkId;
}

const bulkOf = (ns: DurableObjectNamespace, bulkId: BulkId) => stub<BulkStub>(ns, bulkDOName(testEnv, bulkId));

const membersOf = async (ns: DurableObjectNamespace, bulkId: BulkId) =>
  (await bulkOf(ns, bulkId).bulkMembers({ env: testEnv, bulkId, limit: 1_000 })).members;

/** Drive the action's ticks by hand until it has finished, as its alarm would. */
const driven = (ns: DurableObjectNamespace, bulkId: BulkId) =>
  waitFor(
    () => bulkOf(ns, bulkId).kickBulk({ env: testEnv, bulkId }),
    (r) => r !== undefined && (r.status === "completed" || r.status === "aborted")
  ) as Promise<BulkRecord>;

function arm(config: Omit<ChaosConfig, "seed">): void {
  setChaosInjector(testEnv, { seed: 1, ...config });
}

/** Reset the action's object, cutting off a tick in flight. */
async function reset(ns: DurableObjectNamespace, bulkId: BulkId): Promise<void> {
  const object = ns.get(ns.idFromName(bulkDOName(testEnv, bulkId)));
  await runInDurableObject(object, async (_i, state) => {
    try {
      state.abort("reset mid-tick");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

/** Runs of `simple` this test's environment has listed. */
async function simpleRuns(ns: DurableObjectNamespace): Promise<RunId[]> {
  const now = Date.now();
  const page = await queryRunsPage(ns, {
    env: testEnv,
    since: now - 600_000,
    until: now + 60_000,
    taskId: "simple",
    limit: 1_000,
  });
  return page.runs.map((row) => row.runId);
}

describe("a reset of a bulk action mid-tick", () => {
  it("makes one replay of a target whose enqueue landed before the reset", { timeout: 90_000 }, async () => {
    // This namespace acts on two targets a tick. The first target's enqueue
    // lands on the queue and its reply is held, so the replay exists while
    // the member is still pending; the reset then cuts the tick off there,
    // and the next tick acts on the target again.
    const ns = env.RUNMILL_BULK;
    const sources = await finishedRuns(ns, 2);
    arm({ rate: 1, modes: ["delay-after"], delayMs: 3_000, roles: ["queue"], methods: ["enqueue"] });
    const bulkId = await startBulk(ns, "replay", sources);
    await waitFor(
      async () => chaosMethodCounts(testEnv)["queue.enqueue"] ?? 0,
      (n) => n >= 1
    );
    // The enqueue runs on the queue at once; give it time to land there.
    await sleep(500);
    setChaosInjector(testEnv, undefined);
    await reset(ns, bulkId);

    const record = await driven(ns, bulkId);
    expect(record.status).toBe("completed");
    expect(record.done).toBe(2);
    const members = await membersOf(ns, bulkId);
    expect(members.map((m) => m.state)).toEqual(["done", "done"]);
    const created = members.map((m) => m.createdRunId!);
    expect(new Set(created).size).toBe(2);

    // Every replay the action made has run and been listed by now. A minted id
    // made the target acted on twice a second run, listed beside these.
    for (const runId of created) {
      await waitFor(
        () => stub<{ getState(): Promise<RunSnapshot> }>(ns, runDOName(testEnv, runId)).getState(),
        (s) => s.status === "completed"
      );
    }
    await waitFor(() => simpleRuns(ns), (ids) => ids.length >= 4);
    await sleep(1_500);
    expect((await simpleRuns(ns)).sort()).toEqual([...sources, ...created].sort());
  });
});
