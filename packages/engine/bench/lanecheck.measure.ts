/**
 * The lane record check on a queue shard with many lanes: rows read and time
 * for each share a dispatch runs (`checkLaneRange` at `LANE_CHECK_ROWS`), how
 * many shares one pass over every lane takes, and the real time that pass
 * spans at the check's pacing when the shard dispatches at least that often.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { newRunId, queueDOName } from "../src/index";
import {
  checkLaneRange,
  LANE_CHECK_MS_PER_ROW,
  LANE_CHECK_ROWS,
  LANE_CHECK_STEP_MS,
} from "../src/do/admission";
import { fmt, seed, stub } from "./lib";

const ITEM = `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at)
  VALUES (?, 'noop', 'null', ?, ?, ?, ?, ?, 1, ?)`;

describe("lane record check", () => {
  it("over many lanes", async () => {
    const L = Number((env as unknown as { BENCH_CHECK_LANES?: string }).BENCH_CHECK_LANES ?? 196_000);
    const PER = Number((env as unknown as { BENCH_CHECK_PER?: string }).BENCH_CHECK_PER ?? 10);
    const q = "lanes";
    const e = `bench-check-${L}-${Date.now()}`;
    const name = queueDOName(e, q);
    const s = stub(name);
    await s.enqueue({ env: e, queue: q, taskId: "noop", payload: "null", runId: newRunId(), delay: 86_400_000 });
    const now = Date.now();
    const far = now + 86_400_000;
    const t0 = performance.now();
    // One executing item per lane, and PER - 1 waiting behind it, every other
    // one resumable.
    await seed(name, ITEM, L, (i) => [`run_exec${i}`, now, "executing", 1, now, `lane${i}`, far]);
    await seed(name, ITEM, L * (PER - 1), (i) => [
      `run_seed${String(i).padStart(8, "0")}`, now - L * PER + i, "pending", i % 2, now, `lane${i % L}`, null,
    ]);
    console.log(`seeded ${L} lanes, ${L * PER} items in ${Math.round((performance.now() - t0) / 1000)}s`);
    const result = await runInDurableObject(s, async (_i, state) => {
      const shares: Array<{ rows: number; ms: number }> = [];
      let after: string | undefined;
      let fixed = 0;
      do {
        const t = performance.now();
        const r = checkLaneRange(state.storage.sql, after, LANE_CHECK_ROWS);
        shares.push({ rows: r.rowsRead, ms: performance.now() - t });
        fixed += r.fixed.length;
        after = r.next;
      } while (after !== undefined);
      return { shares, fixed };
    });
    const rows = result.shares.map((x) => x.rows);
    const total = rows.reduce((a, b) => a + b, 0);
    const cpu = result.shares.reduce((a, b) => a + b.ms, 0);
    const span = rows.slice(0, -1).reduce((a, r) => a + Math.max(LANE_CHECK_STEP_MS, r * LANE_CHECK_MS_PER_ROW), 0);
    console.log(
      `check L=${L} items=${L * PER}: ${result.shares.length} shares, per share read max=${Math.max(...rows)} ` +
        `mean=${fmt(Math.round(total / rows.length))} ms max=${fmt(Math.round(Math.max(...result.shares.map((x) => x.ms))))}; ` +
        `whole pass read=${total} (rows per lane=${fmt(total / L)}) cpu ms=${fmt(Math.round(cpu))} ` +
        `real time to cover=${fmt(Math.round(span / 1000))}s; fixed=${result.fixed}`
    );
  });
});
