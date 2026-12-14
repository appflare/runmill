/**
 * Index and tag objects: rows read and written by one upsert, one listing and
 * one metrics read, against the number of rows the object already holds.
 */
import { describe, it } from "vitest";
import { newRunId, type IndexRow } from "../src/index";
import { fmt, instrument, seed, sizes, stub, take, topOf } from "./lib";

const row = (now: number, status: IndexRow["status"]): IndexRow => ({
  runId: newRunId(),
  taskId: "noop",
  status,
  queue: "noop",
  createdAt: now,
  listedAt: now,
  updatedAt: now,
  startedAt: now,
  finishedAt: status === "running" ? undefined : now,
  attempts: 1,
});

const INSERT = `INSERT INTO index_run (run_id, task_id, status, queue, created_at, listed_at, updated_at, started_at, finished_at, attempts)
  VALUES (?1, 'noop', ?2, 'noop', ?3, ?3, ?4, ?5, ?6, 1)`;

describe("index plane cost against rows held", () => {
  it("index shard and tag object", async () => {
    const out: string[] = [];
    for (const K of sizes()) {
      for (const role of ["index", "tag"] as const) {
        const e = `bench-${role}-${K}-${Date.now()}`;
        const key = role === "index" ? "1:0" : "t1";
        const name = role === "index" ? `${e}:index:${key}` : `${e}:tag:${key}`;
        const s = stub(name);
        const now = Date.now();
        const upsert = (r: IndexRow) =>
          role === "index"
            ? s.upsertIndexRun({ env: e, key, row: r })
            : s.upsertTagRun({ env: e, key, row: r });
        await upsert(row(now, "completed"));
        // Every row inside retention and inside the last hour, nine in ten
        // finished: the shape of a busy bucket.
        await seed(name, INSERT, K, (i) => {
          const at = now - (i % 3_000_000);
          const status = i % 10 === 0 ? "running" : "completed";
          return [`run_seed${i}`, status, at, at, at, status === "running" ? null : at];
        });
        await instrument(name);
        // Warm: the first write after a wake may do work the next ones skip.
        await upsert(row(Date.now(), "running"));
        await take(name);
        const N = 20;
        for (let i = 0; i < N; i++) {
          const r = row(Date.now(), "running");
          await upsert(r);
          await upsert({ ...r, status: "completed", updatedAt: Date.now(), finishedAt: Date.now() });
        }
        const up = await take(name);
        let list;
        if (role === "index") {
          await s.indexQuery({ env: e, key, since: now - 3_600_000, until: Date.now() + 1000, limit: 100 });
          list = await take(name);
          await s.indexQuery({
            env: e, key, since: now - 3_600_000, until: Date.now() + 1000, status: "running", limit: 100,
          });
        } else {
          await s.tagQuery({ env: e, key, limit: 100 });
          list = await take(name);
          await s.tagQuery({ env: e, key, status: "running", limit: 100 });
        }
        const listStatus = await take(name);
        let metrics = { read: 0 };
        if (role === "index") {
          await s.indexMetrics({ env: e, key, since: now - 3_600_000, until: Date.now() + 1000, bucketMs: 900_000 });
          metrics = await take(name);
        }
        const line =
          `${role.padEnd(5)} K=${String(K).padStart(6)}: per upsert read=${fmt(up.read / (2 * N))} ` +
          `written=${fmt(up.written / (2 * N))} stmts=${fmt(up.stmts / (2 * N))}; ` +
          `list(limit 100) read=${list.read}; list(status=running) read=${listStatus.read}` +
          (role === "index" ? `; metrics read=${metrics.read}` : "") +
          `; upsert top: ${topOf(up, 2 * N)}`;
        console.log(line);
        out.push(line);
      }
    }
    console.log(out.join("\n"));
  });
});
