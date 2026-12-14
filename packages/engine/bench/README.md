# Row-count benchmarks

Local measurements of the SQLite rows the engine's Durable Objects read and
write per operation, against how many rows an object already holds. Durable
Object SQLite bills by rows read and rows written, so these counts are the
cost model. They are not timing benchmarks, and nothing here talks to
Cloudflare: everything runs in the local workerd that the engine tests use.

They are kept out of every normal suite. The files are named `*.measure.ts`,
which the engine's `vitest.config.ts` never matches (it sets no `include`, so
vitest's default `*.test.*` and `*.spec.*` patterns apply), and the engine
`tsconfig.json` does not include this folder.
Output goes to the console only. Do not commit it.

Each file here counts one object. For what a whole run costs on every object
it touches, in Cloudflare's billing units, and to compare a change against
its base, use the cost ledger: `test/ledger/README.md`.

## Running

From this folder:

```sh
../../../node_modules/.bin/vitest run --config vitest.config.ts index.measure.ts
../../../node_modules/.bin/vitest run --config vitest.config.ts queue.measure.ts
../../../node_modules/.bin/vitest run --config vitest.config.ts metrics.measure.ts
../../../node_modules/.bin/vitest run --config vitest.config.ts schedule.measure.ts
../../../node_modules/.bin/vitest run --config vitest.config.ts lanecheck.measure.ts
../../../node_modules/.bin/vitest run --config vitest.config.ts sweep.measure.ts
```

Table sizes default to 1,000, 10,000, 100,000 and 300,000 rows. Set
`BENCH_SIZES` (comma separated) to change them, for example
`BENCH_SIZES=1000,10000` for a quick run. The 300,000-row cases take a few
minutes, mostly spent seeding.

## How rows are counted

`lib.ts` wraps one object's `ctx.storage.sql.exec`, keeps every cursor it
returns, and sums each cursor's `rowsRead` and `rowsWritten` once the
operation has finished. Each line also prints the three statements that read
the most rows, which is usually enough to see where a cost comes from. Seeding
goes through the unwrapped `exec`, so it never shows up in a measurement.

## What each file measures

- `index.measure.ts`: an index shard object and a tag object holding K rows.
  Per upsert (a run's start and finish), one listing at limit 100, one
  `status = running` listing and, for the index shard, one `indexMetrics`
  read over the last hour.
- `queue.measure.ts`, first case: a queue shard whose `idem` table holds K
  keys, per dispatched run, with every second run carrying a user idempotency
  key. `steady` has every stored key live. `draining` has every stored key
  expired, so the shard's cleanup has a backlog to purge.
- `queue.measure.ts`, second case: a queue shard with K pending items, per
  enqueue of a delayed item. `delayed`: none are due yet. `due-full-lane`: all
  are due but the only lane is at its concurrency limit. `due-many-lanes`: the
  same over 100 lanes. `due-rate-spent`: all are due but the queue's rate
  budget is spent. One enqueue runs before the measured twenty, because a
  shard counts its exact depth when a backlog first appears under it, and the
  measured enqueues are 100 ms apart so the depth count's pacing shows.
- `queue.measure.ts`, third case: per finish of an executing item, with no
  admission after it. `alone`: the item's lane holds nothing else. `behind`:
  its lane holds a waiting item that is not due.
- `queue.measure.ts`, fourth case: a queue shard with many shallow lanes
  (`BENCH_LANES`, default 20,000), per enqueue of a delayed item, with time
  per enqueue. `full-due`: every lane is at its limit with two due items
  behind it. `delayed`: every lane holds one item that is not due yet.
- `lanecheck.measure.ts`: the lane record check on a queue shard with many
  lanes (`BENCH_CHECK_LANES`, default 196,000, with `BENCH_CHECK_PER` items
  each, default 10): rows read and time per share a dispatch runs, how many
  shares one pass over every lane takes, and the real time that pass spans at
  the check's pacing. Seeding the default takes about a minute.
- `metrics.measure.ts`: `metrics.runs` over 24 hours with N runs spread over
  the default layout (100 index objects), rows read summed over every object
  and wall time for the whole fan-out (median of five, after one warm read).
  N comes from `METRICS_SIZES`, default `100000,1000000`, rather than
  `BENCH_SIZES`, because it counts runs in the window, not rows in one object.
  Locally every object runs in one process, so the time is the sum of the
  objects' work; deployed, they run side by side.
- `schedule.measure.ts`: dynamic schedules at a fixed 100,000 schedules over
  10,000 owners (it ignores `BENCH_SIZES`). Rows per object for one create
  (a new schedule object, its directory shard, its owner directory and the
  alert hub), one update of it, one tick, one owner page and one page of
  everything, first and from the middle. It fails if a tick touches a
  directory.
- `sweep.measure.ts`: how long the alert hub's watchdog takes to clear a
  backlog of overdue leases (`BENCH_SWEEP` schedules, default 500, all made
  overdue at once): wall time, the time spent sweeping and the time spent
  waiting for the next sweep. Much above 1,000 the local runtime runs out of
  memory for the live schedule objects.

`worker.ts` defines the Worker and the queues the cases use: `narrow` with
one slot, `lanes` with one slot per concurrency key, and `rated` with a budget
of one admission an hour.
