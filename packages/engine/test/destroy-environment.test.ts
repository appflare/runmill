/**
 * Retiring an environment as a walk that ticks, rather than as one long call.
 *
 * The inline version this replaces cleared about 450 runs before the subrequest
 * ceiling stopped it, and it reported an error rather than a summary and a
 * cursor, so a caller could not tell how far it got. The walk now lives on
 * `${env}:destroyer:hub` and does a bounded slice per alarm tick.
 *
 * This namespace is paced down to six object calls per tick, so a handful of
 * runs takes the walk through several ticks and every phase. That is the point:
 * the properties worth pinning are the ones only a resumable walk has, and a
 * walk that finished in one tick would not exercise any of them.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  auditDOName,
  authDOName,
  bulkDirDOName,
  bulkDOName,
  destroyerDOName,
  DEFAULT_INDEX_BUCKET_MS,
  newBulkId,
  queueDOName,
  runDOName,
  tagDOName,
  tokenDirDOName,
  type BulkDirectoryRow,
  type BulkId,
  type DestroyHandle,
  type DestroyProgress,
  type IndexRow,
  type QueueStats,
  type RunId,
  type RunSnapshot,
  type WaitpointRow,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_DESTROY: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    tags?: string[];
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
}

interface TagStub {
  tagQuery(args: { env: string; key: string }): Promise<IndexRow[]>;
}

interface TokenDirStub {
  listWaitpoints(args: { env: string; limit?: number }): Promise<WaitpointRow[]>;
}

interface BulkStub {
  createBulk(args: {
    env: string;
    bulkId: BulkId;
    kind: "cancel" | "replay";
    runIds?: RunId[];
  }): Promise<unknown>;
}

interface BulkDirStub {
  listBulk(args: { env: string; limit?: number }): Promise<BulkDirectoryRow[]>;
}

interface DestroyerStub {
  startDestroy(args: {
    env: string;
    since: number;
    until: number;
    queueKeys: string[];
    scheduleKeys: string[];
    keepAuth?: boolean;
  }): Promise<DestroyHandle>;
  destroyProgress(args: { env: string }): Promise<DestroyProgress | undefined>;
  kickDestroy(args: { env: string }): Promise<DestroyProgress | undefined>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `denv${++uniq}`;
});

const ns = () => env.RUNMILL_DESTROY;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);
const queue = (name: string) => stub<QueueStub>(queueDOName(testEnv, name));
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const destroyer = () => stub<DestroyerStub>(destroyerDOName(testEnv));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 45_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Start a walk over the last hour of this environment. */
function start(opts: { keepAuth?: boolean } = {}): Promise<DestroyHandle> {
  const now = Date.now();
  return destroyer().startDestroy({
    env: testEnv,
    since: now - 3_600_000,
    until: now + DEFAULT_INDEX_BUCKET_MS,
    queueKeys: ["solo"],
    scheduleKeys: [],
    ...opts,
  });
}

interface AuthStub {
  authCreate(args: { env: string; now: number; rows: unknown[] }): Promise<{ ids: string[] }>;
  authLookup(args: { env: string; now: number; hash: string }): Promise<unknown>;
}

interface AuditStub {
  auditAppend(args: { env: string; entries: unknown[]; retentionMs: number; maxEntries: number }): Promise<unknown>;
  auditList(args: { env: string; query: object }): Promise<{ entries: Array<{ action: string }> }>;
}

/** Append one entry to the environment's audit log. */
async function audit(action: string): Promise<void> {
  await stub<AuditStub>(auditDOName(testEnv)).auditAppend({
    env: testEnv,
    entries: [{ at: Date.now(), actor: { id: "env-key", source: "env-key" }, action, target: { kind: "environment", id: testEnv } }],
    retentionMs: 90 * 86_400_000,
    maxEntries: 1_000_000,
  });
}

/** Give the environment's sign-in hub one session, stored under `hash`. */
async function signIn(hash: string): Promise<void> {
  await stub<AuthStub>(authDOName(testEnv)).authCreate({
    env: testEnv,
    now: Date.now(),
    rows: [{ hash, kind: "browser", principal: "{}", group: "env-key", basis: "{}", expiresAt: Date.now() + 60_000 }],
  });
}

const finished = () =>
  waitFor(
    async () => (await destroyer().destroyProgress({ env: testEnv }))!,
    (p) => p !== undefined && p.status !== "running"
  );

describe("an environment destroy", () => {
  it("empties everything, over several ticks, and says what it wiped", { timeout: 90_000 }, async () => {
    const q = queue("solo");
    const tag = `t-${testEnv}`;
    const completed: RunId[] = [];
    for (let i = 0; i < 6; i++) {
      const { runId } = await q.enqueue({
        env: testEnv,
        queue: "solo",
        taskId: "simple",
        payload: payload({ n: i }),
        tags: [tag],
      });
      completed.push(runId);
    }
    // A run parked on a waitpoint, so the walk has a token object to find. Only
    // the run knows the token id, which is what makes it interesting.
    const { runId: parkedRunId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token: `wp-${testEnv}` }),
    });
    await waitFor(
      async () => await q.stats(),
      (s) => s.pending === 0 && s.executing === 0 && s.parked === 1
    );
    for (const runId of completed) {
      expect((await runStub(runId).getState()).status).toBe("completed");
    }

    // An operator action, so the walk has a bulk object and a directory row.
    const bulkId = newBulkId();
    await stub<BulkStub>(bulkDOName(testEnv, bulkId)).createBulk({
      env: testEnv,
      bulkId,
      kind: "cancel",
      runIds: [completed[0]!],
    });
    await waitFor(
      async () => await stub<BulkDirStub>(bulkDirDOName(testEnv)).listBulk({ env: testEnv }),
      (rows) => rows.length === 1
    );

    const handle = await start();
    expect(handle.started).toBe(true);
    expect(handle.status).toBe("running");

    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.phase).toBe("done");
    expect(final.cursor).toBeUndefined();
    expect(final.destroyId).toBe(handle.destroyId);
    // Paced at six calls a tick, so this cannot have been one pass. If the walk
    // ever stops being resumable, this is the assertion that notices.
    expect(final.ticks).toBeGreaterThan(1);

    // Honest totals: seven runs, one tag, one token, one queue shard, and the
    // index objects covering the window.
    expect(final.matched).toBe(7);
    expect(final.destroyed.runs).toBe(7);
    expect(final.destroyed.tags).toBe(1);
    expect(final.destroyed.tokens).toBe(1);
    expect(final.destroyed.queues).toBe(1);
    expect(final.destroyed.bulks).toBe(1);
    expect(final.destroyed.indexBuckets).toBeGreaterThan(0);

    // And the objects really are empty.
    for (const runId of [...completed, parkedRunId]) {
      await expect(runStub(runId).getState()).rejects.toThrow();
    }
    expect(
      await stub<TagStub>(tagDOName(testEnv, tag)).tagQuery({ env: testEnv, key: tag })
    ).toEqual([]);
    expect(
      await stub<TokenDirStub>(tokenDirDOName(testEnv)).listWaitpoints({ env: testEnv })
    ).toEqual([]);
    expect(await stub<BulkDirStub>(bulkDirDOName(testEnv)).listBulk({ env: testEnv })).toEqual([]);
    expect(await q.stats()).toMatchObject({ pending: 0, executing: 0, parked: 0 });
  });

  it("finishes an idle environment quickly", { timeout: 45_000 }, async () => {
    const handle = await start();
    expect(handle.started).toBe(true);
    const final = await finished();
    expect(final.status).toBe("completed");
    expect(final.matched).toBe(0);
    expect(final.destroyed.runs).toBe(0);
  });

  it("wipes the sign-in hub and the audit log, and keeps both when the deployment destroys its own environment", { timeout: 90_000 }, async () => {
    const hub = stub<AuthStub>(authDOName(testEnv));
    const log = stub<AuditStub>(auditDOName(testEnv));
    const actions = async () => (await log.auditList({ env: testEnv, query: {} })).entries.map((e) => e.action);
    await signIn("h-other");
    await audit("before.other");
    await start();
    expect((await finished()).status).toBe("completed");
    expect(await hub.authLookup({ env: testEnv, now: Date.now(), hash: "h-other" })).toBeUndefined();
    expect(await actions()).toEqual([]);

    // The handler records the destroy before the walk starts; this walk
    // keeps the log, so that entry, and the one before it, survive.
    await signIn("h-self");
    await audit("before.self");
    await audit("environment.destroy");
    await start({ keepAuth: true });
    expect((await finished()).status).toBe("completed");
    expect(await hub.authLookup({ env: testEnv, now: Date.now(), hash: "h-self" })).toMatchObject({ kind: "browser" });
    expect(await actions()).toEqual(["environment.destroy", "before.self"]);

    // A later walk that does not keep them wipes them after all.
    await start();
    expect((await finished()).status).toBe("completed");
    expect(await hub.authLookup({ env: testEnv, now: Date.now(), hash: "h-self" })).toBeUndefined();
    expect(await actions()).toEqual([]);
  });

  it("joins a walk already running instead of forking a second one", { timeout: 90_000 }, async () => {
    const q = queue("solo");
    for (let i = 0; i < 8; i++) {
      await q.enqueue({
        env: testEnv,
        queue: "solo",
        taskId: "simple",
        payload: payload({ n: i }),
        tags: [`a-${testEnv}`, `b-${testEnv}`],
      });
    }
    await waitFor(
      async () => await q.stats(),
      (s) => s.pending === 0 && s.executing === 0
    );

    const first = await start();
    const second = await start();
    expect(second.started).toBe(false);
    expect(second.destroyId).toBe(first.destroyId);
    expect(second.status).toBe("running");

    const final = await finished();
    expect(final.destroyId).toBe(first.destroyId);
    expect(final.destroyed.runs).toBe(8);

    // A walk started after one finished is a new walk over what is left, which
    // by now is nothing.
    const third = await start();
    expect(third.started).toBe(true);
    expect(third.destroyId).not.toBe(first.destroyId);
    const after = await finished();
    expect(after.destroyed.runs).toBe(0);
  });

  it(
    "finds every run when the budget keeps running out mid-page",
    { timeout: 90_000 },
    async () => {
      // Six calls a tick against twenty-five runs spread over four index
      // shards, so nearly every tick runs out of budget partway through a page
      // and has to resume inside it. An earlier version advanced to the next
      // index target whenever a tick ended without destroying anything from the
      // page it had just read, which stepped over those runs silently: the walk
      // reported `completed` having destroyed fewer runs than existed, and
      // nothing in the record said so.
      const q = queue("solo");
      const ids: RunId[] = [];
      for (let i = 0; i < 25; i++) {
        const { runId } = await q.enqueue({
          env: testEnv,
          queue: "solo",
          taskId: "simple",
          payload: payload({ n: i }),
        });
        ids.push(runId);
      }
      await waitFor(
        async () => await q.stats(),
        (s) => s.pending === 0 && s.executing === 0
      );

      await start();
      const final = await finished();
      expect(final.status).toBe("completed");
      expect(final.matched).toBe(25);
      expect(final.destroyed.runs).toBe(25);
      expect(final.ticks).toBeGreaterThan(4);
      for (const runId of ids) {
        await expect(runStub(runId).getState()).rejects.toThrow();
      }
    }
  );

  it(
    "wipes the directories again on a second walk over the same environment",
    { timeout: 90_000 },
    async () => {
      // A walk records which phase it has reached and whether it has listed the
      // environment's schedules. Those markers belong to one walk, and leaving
      // them behind made the next walk skip straight past its schedules and
      // every directory: the runs went, and the bulk objects listing them
      // stayed.
      const seed = async () => {
        const q = queue("solo");
        const { runId } = await q.enqueue({
          env: testEnv,
          queue: "solo",
          taskId: "simple",
          payload: payload({ n: 1 }),
        });
        await waitFor(
          async () => await q.stats(),
          (s) => s.pending === 0 && s.executing === 0
        );
        const bulkId = newBulkId();
        await stub<BulkStub>(bulkDOName(testEnv, bulkId)).createBulk({
          env: testEnv,
          bulkId,
          kind: "cancel",
          runIds: [runId],
        });
        await waitFor(
          async () => await stub<BulkDirStub>(bulkDirDOName(testEnv)).listBulk({ env: testEnv }),
          (rows) => rows.length >= 1
        );
      };

      await seed();
      const first = await start();
      const firstFinal = await finished();
      expect(firstFinal.destroyed.bulks).toBe(1);

      // Seed it again and destroy again. The second walk must do the same work.
      await seed();
      const second = await start();
      expect(second.destroyId).not.toBe(first.destroyId);
      const secondFinal = await finished();
      expect(secondFinal.status).toBe("completed");
      expect(secondFinal.phase).toBe("done");
      expect(secondFinal.destroyed.runs).toBe(1);
      expect(secondFinal.destroyed.bulks).toBe(1);
      expect(await stub<BulkDirStub>(bulkDirDOName(testEnv)).listBulk({ env: testEnv })).toEqual([]);
    }
  );

  it(
    "counts each run once when kicks race the walk's own alarm",
    { timeout: 90_000 },
    async () => {
      // A tick spends most of its time awaiting other objects, and this
      // object's input gate is open across those awaits. So an explicit kick
      // and the alarm can both be inside a tick at once. When they were, each
      // read a cursor the other had not written back, walked the same page, and
      // counted the same runs twice: the walk finished claiming to have
      // destroyed more runs than the environment ever held.
      const q = queue("solo");
      const ids: RunId[] = [];
      for (let i = 0; i < 12; i++) {
        const { runId } = await q.enqueue({
          env: testEnv,
          queue: "solo",
          taskId: "simple",
          payload: payload({ n: i }),
        });
        ids.push(runId);
      }
      await waitFor(
        async () => await q.stats(),
        (s) => s.pending === 0 && s.executing === 0
      );

      await start();
      // Hammer it while its own alarm is also firing.
      const deadline = Date.now() + 20_000;
      let progress = await destroyer().destroyProgress({ env: testEnv });
      while (progress !== undefined && progress.status === "running" && Date.now() < deadline) {
        const kicks = await Promise.all([
          destroyer().kickDestroy({ env: testEnv }),
          destroyer().kickDestroy({ env: testEnv }),
          destroyer().kickDestroy({ env: testEnv }),
        ]);
        progress = kicks[kicks.length - 1];
      }

      const final = await finished();
      expect(final.status).toBe("completed");
      expect(final.matched).toBe(12);
      expect(final.destroyed.runs).toBe(12);
      for (const runId of ids) {
        await expect(runStub(runId).getState()).rejects.toThrow();
      }
    }
  );

  it("reports nothing for an environment nobody asked to destroy", async () => {
    expect(await destroyer().destroyProgress({ env: testEnv })).toBeUndefined();
    expect(await destroyer().kickDestroy({ env: testEnv })).toBeUndefined();
  });
});
