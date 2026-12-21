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
bun run ledger:compare -- --self    # this tree against itself: must pass (see "Is the gate stable?")
bun run ledger:budget               # rewrite budget.json from this checkout
bun test/ledger/cli.ts diff --from a.json --to b.json   # compare two saved ledgers
```

`run` writes `ledger.json` (machine-readable) and `ledger.md` to
`$TMPDIR/runmill-ledger/`, or to `--out DIR`. A full run takes one to two
minutes: each scenario waits, if need be, for a clock minute it fits in
(below).

`compare` options:

- `--base REF`: the base commit. Default `git merge-base HEAD origin/main`; local `main` can lag far behind.
- `--base-dir PATH`: where the base is checked out. Default: a temporary git
  worktree under the OS temp directory, removed afterwards (`--keep` keeps
  it). A path that already holds a checkout of the base is used as it is.
  Dependencies are installed there with `bun install` if it has none.
- `--threshold PCT`: how much a billed unit may rise before it is a
  regression. Default 2.
- `--rounds N`: how many more times a scenario that rose is measured on each
  side before it is judged (below). Default 4; `--no-confirm` is 0.
- `--self`: measure this tree on both sides, no base checkout. See "Is the
  gate stable?".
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
in a checkout `compare` did not make. Since the candidate's code then judges
both sides, `compare` lists the files of that code that differ from the
base's own, first thing in `compare.md` and on stdout ("harness differs from
base: ..."), so a loosened budget or changed scenario is visible. If a later ledger uses engine exports
the base lacks, the base side fails to build and `compare` says so; measure
the two with `run` from each tree and use `diff` instead.

## Reading it

Every figure is per unit: a run, or what the scenario names (a parent and
its child, a tick and its run). The backlog scenarios are the mean of five
runs, the flood the mean of 200: triggered 32 at a time onto a queue with 200
slots, the shape of the deployed benchmark.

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

Every warm round starts on an idle queue: the uncounted warm-up before it
ends by firing the queue shards' alarms (`warmIndexShards`). Before, the
warm-up's alarm was still armed when the measured run was enqueued, and
whether that enqueue could skip its dispatch depended on how the warm-up's
four runs had happened to finish: a warm trivial run read 12, 16 or 20 rows
on the same tree.

The engine itself had a race in the same place, fixed with this: a queue
shard buffered a finished run's `DELETE` to ride along with the next enqueue
whenever the finish came within 20 ms of the last enqueue
(`DIRECT_DELETE_WINDOW_MS`), the run's own included. A warm trivial run
finishes locally in 10 to 30 ms, so it buffered about half the time and then
paid a dispatch the direct delete skips. A shard now buffers only when
another enqueue has arrived since the run was started, which a lone run
never sees.

With both, every single-run scenario (trivial, 5 steps, token wait, the
warm parent and child, the schedule tick, the backlogs) measures the same
row for row, run after run. Some still vary, by design or by chance:

- `triggerAndWait (cold)`: sometimes the child finishes before the parent
  parks, and the parent never parks at all: 12 or 15 requests, 95 or 96 rows
  written. (The child's id derives from its parent's, and one child in four
  used to land on its parent's index shard, 6 rows written fewer; the harness
  now picks a parent whose child lands on another shard, the common case.)
- `batchTriggerAndWait 100`: how the children's finishes group into
  coalesced index and batch writes depends on timing: 127 to 172 requests
  warm and 126 to 145 cold, on one tree.
- `flood`: which runs wait in line and which buffered deletes ride an enqueue
  depends on timing; a mean over 200 runs moves its rows read by about 2%.
- A run arms an alarm 200 ms out while its duties are in flight; on a slow
  machine it can fire before the duties finish and cost a request.

So `compare` does not call a rise on one measurement. A scenario that rose
is measured again on both sides, `--rounds` times (4), alternating, and each
unit is judged on every measurement: it regresses only when the candidate's
lowest is above base's highest by more than the threshold, or, where base
measured it the same every time, when the candidate's median is above that
by more than the threshold. `compare.md` shows a unit that varied as a range
(`127–152 → ...`, "varies").

- A scenario that repeats exactly is held to one row read, and a race the
  candidate adds fails when it takes the dearer path on 3 of its 5
  measurements or more. The race this section began with (4 rows read more,
  about half the time) fails that way; dearer on fewer, it is listed under a
  warning, not failed: read the change for a new race.
- One that varies on base is held to a rise past what it varies by. Its
  detection floor is its own range plus the threshold, so a smaller rise
  passes; when the candidate's median is past base's by more than the
  threshold, `compare.md` warns.
- Two runs of the same code fail on a varying unit only if every candidate
  measurement lands above every base one: with 5 a side and a cost that takes
  its dearer path half the time, 1 in 1,024. On a unit base never varied on,
  a cost the same code takes one time in five fails about 1% of the time
  (base 5 of 5 cheap, the candidate dearer on its first and two of its next
  four); nothing measured now varies that way on a single-run scenario.
- Only a scenario whose first measurement rose is measured again, so a race
  that is dearer half the time is seen at all only half the time, and then
  fails 11 times in 16: one compare in three catches it. Run a change that
  touches timing more than once.

The budget test measures a scenario over budget once more and keeps the
cheaper before it fails.

### Is the gate stable?

`bun run ledger:compare -- --self` measures this tree twice, as base and as
candidate, through the same confirmation. It must pass. Run it after a
change to the harness, the scenarios or anything timing-sensitive in the
engine, a few times: one pass proves little about a 1-in-4 race. When it
fails, a scenario varies by more than the rule absorbs, and no comparison
against another tree can be trusted on that scenario until it is fixed (see
`docs/verification.md`, "Checking that the gates are stable").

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
  same however fast or slow the runtime is. That is Layer 2, the load
  simulation (`bun run sim:compare`; see `docs/verification.md`).
- Memory or CPU time, and so duration charges: the simulation counts the
  in-memory collections that note themselves, nothing measures bytes.
- The cost of traffic shapes it does not reproduce. Locally an object
  answers in well under a millisecond, so the flood never builds a line on
  its queue: every run starts as it is stored. Deployed, runs wait, and a
  run that waits writes about two more queue rows.
- Anything that depends on deployed timing: network latency between
  objects, a new object's start, timers that race work. Code whose cost
  depends on such a race (deferring a write by a timer and skipping it if
  the run ends first, coalescing calls that arrive in one turn) takes its
  cheap path every time here. A change like that can be cheaper in the
  ledger and dearer deployed; one was (below). Confirm such a change on a
  deployment.
- The cursor counts have matched Cloudflare's billed rows; requests are
  counted by the rule that every RPC call and alarm is one, which matches
  Cloudflare analytics for a trivial run (below) but is not otherwise
  checked.

## Against Cloudflare

Measured on Cloudflare for a flood of trivial runs: 9.8 rows written and 5.5
Durable Object requests per run. The ledger's flood: 8 rows written and 5
requests (enqueue, the run's start, two index writes, the queue's finish),
the queue's lost-dispatch alarm shared by all 200. Alone on its queue a run
costs 6 requests, as that alarm fires once the queue goes quiet. The 0.5
request gap is most likely that alarm firing more often deployed, where the
queue stays busy longer. The 1.8 row gap fits runs waiting in line: a run that waits
writes about two more queue rows (stored waiting, then admitted, instead of
stored executing; see the busy budgets in `write-budget.test.ts`), which the
local flood never does.

A change that made a trivial run cost 10.4 rows and 6.3 requests on
Cloudflare, up from 8.8 and 5.3, comes out cheaper here in every scenario,
the flood included (6 rows and 2.1 requests). It defers a run's first index
write by a 50 ms timer, sends the run's final index write and the queue's
finish back in the reply to the queue's start call, and coalesces settled
batch members per turn. Each of those is cheaper only when the run ends
inside its window, which here it always does. The ledger cannot see what
happens when it does not; a deployment can.

An earlier deployment billed 53 rows for a cold 5-step run. The ledger
counts 50: 47, and 3 depth rows. It also counts 3 alarms set, and with those
as rows the two agree. Either that deployment billed the alarms, which the
meter's own note says Cloudflare did not on 13 December 2026, or the engine
it ran wrote 3 more rows than this one. Worth checking on the next deployed
run.
