/**
 * Queue shard: rows read and written per dispatched run against the size of
 * its `idem` table, and per enqueue against a backlog of pending items.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, it } from "vitest";
import { newRunId, queueDOName, runDOName, type RunId } from "../src/index";
import { createTable } from "../src/do/layout";
import { fmt, instrument, seed, sizes, sleep, stub, take, topOf } from "./lib";

/** The run finished and owes nothing: its record, in key-value storage (see `RUN_KEY`), says so. */
async function settled(e: string, runId: RunId): Promise<boolean> {
  return runInDurableObject(stub(runDOName(e, runId)), async (_i, state) => {
    const run = state.storage.kv.get<{ status?: string; duties?: { p: unknown[] } }>("run");
    return run?.status === "completed" && run.duties !== undefined && run.duties.p.length === 0;
  });
}

async function runOne(e: string, q: string, key?: string): Promise<void> {
  const runId = newRunId();
  await stub(queueDOName(e, q)).enqueue({
    env: e, queue: q, taskId: "noop", payload: superjson.stringify(null), runId, idempotencyKey: key,
  });
  for (let i = 0; i < 3000; i++) {
    if (await settled(e, runId)) return;
    await sleep(5);
  }
  throw new Error("run did not settle");
}

async function idemRows(name: string): Promise<{ total: number; expired: number }> {
  return runInDurableObject(stub(name), async (_i, state) => {
    const sql = state.storage.sql as any;
    const exec = sql.__orig ?? sql.exec;
    const total = Number(exec.call(sql, `SELECT COUNT(*) AS n FROM idem`).toArray()[0].n);
    const expired = Number(
      exec.call(sql, `SELECT COUNT(*) AS n FROM idem WHERE expires_at <= ?`, Date.now()).toArray()[0].n
    );
    return { total, expired };
  });
}

const IDEM = `INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)`;
const ITEM = `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at, seq)
  VALUES (?, 'noop', 'null', ?, ?, ?, ?, ?, 1, ?, ?)`;

/**
 * Seed `count` queue items. `seq` (arrival order, NOT NULL since the shard
 * stopped leaning on the rowid) is numbered here, in seeding order.
 */
let itemSeq = 0;
const seedItems = (name: string, count: number, make: (i: number) => unknown[]) =>
  seed(name, ITEM, count, (i) => [...make(i), ++itemSeq]);

describe("queue shard cost", () => {
  it("per dispatched run against idem rows", async () => {
    const out: string[] = [];
    for (const K of [0, ...sizes()]) {
      // steady: every stored key still live. draining: every stored key
      // expired, as after a month of history on an engine that never purged.
      for (const shape of ["steady", "draining"] as const) {
        if (K === 0 && shape === "draining") continue;
        const e = `bench-idem-${shape}-${K}-${Date.now()}`;
        const q = "noop";
        const name = queueDOName(e, q);
        // Build the schema without a dispatch, so the seeded rows are there
        // for the shard's first cleanup. A new shard's `idem` is created on
        // its first key (see `layout.ts`); here it is there from the start.
        await stub(name).stats();
        await runInDurableObject(stub(name), async (_i, state) => createTable(state.storage.sql, "idem"));
        const now = Date.now();
        await seed(name, IDEM, K, (i) => [
          `child:run_seed${i}`,
          `run_seed${i}`,
          shape === "draining" ? now - 1000 - i : now + 86_400_000,
        ]);
        await instrument(name);
        const before = await idemRows(name);
        const N = 10;
        for (let i = 0; i < N; i++) await runOne(e, q, i % 2 === 0 ? `user-${i}` : undefined);
        await sleep(100);
        const c = await take(name);
        const after = await idemRows(name);
        const line =
          `idem ${shape.padEnd(8)} K=${String(K).padStart(6)}: queue shard per run read=${fmt(c.read / N)} ` +
          `written=${fmt(c.written / N)} stmts=${fmt(c.stmts / N)}; idem rows ${before.total} -> ${after.total} ` +
          `(expired ${before.expired} -> ${after.expired}); top: ${topOf(c, N)}`;
        console.log(line);
        out.push(line);
      }
    }
    console.log(out.join("\n"));
  });

  it("per enqueue against a pending backlog", async () => {
    const out: string[] = [];
    for (const K of sizes()) {
      for (const shape of ["delayed", "due-full-lane", "due-many-lanes", "due-rate-spent"] as const) {
        const q = shape === "due-many-lanes" ? "lanes" : shape === "due-rate-spent" ? "rated" : "narrow";
        const e = `bench-q-${shape}-${K}-${Date.now()}`;
        const name = queueDOName(e, q);
        const s = stub(name);
        // Adopt the shard without starting a run.
        await s.enqueue({ env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000 });
        const now = Date.now();
        const far = now + 86_400_000;
        if (shape === "due-rate-spent") {
          // Spend the only token so every fresh item is passed over.
          await runInDurableObject(s, async (_i, state) => {
            state.storage.sql.exec(
              `INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('rate_admits', ?)`,
              JSON.stringify([now])
            );
          });
        } else if (shape !== "delayed") {
          // Fill the lane(s), so due items stay due.
          const lanes = shape === "due-many-lanes" ? 100 : 1;
          await seedItems(name, lanes, (i) => [
            `run_exec${i}`, now, "executing", 1, now, shape === "due-many-lanes" ? `lane${i}` : null, far,
          ]);
        }
        await seedItems(name, K, (i) => [
          `run_seed${String(i).padStart(7, "0")}`,
          shape === "delayed" ? far + i : now - K + i,
          "pending",
          0,
          now,
          shape === "due-many-lanes" ? `lane${i % 100}` : null,
          null,
        ]);
        // One enqueue first: a shard counts its depth once when a backlog
        // appears under it, and this measures the dispatches after that.
        await s.enqueue({ env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000 });
        await instrument(name);
        // Spread over two seconds, so the depth count's pacing shows as it
        // would on a shard that is busy for longer than one burst.
        const N = 20;
        for (let i = 0; i < N; i++) {
          await sleep(100);
          await s.enqueue({
            env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000,
            concurrencyKey: shape === "due-many-lanes" ? `lane${i}` : undefined,
          });
        }
        const c = await take(name);
        const line =
          `backlog ${shape.padEnd(14)} K=${String(K).padStart(6)}: per enqueue read=${fmt(c.read / N)} ` +
          `written=${fmt(c.written / N)} stmts=${fmt(c.stmts / N)}; top: ${topOf(c, N)}`;
        console.log(line);
        out.push(line);
      }
    }
    console.log(out.join("\n"));
  });

  it("per finish", async () => {
    // Finishing an executing item: the delete and the dispatch after it.
    // `alone`: its lane holds nothing else, so the lane's record goes.
    // `behind`: its lane holds a waiting item that is not due, so the record
    // stays and its executing count drops. Neither admits anything.
    const out: string[] = [];
    for (const shape of ["alone", "behind"] as const) {
      const q = "lanes";
      const e = `bench-finish-${shape}-${Date.now()}`;
      const name = queueDOName(e, q);
      const s = stub(name);
      await s.enqueue({ env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000 });
      const now = Date.now();
      const far = now + 86_400_000;
      const N = 20;
      await seedItems(name, N, (i) => [`run_fin${i}`, now, "executing", 1, now, `lane${i}`, far]);
      if (shape === "behind") {
        await seedItems(name, N, (i) => [`run_wait${i}`, far + i, "pending", 0, now, `lane${i}`, null]);
      }
      await s.enqueue({ env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000 });
      await instrument(name);
      for (let i = 0; i < N; i++) {
        await sleep(100);
        await s.finish(`run_fin${i}`, "completed");
      }
      const c = await take(name);
      const line =
        `finish ${shape.padEnd(6)}: per finish read=${fmt(c.read / N)} written=${fmt(c.written / N)} ` +
        `stmts=${fmt(c.stmts / N)}; top: ${topOf(c, N)}`;
      console.log(line);
      out.push(line);
    }
    console.log(out.join("\n"));
  });

  it("per enqueue against many shallow lanes", async () => {
    // A key per user or tenant: many lanes, each holding an item or two.
    // `full-due`: every lane is at its limit with two due items behind it.
    // `delayed`: every lane holds one item that is not due yet.
    const out: string[] = [];
    const L = Number((env as unknown as { BENCH_LANES?: string }).BENCH_LANES ?? 20_000);
    for (const shape of ["full-due", "delayed"] as const) {
      const q = "lanes";
      const e = `bench-lanes-${shape}-${L}-${Date.now()}`;
      const name = queueDOName(e, q);
      const s = stub(name);
      await s.enqueue({ env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000 });
      const now = Date.now();
      const far = now + 86_400_000;
      if (shape === "full-due") {
        await seedItems(name, L, (i) => [`run_exec${i}`, now, "executing", 1, now, `lane${i}`, far]);
        await seedItems(name, 2 * L, (i) => [
          `run_seed${String(i).padStart(7, "0")}`, now - 2 * L + i, "pending", 0, now, `lane${i % L}`, null,
        ]);
      } else {
        await seedItems(name, L, (i) => [
          `run_seed${String(i).padStart(7, "0")}`, far + i, "pending", 0, now, `lane${i}`, null,
        ]);
      }
      await s.enqueue({ env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000 });
      await instrument(name);
      const N = 20;
      let ms = 0;
      for (let i = 0; i < N; i++) {
        await sleep(100);
        const t0 = performance.now();
        await s.enqueue({
          env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000,
          concurrencyKey: `lane${i}`,
        });
        ms += performance.now() - t0;
      }
      const c = await take(name);
      const line =
        `lanes ${shape.padEnd(8)} L=${L}: per enqueue read=${fmt(c.read / N)} written=${fmt(c.written / N)} ` +
        `stmts=${fmt(c.stmts / N)} ms=${fmt(Math.round(ms / N))}; top: ${topOf(c, N)}`;
      console.log(line);
      out.push(line);
    }
    console.log(out.join("\n"));
  });
});
