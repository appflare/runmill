/**
 * The lean queue and index layouts against the full ones, at one large size
 * (`PLAN_SIZE`, 500,000 rows by default): the plan SQLite picks for each
 * statement whose index changed, and the rows each engine operation reads.
 *
 * Queue shard: a `lanes` queue (one slot per lane) holding K items over 1,000
 * lanes, each lane with one run executing, the rest waiting (due and
 * delayed) or parked, so a dispatch has a backlog to look at and admits
 * nothing. Index shard and tag: K finished rows inside the window.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, it } from "vitest";
import { indexDOName, newRunId, queueDOName, setLegacyLayout, tagDOName, type IndexRow } from "../src/index";
import { fmt, instrument, seed, stub, take, topOf } from "./lib";

const K = Number((env as unknown as { PLAN_SIZE?: string }).PLAN_SIZE ?? 500_000);
const LANES = 1_000;

/** Plans for `statements`, run inside the object, with the rows each reads. */
const explain = (name: string, statements: Array<[string, string, unknown[]]>) =>
  runInDurableObject(stub(name), async (_i, state) => {
    const sql = state.storage.sql as any;
    const exec = sql.__orig ?? sql.exec;
    return statements.map(([label, text, params]) => {
      const plan = exec
        .call(sql, `EXPLAIN QUERY PLAN ${text}`, ...params)
        .toArray()
        .map((r: { detail: string }) => r.detail)
        .join("; ");
      let read: number | string;
      try {
        const c = exec.call(sql, text, ...params);
        c.toArray();
        read = c.rowsRead;
      } catch (err) {
        read = `error: ${String(err)}`;
      }
      return `  ${label}: read=${read}  plan: ${plan}`;
    });
  });

describe("query plans and rows read, lean against full", () => {
  it(`queue shard with ${K} items`, async () => {
    const out: string[] = [];
    for (const layout of ["full", "lean"] as const) {
      const e = `plan-q-${layout}-${Date.now()}`;
      setLegacyLayout(e, layout === "full");
      const q = "lanes";
      const name = queueDOName(e, q);
      await stub(name).configureQueue({ env: e, queue: q, config: {} });
      const now = Date.now();
      const lean = layout === "lean";
      const ITEM = `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key,
          dispatch_ack, leased_at, resume_at${lean ? ", seq" : ""})
        VALUES (?, 'noop', 'null', ?, ?, ?, ?, ?, ?, ?, ?${lean ? ", ?" : ""})`;
      await seed(name, ITEM, K, (i) => {
        const lane = `k${i % LANES}`;
        // One executing item per lane, then waiting, delayed and parked.
        const state = i < LANES ? "executing" : i % 4 === 0 ? "parked" : "pending";
        const score = i % 4 === 1 ? now + 3_600_000 + i : now - 60_000 + (i % 1000);
        const v = [
          `run_p${i}`,
          score,
          state,
          state === "pending" ? 0 : 1,
          now,
          lane,
          state === "executing" ? 1 : 0,
          state === "executing" ? now : null,
          state === "parked" ? now + 3_600_000 + i : null,
        ];
        return lean ? [...v, i] : v;
      });
      await instrument(name);
      const ops: Array<[string, () => Promise<unknown>]> = [
        ["enqueue (delayed)", () => stub(name).enqueue({ env: e, queue: q, taskId: "noop", payload: superjson.stringify(null), delay: 7_200_000, concurrencyKey: "k1" })],
        ["enqueue (due, full lane)", () => stub(name).enqueue({ env: e, queue: q, taskId: "noop", payload: superjson.stringify(null), concurrencyKey: "k2" })],
        ["stats", () => stub(name).stats()],
        ["alarm pass", () => stub(name).advanceClock(1)],
      ];
      out.push(`${layout} queue, K=${K}:`);
      for (const [label, op] of ops) {
        await op();
        const c = await take(name);
        out.push(`  ${label}: read=${fmt(c.read)} written=${fmt(c.written)} top: ${topOf(c, 1)}`);
      }
      const tie = lean ? "seq" : "rowid";
      out.push(
        ...(await explain(name, [
          ["next due item", `SELECT run_id FROM queue_item WHERE state = 'pending' AND score <= ? ORDER BY score, ${tie} LIMIT 1`, [now]],
          ["a lane's head", `SELECT run_id FROM queue_item WHERE state = 'pending' AND concurrency_key = 'k3' ORDER BY score, dispatch_ack, leased_at, ${tie} LIMIT 1`, []],
          ["oldest leases", `SELECT (SELECT MIN(leased_at) FROM queue_item WHERE state = 'executing' AND dispatch_ack = 0 AND leased_at IS NOT NULL) AS u, (SELECT MIN(leased_at) FROM queue_item WHERE state = 'executing' AND dispatch_ack = 1 AND leased_at IS NOT NULL) AS a`, []],
          ["next parked", `SELECT MIN(resume_at) AS r FROM queue_item WHERE state = 'parked' AND resume_at IS NOT NULL`, []],
          ["a lane's executing, up to 2", `SELECT COUNT(*) AS n FROM (SELECT 1 FROM queue_item WHERE state = 'executing' AND concurrency_key IS 'k3' LIMIT 2)`, []],
          ["pending count", `SELECT COUNT(*) AS n FROM queue_item WHERE state = 'pending'`, []],
          ["parked count", `SELECT COUNT(*) AS n FROM queue_item WHERE state = 'parked'`, []],
          ["executing count", `SELECT COUNT(*) AS n FROM queue_item WHERE state = 'executing'`, []],
        ]))
      );
    }
    console.log(out.join("\n"));
  });

  it(`index shard and tag with ${K} rows`, async () => {
    const out: string[] = [];
    const INSERT = `INSERT INTO index_run (run_id, task_id, status, queue, created_at, listed_at, updated_at, started_at, finished_at, attempts)
      VALUES (?1, 'noop', ?2, 'noop', ?3, ?3, ?4, ?5, ?6, 1)`;
    for (const layout of ["full", "lean"] as const) {
      for (const role of ["index", "tag"] as const) {
        const e = `plan-${role}-${layout}-${Date.now()}`;
        setLegacyLayout(e, layout === "full");
        const key = role === "index" ? "1:0" : "t1";
        const name = role === "index" ? indexDOName(e, 1, 0) : tagDOName(e, key);
        const now = Date.now();
        const row = (status: IndexRow["status"]): IndexRow => ({
          runId: newRunId(), taskId: "noop", status, queue: "noop", createdAt: Date.now(), listedAt: Date.now(), updatedAt: Date.now(),
          startedAt: Date.now(), finishedAt: status === "running" ? undefined : Date.now(), attempts: 1,
        });
        const upsert = (r: IndexRow) =>
          role === "index" ? stub(name).upsertIndexRun({ env: e, key, row: r }) : stub(name).upsertTagRun({ env: e, key, row: r });
        await upsert(row("completed"));
        await seed(name, INSERT, K, (i) => {
          // One row in ten finished past retention, for the cleanup to find.
          const at = i % 10 === 2 ? now - 40 * 86_400_000 - i : now - (i % 3_000_000);
          const status = i % 10 === 0 ? "running" : i % 10 === 1 ? "failed" : "completed";
          return [`run_seed${i}`, status, at, at, at, status === "running" ? null : at];
        });
        await instrument(name);
        await upsert(row("running"));
        await take(name);
        const r = row("running");
        await upsert(r);
        await upsert({ ...r, status: "completed", updatedAt: Date.now(), finishedAt: Date.now() });
        const up = await take(name);
        out.push(`${layout} ${role}, K=${K}: start+finish read=${up.read} written=${up.written}`);
        const list = (extra: Record<string, unknown>) =>
          role === "index"
            ? stub(name).indexQuery({ env: e, key, since: now - 3_600_000, until: Date.now() + 1000, limit: 100, ...extra })
            : stub(name).tagQuery({ env: e, key, limit: 100, ...extra });
        for (const [label, extra] of [["list", {}], ["list failed", { status: "failed" }], ["list running", { status: "running" }]] as const) {
          await list(extra);
          out.push(`  ${label}: read=${(await take(name)).read}`);
        }
        // Retention passes, each on a fresh instance so its interval has not
        // started: rows read and deleted by one pass.
        for (let pass = 1; pass <= 3; pass++) {
          await runInDurableObject(stub(name), async (_i, state) => {
            try {
              state.abort("pass");
            } catch {
              // abort() throws once it has scheduled the reset.
            }
          }).catch(() => {});
          for (let i = 0; i < 20; i++) {
            try {
              await upsert(row("running"));
              break;
            } catch {
              await new Promise((r) => setTimeout(r, 20));
            }
          }
          await instrument(name);
          await upsert(row("running"));
          const c = await take(name);
          out.push(`  retention pass ${pass}: read=${c.read} written=${c.written} top: ${topOf(c, 1)}`);
        }
        if (role === "index") {
          await stub(name).indexMetrics({ env: e, key, since: now - 3_600_000, until: Date.now() + 1000, bucketMs: 900_000 });
          out.push(`  metrics: read=${(await take(name)).read}`);
        }
        out.push(
          ...(await explain(name, [
            ["listing", `SELECT * FROM index_run WHERE listed_at >= ? AND listed_at <= ? ORDER BY listed_at DESC, run_id DESC LIMIT 100`, [now - 3_600_000, now + 1000]],
            ...(layout === "lean"
              ? ([["retention walk", `SELECT listed_at, run_id, status, updated_at FROM index_run WHERE (listed_at, run_id) > (?, ?) AND listed_at < ? ORDER BY listed_at, run_id LIMIT 200`, [Number.MIN_SAFE_INTEGER, "", now - 30 * 86_400_000]]] as Array<[string, string, unknown[]]>)
              : ([["retention (expiry index)", `SELECT run_id FROM index_run INDEXED BY index_run_expiry WHERE status IN ('completed', 'canceled', 'failed') AND status = ? AND updated_at < ? ORDER BY updated_at LIMIT 200`, ["completed", now - 30 * 86_400_000]]] as Array<[string, string, unknown[]]>)),
          ]))
        );
      }
    }
    console.log(out.join("\n"));
  });
});
