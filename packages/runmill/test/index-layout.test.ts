/**
 * Every reader of the run index reads by the layout `createRunmill` was given.
 * The fixture configures six index shards and two-hour buckets, so run objects
 * write rows into shards and bucket numbers a reader on the default layout
 * (four shards, one-hour buckets) never visits. Each reader here must still
 * return every run.
 */
import { env, SELF } from "cloudflare:test";
import {
  queryRuns,
  queryRunsMetrics,
  shardOf,
  type BatchId,
  type RunId,
} from "@runmill/engine";
import { describe, expect, it } from "vitest";
import { batch, batches, metrics, runs } from "../src/index";
import { createTestEngine } from "../src/test";
import { batchLeaf, dripParent, sendReceipt } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

/** The layout the fixture's `createRunmill` was given. */
const LAYOUT = { shards: 6, bucketMs: 2 * 3_600_000 };
const RUNS = 18;

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
const api = (path: string) => SELF.fetch(`${BASE}${path}`, { headers: AUTH });

const envName = `layout-${crypto.randomUUID().slice(0, 8)}`;
const testVars = () =>
  ({ ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName }) as Record<
    string,
    unknown
  >;

/** Index rows land after a run settles, so a read that expects them polls. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`never converged: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const hasAll = (want: RunId[], got: Array<{ runId: RunId }>) => {
  const seen = new Set(got.map((r) => r.runId));
  return want.every((id) => seen.has(id));
};

async function triggerCompleted(
  vars: Record<string, unknown>,
  label: string,
  count = RUNS
): Promise<RunId[]> {
  const handles = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      sendReceipt.trigger({ orderId: `${label}-${i}`, to: "a@b.c" }, { env: vars })
    )
  );
  await Promise.all(handles.map((h) => h.result()));
  return handles.map((h) => h.runId);
}

/** Whether a run lands where the default layout does not look: a shard past the default four. */
const pastDefaultShards = (id: RunId) => shardOf(id, LAYOUT.shards) >= 4;

/**
 * Runs the listing test triggered into this file's environment. Run ids are
 * random, and all of a batch can land in the first four shards (about 1 in
 * 1,500 for 18 runs), so the listing test triggers more until one lands past
 * them, and the count varies.
 */
let listedRuns = RUNS;

describe("readers of the run index use the configured layout", () => {
  it("runs.list returns every run, and a default-layout read finds none of them", async () => {
    const since = Date.now() - 1_000;
    const ids = await triggerCompleted(testVars(), "list");
    // The test only proves something if runs land where the default layout
    // does not look: a shard past the default four. Each extra run lands
    // there with probability 1/3.
    while (!ids.some(pastDefaultShards) && ids.length < 10 * RUNS) {
      ids.push(...(await triggerCompleted(testVars(), `list-extra-${ids.length}`, 1)));
    }
    expect(ids.some(pastDefaultShards)).toBe(true);
    listedRuns = ids.length;

    const listed = await until(
      () => runs.list({ env: testVars(), since: new Date(since), limit: 1_000 }).then((p) => p.runs),
      (rows) =>
        hasAll(ids, rows) &&
        rows.filter((r) => ids.includes(r.runId)).every((r) => r.status === "completed")
    );
    expect(listed.filter((r) => ids.includes(r.runId))).toHaveLength(ids.length);

    // The same window read by the default layout names other bucket numbers
    // and only four shards, so it reaches none of these rows.
    const window = { env: envName, since, until: Date.now() + 1_000, limit: 1_000 };
    expect(await queryRuns(env.RUNMILL, window)).toEqual([]);
    expect(await queryRuns(env.RUNMILL, window, LAYOUT)).toHaveLength(ids.length);
  });

  it("GET /api/runs returns every run", async () => {
    const since = Date.now() - 1_000;
    // The HTTP handler reads the Worker's own environment.
    const ids = await triggerCompleted(env as unknown as Record<string, unknown>, "http");
    const rows = await until(
      async () =>
        (
          (await (
            await api(
              `/api/runs?task=send-receipt&status=completed&since=${new Date(since).toISOString()}&limit=1000`
            )
          ).json()) as { runs: Array<{ runId: RunId }> }
        ).runs,
      (r) => hasAll(ids, r)
    );
    expect(hasAll(ids, rows)).toBe(true);
  });

  it("metrics.runs and GET /api/metrics/runs count every run", async () => {
    await triggerCompleted(testVars(), "metrics");
    const m = await until(
      () => metrics.runs({ env: testVars(), range: "6h" }),
      (r) => r.totals.completed >= listedRuns + RUNS
    );
    // This environment holds the runs of the listing test too.
    expect(m.totals.completed).toBe(listedRuns + RUNS);
    const control = await queryRunsMetrics(env.RUNMILL, { env: envName, range: "6h" });
    expect(control.totals.completed).toBe(0);

    const before = await queryRunsMetrics(env.RUNMILL, { env: env.RUNMILL_ENV, range: "6h" }, LAYOUT);
    await triggerCompleted(env as unknown as Record<string, unknown>, "metrics-http");
    const res = await until(
      async () =>
        (
          (await (await api("/api/metrics/runs?range=6h")).json()) as {
            metrics: { totals: { completed: number } };
          }
        ).metrics,
      (r) => r.totals.completed >= before.totals.completed + RUNS
    );
    expect(res.totals.completed).toBeGreaterThanOrEqual(before.totals.completed + RUNS);
  });

  it("batches.get lists every member run", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => i);
    // The test only proves something if a member lands past the default four
    // shards. Member ids are random, and all 12 miss about 1 time in 130, so
    // such a batch is listed in full and another one is triggered.
    for (let attempt = 0; ; attempt++) {
      const started = await batch.trigger(
        rows.map((row) => batchLeaf.with({ row })),
        { env: testVars() }
      );
      const detail = await until(
        () => batches.get(started.batchId as BatchId, { env: testVars(), runs: 100 }),
        (d) => !!d && d.runs.length === rows.length && d.runs.every((r) => r.status === "completed")
      );
      expect(detail!.runs).toHaveLength(rows.length);
      if (detail!.runs.some((r) => pastDefaultShards(r.runId)) || attempt === 9) {
        expect(detail!.runs.some((r) => pastDefaultShards(r.runId))).toBe(true);
        return;
      }
    }
  });

  it("batches.get returns at most 1,000 member runs a call, as a run listing does", async () => {
    const started = await batch.trigger([batchLeaf.with({ row: 0 })], { env: testVars() });
    for (const runs of [1_001, 0, 2.5]) {
      await expect(
        batches.get(started.batchId as BatchId, { env: testVars(), runs }),
        String(runs)
      ).rejects.toThrow(/runs must be a whole number from 1 to 1000/);
    }
    for (const limit of ["1001", "0", "x"]) {
      const res = await api(`/api/batches/${started.batchId}?limit=${limit}`);
      expect(res.status, limit).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("from 1 to 1000");
    }
    expect(await batches.get(started.batchId as BatchId, { env: testVars(), runs: 1_000 })).toBeDefined();
  });

  it("the test engine finds a run another run started, and drives it through virtual time", async () => {
    const engine = await createTestEngine();
    const parent = await engine.trigger(dripParent, { userId: "layout" });
    await engine.settle();
    expect(parent.status).toBe("waiting");

    // The child sits parked on a two-day wait. Only the index tells the engine
    // it exists, so the clock reaches it only through a layout-aware read.
    await engine.advance("2 days");
    await engine.settle();
    expect(parent.status).toBe("completed");
    expect(await parent.result()).toEqual({ done: true });
  });
});
