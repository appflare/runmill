/**
 * `metrics.runs` over 24 hours: rows read across every index object the
 * window touches, and wall time for the whole fan-out, against the number of
 * runs in the window.
 *
 * Runs are spread evenly over the default layout (4 shards, 1 hour buckets)
 * for the 24 hours before now: 20 tasks, nine in ten completed, one in twenty
 * failed, one in twenty running.
 */
import { describe, it } from "vitest";
import {
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  indexDOName,
  newRunId,
  queryRunsMetrics,
} from "../src/index";
import { fmt, instrument, ns, seed, stub, take } from "./lib";
import { env } from "cloudflare:test";

const INSERT = `INSERT INTO index_run (run_id, task_id, status, queue, created_at, listed_at, updated_at, started_at, finished_at, attempts)
  VALUES (?1, ?2, ?3, 'noop', ?4, ?4, ?5, ?6, ?7, 1)`;

const metricsSizes = (): number[] =>
  String((env as unknown as { METRICS_SIZES: string }).METRICS_SIZES)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);

describe("metrics.runs over 24 hours", () => {
  it("rows read and time against runs in the window", async () => {
    const out: string[] = [];
    for (const N of metricsSizes()) {
      const e = `bench-metrics-${N}-${Date.now()}`;
      const now = Date.now();
      const bucketMs = DEFAULT_INDEX_BUCKET_MS;
      const shards = DEFAULT_INDEX_SHARDS;
      const first = Math.floor((now - 24 * 3_600_000) / bucketMs);
      const last = Math.floor(now / bucketMs);
      const names: string[] = [];
      const t0 = Date.now();
      let seeded = 0;
      const objects = (last - first + 1) * shards;
      for (let bucket = first; bucket <= last; bucket++) {
        // The share of the 24 hours this bucket covers, so the window holds N.
        const from = Math.max(bucket * bucketMs, now - 24 * 3_600_000);
        const to = Math.min((bucket + 1) * bucketMs - 1, now);
        for (let shard = 0; shard < shards; shard++) {
          const name = indexDOName(e, bucket, shard);
          names.push(name);
          const count = Math.round((N * (to - from)) / (24 * 3_600_000) / shards);
          // Give the object its identity and schema the way a run would.
          await stub(name).upsertIndexRun({
            env: e,
            key: `${bucket}:${shard}`,
            row: {
              runId: newRunId(), taskId: "t0", status: "completed", queue: "noop",
              createdAt: from, listedAt: from, updatedAt: from, startedAt: from, finishedAt: from, attempts: 1,
            },
          });
          await seed(name, INSERT, count, (i) => {
            const at = from + Math.floor(((to - from) * i) / Math.max(1, count));
            const status = i % 20 === 0 ? "running" : i % 20 === 1 ? "failed" : "completed";
            return [
              `run_s${bucket}_${shard}_${i}`,
              `t${i % 20}`,
              status,
              at - 5_000,
              at,
              at - 4_000,
              status === "running" ? null : at,
            ];
          });
          seeded += count + 1;
        }
      }
      const seedMs = Date.now() - t0;
      for (const name of names) await instrument(name);
      const config = { shards, bucketMs };
      // Warm every object once, then measure rows on one read and time on
      // the median of five.
      await queryRunsMetrics(ns(), { env: e, range: "24h" }, config);
      for (const name of names) await take(name);
      await queryRunsMetrics(ns(), { env: e, range: "24h" }, config);
      let read = 0;
      let stmts = 0;
      const byStmt = new Map<string, number>();
      for (const name of names) {
        const c = await take(name);
        read += c.read;
        stmts += c.stmts;
        for (const [t, n] of c.top) byStmt.set(t, (byStmt.get(t) ?? 0) + n);
      }
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const s = performance.now();
        await queryRunsMetrics(ns(), { env: e, range: "24h" }, config);
        times.push(performance.now() - s);
      }
      for (const name of names) await take(name);
      times.sort((a, b) => a - b);
      const top = [...byStmt]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([t, n]) => `${n} "${t}"`)
        .join(" | ");
      const line =
        `N=${String(N).padStart(8)} (${seeded} rows in ${objects} objects, seeded in ${seedMs} ms): ` +
        `read=${read} (${fmt(read / seeded)} per row) stmts=${stmts} ` +
        `time median=${times[2]!.toFixed(0)} ms min=${times[0]!.toFixed(0)} ms max=${times[4]!.toFixed(0)} ms; ` +
        `top: ${top}`;
      console.log(line);
      out.push(line);
    }
    console.log(out.join("\n"));
  });
});
