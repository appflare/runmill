# Cost ledger

What one run of each scenario costs, in the units Cloudflare bills a
SQLite-backed Durable Object by, counted on every object the run touches and
broken down by object role. It runs locally, in the workerd the engine tests
use, and talks to nothing on Cloudflare.

It exists because a local benchmark that printed one object's rows can show a
win while the total rises. An optimization once cut the queue shard's SQL and
looked 50 to 100% faster locally; deployed, a trivial run went from 8.8 to
10.4 rows written and from 5.3 to 6.3 Durable Object requests. The ledger
counts every object, so a cost moved from one role to another shows up as
what it is.

## Running it

From `packages/engine`:

```sh
bun run ledger                      # measure this checkout, print the ledger
bun run ledger -- --only "5 steps"  # some scenarios, comma separated
bun run ledger:compare              # base (merge-base with main) against this working tree
bun run ledger:budget               # rewrite budget.json from this checkout
bun test/ledger/cli.ts diff --from a.json --to b.json   # compare two saved ledgers
```

`run` writes `ledger.json` (machine-readable) and `ledger.md` to
`$TMPDIR/runmill-ledger/`, or to `--out DIR`. A full run takes one to two
minutes: each scenario waits, if need be, for a clock minute it fits in
(below).

`compare` options:

- `--base REF`: the base commit. Default `git merge-base HEAD main`.
- `--base-dir PATH`: where the base is checked out. Default: a temporary git
  worktree under the OS temp directory, removed afterwards (`--keep` keeps
  it). A path that already holds a checkout of the base is used as it is.
  Dependencies are installed there with `bun install` if it has none.
- `--threshold PCT`: how much a billed unit may rise before it is a
  regression. Default 2.
- `--allow KEY,...`: regressions to let through. A key is a unit
  (`requests`), a scenario (`5 steps`, or `5 steps (warm)` for one
  temperature), or both (`5 steps (warm):requests`).
- `--only`, `--out` as for `run`; `--no-confirm` below.

It exits 1 when a billed unit regresses, 2 when it could not measure.

### Same measuring code on both sides

`compare` copies this checkout's ledger code into the base checkout before it
measures it: `vitest.ledger.config.ts`, `test/meter.ts`,
`test/meter-scenarios.ts` and this folder, tasks included (`worker.ts`). Only
the engine under them differs. The base's own copies are put back afterwards
in a checkout `compare` did not make. If a later ledger uses engine exports
the base lacks, the base side fails to build and `compare` says so; measure
the two with `run` from each tree and use `diff` instead.

## Reading it

Every figure is per unit: a run, or what the scenario names (a parent and
its child, a tick and its run). The backlog scenarios are the mean of five
runs.

| column | what it counts |
|---|---|
| rows written | each SQL cursor's `rowsWritten` and each key-value write, as Cloudflare bills them. No alarm (Cloudflare billed no row for `setAlarm` on 13 December 2026) and no depth sample (below). |
| rows read | each cursor's `rowsRead`, a key-value `get` that finds its key, a row per key a `list` yields. |
| DO requests | every entry into an object: an RPC call from another object or from the harness, and an alarm. By role and method in the breakdown. |
| Worker req | calls the harness makes into the objects, which stand in for the Worker calls a deployment would make: a trigger, a token completion. An estimate. |
| alarms set | `setAlarm` calls (deletes are in the breakdown). |
| KV ops | key-value `put`, `delete`, `get`, `list`. |
| calls out | calls an object makes on another object's stub, by callee role and method in the breakdown. |
| depth rows | rows of the queue's depth sample (`queue_depth`): a row per minute a queue is active, not per run. |

The "prediction" table prices each scenario at list price, per million units:
rows written at $1.00/M (depth rows included), rows read at $0.001/M, DO
requests at $0.15/M, Worker requests at $0.30/M. Duration ($12.50/M GB-s) is
not measured and is left out.

`cold` is the first run in a fresh environment: every object it touches is
created, schema and all. `warm` is the next one, on the queue shard, index
shard and directories the first made. Steady state is warm.

### What repeats and what does not

Rows written and requests are the same from one run of the same code to the
next. Two things are paced by the clock rather than by runs, and the ledger
holds them still: a queue shard writes its depth sample once per clock
minute, and when a minute turns it counts its waiting items again. So each
scenario runs inside one clock minute, the cold round opening the bucket and
the warm round never. The shard also re-counts its backlog about once per
millisecond per item it holds (`#paced`), which a few runs a second see as
rows read: about 400 a run behind 1,000 pending items, none behind 10,000
within the few seconds a scenario lasts. That is a cost per second of a busy
shard, not per run.

Two things vary a little anyway. A batch's 100 children finish in a
different order each time, which moves its rows read by a few dozen in
21,000. And a run arms an alarm 200 ms out while its duties are in flight;
on a slow machine it can fire before the duties finish and cost a request.
That only adds, so `compare` measures a regressed scenario again on both
sides and keeps each side's cheaper measurement (`--no-confirm` skips it),
and the budget test does the same before it fails.

## Budget

`budget.json` holds every scenario's rows written and requests, measured on
the base commit. `write-budget.test.ts` (the engine suite) measures the
ledger and fails when a scenario goes over either, naming each role's rows
and requests. It also fails when a run on a queue shard holding 1,000 or
10,000 pending items costs the shard more rows written or requests than a run
on an empty one, or reads more extra rows than the backlog holds. When a cut
lowers a figure the test prints it: rewrite the file with `bun run
ledger:budget` and commit it with the cut.

## What it cannot tell you

- Latency, throughput, or where a single object saturates: the counts are the
  same however fast or slow the runtime is. That is the next layer.
- Memory or CPU time, and so duration charges: also later layers.
- The cost of traffic shapes it does not run. A flood, where runs wait in
  line on their queue, costs a run more queue rows than these scenarios do,
  and shares the queue's alarm among many runs.
- Anything about a deployment that the local runtime does not reproduce. The
  cursor counts have matched Cloudflare's billed rows; requests are counted
  by the rule that every RPC call and alarm is one, which matches Cloudflare
  analytics for a trivial run (below) but is not otherwise checked.

## Against Cloudflare

Measured on Cloudflare for a flood of trivial runs: 9.8 rows written and 5.5
Durable Object requests per run. The ledger's warm trivial run: 8 rows
written and 6 requests, alone on its queue. The 6 includes the queue's
lost-dispatch alarm, which fires once the queue goes quiet: runs back to back
share it (5.2 per run in the backlog scenarios), and in a flood it is shared
by many, so 5 requests plus a share of the alarm, as on Cloudflare. A run that
waits in line on a busy queue writes about two more queue rows (stored
waiting, then admitted, instead of stored executing; see the busy budgets in
`write-budget.test.ts`), which puts a flood between 8 and 10.
