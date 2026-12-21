# Verifying a performance change

A change that claims to make the engine faster or cheaper is checked in
three layers, cheapest first. Each layer sees things the one before cannot,
and none of them sees everything.

| layer | command (from `packages/engine`) | what it measures | cost | runtime |
|---|---|---|---|---|
| 1. Cost ledger | `bun run ledger:compare` | rows written and read, Durable Object requests, calls between objects, per run, on every object a run touches, healthy path | free, local | about 2 min; about 4 when a scenario is measured again |
| 2. Load simulation | `bun run sim:compare` | behaviour under a sustained backlog with calibrated latency and compressed recovery intervals: completions, slot hold, duplicate work, memory gauges, cost under load | free, local | about 2 min (1 for `sim`) |
| 3. Deployed A/B | `bun packages/runmill/bench/ab.ts run` (repo root) | the real thing: both engines deployed side by side on Cloudflare under the same load, in both orders | real money; **only with the user's approval** | 30 to 90 min |

Before trusting either local gate on a branch that touches the harness or
anything timing-sensitive, check that it is stable: see "Checking that the
gates are stable" below.

Run them in that order. Layer 1 and Layer 2 are where a change is searched
and fixed; a deployed A/B confirms a result that already holds locally, it
is not for searching (see "Cloud spend" in `AGENTS.md`). An agent never runs
Layer 3 without the user's explicit approval in the conversation.

## Why there are three

In December 2026 an optimization of the queue shard measured 50 to 100%
faster in a local benchmark: every object in one workerd thread, no latency
between them, short bursts, never a backlog. Deployed against the engine it
replaced, under identical load and in both orders, it was far worse:

- One queue shard, 64 triggers in flight: the old engine accepted 203 to 227
  runs a second and completed 199 to 211, with no backlog and an
  end-to-end p50 of 1.5 s. The new one accepted 602 a second for 5 s; then a
  backlog formed and the shard fell to 30 to 70 accepts and 21 to 35
  completions a second with all 200 slots "executing". The backlog peaked at
  13,900, the end-to-end p50 was 435 s, and four triggers failed on the
  128 MB isolate memory limit.
- Eight shards, 128 in flight: 652 to 658 completions a second for the old
  engine, 304 to 307 for the new.
- Per run (billing analytics): 8.8 rows written became 10.4, 5.3 requests 6.3.

The mechanism: the new shard took a finished run's slot back only when a
single serial loop got to it, 64 runs at a time, each batch awaiting index
writes and a full dispatch. Once a finished run held its slot past the
lost-dispatch interval (lease 60 s / 12 = 5 s), every dispatch swept up to 20
"lost" runs by asking each in turn, the settled ones were queued to finish
again, and each enqueue waited for that sweep. The list of pending finishes
grew without bound (that is the memory), and every repeat rewrote the run's
index rows (that is the cost).

None of that happens in one workerd thread with no latency, a lease no local
run ever reaches, and a burst that drains before a backlog forms. **A local
in-process throughput number is a proxy.** It hides work serialized behind
round trips, timeouts that a long run crosses and a short one never does,
and memory that grows with a backlog. Layer 1 did not flag the change either:
on the healthy path it really is cheaper (a warm run writes 6 rows against
8). Layer 2 exists to see what the incident showed.

## Layer 1: the cost ledger

`packages/engine/test/ledger/README.md`. Exact Cloudflare billing units per
run, by object role and method, for a set of scenarios (a trivial run, steps,
a token wait, a parent and child, a batch, a flood, runs behind a backlog),
base against candidate, plus a budget the engine suite enforces
(`write-budget.test.ts`).

It cannot see time: the counts are the same however fast or slow the runtime
is, so it cannot see work that only happens when something waits too long.

Its scenarios measure the same row for row from one run to the next, except
where the cost depends on a race or a random id by design (a child's index
shard, a batch's coalescing, the flood). `compare` therefore measures a
scenario that rose again on both sides, four more times, and calls a
regression when the candidate's lowest measurement is above base's highest,
or, where base measured the same every time, when the candidate's median is
above it; one that repeats exactly is still held to a single row read, and
one that varies to a rise past its own range (a smaller rise in the median is
a warning). The README's "What repeats and what does not" has the detail,
the race that made it otherwise until December 2026, and how often each rule
catches what.

## Layer 2: the load simulation

```sh
bun run sim                         # this checkout alone; limits only
bun run sim:compare -- --base REF   # REF's engine against this working tree's
bun run sim:compare -- --self       # this tree against itself (see "Checking that the gates are stable")
bun run sim -- --only flat          # some scenarios: flat, flat-slow, shard8, flat-cloud, shard8-cloud
bun test/sim/cli.ts diff --from base.json --to candidate.json
```

Options for both: `--out DIR` (default `$TMPDIR/runmill-sim/`, outside the
repo), `--compression N` (default 10), `--scale N` (multiplies every
latency), `--no-latency`. For `compare`: `--base REF` (default
`git merge-base HEAD origin/main`), `--base-dir PATH`, `--keep`, `--rounds N`
(below), `--self`. Output is
`sim.json`/`sim.md` or `compare.json`/`compare.md`. Exit code 0 is a pass, 1
a regression (for `run`: a limit broken), 2 a measurement that could not be
made: a side with no results, a file that is not a result, a scenario
measured on one side only, or no check run. A comparison of nothing is never
a pass.

`compare` checks the base out into a temporary worktree, copies this
checkout's harness over it (`vitest.sim.config.ts`, `test/sim/`,
`test/meter.ts`, `test/ledger/`, `bench/calibration/`), and measures base,
then candidate, one scenario per workerd process, never both sides at once.
The engine's own hooks (below) cannot be copied, so the base must have them:
a base older than Layer 2 is refused with a message. Until Layer 2 is on
`main`, pass `--base` the commit your branch started from if that commit has
the hooks.

The candidate's harness judges both sides, so a change that loosens a
threshold or edits a scenario passes itself. Both compares (this one and
Layer 1's) therefore list the harness files that differ from the base's own
copies, first thing in `compare.md` and on stdout: "harness differs from
base: ...". Read those diffs before trusting a pass.

### What it runs

Five scenarios, the deployed A/B's two queue shapes, each in its own
workerd and kept under 2,400 runs (local SQLite gives out near 2,800 live run
objects, all of which stay live in one process):

| scenario | queue | load | latency |
|---|---|---|---|
| `flat` | 1 shard, 200 slots | a burst of 600, then 800 triggers a second offered (open loop): more than a local shard completes, so a backlog forms | calibrated, time compressed 10x |
| `flat-slow` | same | same | 3x calibrated, standing in for objects queueing work under load, which the idle-object calibration cannot see |
| `shard8` | 8 shards, 200 slots each | a burst of 800, then 128 triggers in flight (closed loop) | calibrated, 10x |
| `flat-cloud` | 1 shard, 100 slots | 32 triggers in flight (closed loop) | calibrated, no compression, plus each object's output gate and Cloudflare's alarm floor |
| `shard8-cloud` | 8 shards, 200 slots each | 1,000 triggers a second offered (open loop) | as `flat-cloud` |

**The backlog is short now (#40).** The scenarios were sized when a local
shard completed 150 to 400 runs a second. It now completes about 600, so on
21 December 2026 `flat` had offered all 2,400 runs within 2.6 s, peaked at
about 800 waiting and drained in 4.1 s; `shard8` peaked at 91 waiting on
1,600 slots and never counted as backlogged; `flat-cloud` held one for
about 10 s. Anything that only goes wrong after a backlog has lasted a while
has 3 to 4 seconds to show in the one-shard scenarios.

**Latency.** `setLatencyModel` (in `src/test-hooks.ts`) delays every call one
engine object makes to another, at the seam every such call already passes
(`#stubFor`, the chaos seam). Round trips are drawn from
`bench/calibration/cloudflare.json`, measured on Cloudflare on 14 December
2026 by `ab.ts probe` (300 samples each): a call to an object called before
uses "SQL write, then outbound call" (p50 4, p99 6 ms), since nearly every
engine call follows a write and waits for it to be durable; the first call to
an object in the environment uses the fresh-object distribution (p50 45, p90
134, p99 154 ms), which every run pays on its first dispatch. The harness
adds Worker-to-object latency (p50 2 ms) to its own triggers. `--scale`
multiplies all of it; the model also takes a rare tail (`tail: { p, ms }`).
Half of a draw is slept before the call and half after, in the caller.

**Time compression.** `setTimeCompression(10)` divides every recovery and
pacing interval by ten: the lease becomes 6 s, the lost-dispatch interval
500 ms, retry backoffs, sweeps, lane checks and the paced counts a tenth. So
a 15-second local run crosses the thresholds a 150-second deployed one does.
Ten is chosen so the base engine's slot hold p99 locally (60 to 180 ms in
every run) sits near a third of the interval, as deployed base's end-to-end
p50 (1.5 s) sat near a third of 5 s; at 4x or 6x the incident's candidate
never reached the interval in a local run.

The rule for engine code: every duration that governs recovery or pacing is
used through `scaledMs(...)`, which returns it unchanged unless a harness
compresses time. `test/timing-constants.test.ts` reads the source and fails
when a named `*_MS` constant is used outside `scaledMs` without an exemption
(data lifetimes, metric buckets, wall-clock schedules, user-facing windows),
and lists the offending line. A duration written as a bare number at its use,
or kept in a constant not named `*_MS`, escapes it: name them `*_MS`.

**Storage on tmpfs.** The CLI points workerd's storage at a fresh directory
under `/dev/shm` when there is one. On disk every commit waits for fsync,
which a busy shard does hundreds of times a second; there a local shard
completed 105 runs a second and its timers fired hundreds of milliseconds
late, on tmpfs 430. Deployed, a write is durable in a few milliseconds.

**Gauges.** `noteGauge(env, object, name, size)` records the size of an
in-memory collection where it grows; the simulation reports each
collection's peak per object. On the base engine these note themselves:
`spilled`, `spillInFlight`, `unreadable`, `restarted`, `passesHere`,
`waiters` and `alertsInFlight` on the engine object class
(`src/do/runmill.ts`). Not gauged: the run span log's maps in
`src/do/run-store.ts`, bounded by one run's pass. **Any new in-memory
collection on an engine object that can grow with load must note itself
with `this.#gauge(name, size)`**; a collection that does not is invisible
here, and memory is the one thing nothing else counts.

### What it measures

Everything a verdict reads is observed from outside the engine, so a
candidate need not instrument itself (gauges excepted):

- accepts, end-to-end and accept latency: the harness's own triggers;
- completions: each queue shard's `DELETE FROM queue_item` for the run that
  wrote a row, seen by the meter (`test/meter.ts`);
- slot hold: from the first `start` call the meter sees for a run to that
  delete;
- requests and calls per run, by role and method: the meter's entry and
  call records; finish attempts are every delete the shard ran for a run,
  empty ones included, and extra starts every `start` past the first;
- cost under load: Layer 1's units (`costOf` from the ledger) over the whole
  sustained phase, divided by runs completed;
- the latency actually slept against the latency asked, by callee role, and
  the event-loop lag of a 50 ms timer, to expose a saturated thread.

### Verdicts

Each scenario, candidate against base (`test/sim/report.ts`):

| check | fails when |
|---|---|
| drained | the candidate left runs unfinished or triggers failed where base did not |
| completions/s under backlog | more than 25% below base: runs completed while more runs waited for their first start than a tenth of the scenario's slots, over that time, from event times (a run that never starts waits until the end); judged when both sides held such a backlog for 2 s or more |
| completions/s overall | more than 25% below base (runs completed over drain time) |
| drain time | more than 25% and 1 s above base |
| slot hold p99 vs lost-dispatch interval | the candidate's p99 is past the interval and base's is not, or both are and the candidate's is more than twice base's |
| duplicate work per run | finish attempts, extra starts, `run.start`, `run.checkDispatch`, `run.resume`, `queue.finish`, `index.upsertIndexRun` and stale-lease or lost-dispatch events per run rise by more than 0.1 and 25% |
| gauge peaks | a collection's peak passes 2 per slot of its shard (400) and is more than twice base's, or base has no such collection |
| cost under load | rows written per run more than 10% above base, requests more than 15% |
| latency | end-to-end or accept p50 or p99 more than 50% and 500 ms above base |

Warnings, never failures: a saturated thread (loop lag p50 over 50 ms or p90
over 250 ms), calls that bypassed the latency seam, and changes inside the
noise but past half a threshold. A lone `bun run sim` fails on a run that did
not drain, a slot hold p99 past the interval, or a gauge past its bound.

Noise, base against base: see "Calibration of the thresholds" below.

**A failing scenario is run again, and every run counts.** A run can fall
into a slow mode now and then on unchanged code: in 1 of 16 `shard8` runs on
one tree (December 2026) the workerd thread stalled for seconds twice, slots
outlived the lost-dispatch interval, and the run drained in 7.5 s against 3.
So `compare` runs a scenario that failed again on both sides, `--rounds`
times (default 2), alternating, and judges each check on every run:

- a candidate run fails a check when it fails it against every base run;
- a base run fails it when it fails it against every other base run;
- the check fails when more candidate runs fail it than base runs.

A stray slow run on base excuses one on the candidate, and nothing more. A
candidate that collapses only some of the time fails whenever a collapsed
run is among its runs and base showed no such run: no median votes it away.
(An earlier version of this rule judged each side by its run with the median
drain time; a candidate collapsing one run in five then failed about 7% of
the time instead of 20%.) Each check is judged on its own runs, not on the
run with the median drain. `compare.md` says on each row how many runs
failed it a side ("candidate 1 of 3, base 0 of 3") and lists each run and
what it failed; `compare.json` keeps every run.

**Throughput under backlog is timed from events, past a floor.** Until
December 2026 it was a mean over the whole seconds that began with a run
waiting. Once the engine drained every scenario's backlog in one to four
seconds, that count rested on whether one stray run was waiting at a
second's turn: on one tree `shard8` read 915 and 570 completions a second,
`flat` 605 and 470. It is now timed from each run's accept and first start.
And a run waits for the length of a dispatch even on a queue that keeps up,
so "waiting" alone made the backlog last nearly the whole drain on `shard8`
and the figure read the same as completions a second overall. A backlog is
therefore more runs waiting than a tenth of the scenario's slots
(`backlogFloor`: 20 on one shard of 200, 160 on eight). In six
runs of one tree (21 December 2026) it read: `flat` 597 to 637 completions a
second over 3.7 to 3.9 s, `flat-slow` 604 to 614 over 3.8 s, `flat-cloud` 215
to 239 over 9.7 to 10.8 s, `shard8-cloud` 490 to 527 over 4.0 to 4.2 s.
`shard8` held one for 0.8 s and is not judged on it.

### Reading it, and what is not deployed behaviour

Figures below are from one `bun run sim` on 21 December 2026 unless dated
otherwise; they move with the engine, so read them as an order of size.

- **Timers in a busy object fire late.** All objects share one thread, and a
  busy object's timers run late, so latency the model asks for in a busy
  caller is slept far longer: in `flat`, calls the queue shard makes to runs
  ask about 50 ms (most are first calls) and sleep about 260 ms, while calls
  runs make to index shards sleep what they ask. The report prints asked
  against slept, by callee role. Read the injected latency as a minimum.
- **The shard re-reads some dispatches at 10x.** Because its own `start`
  calls go out late, the lost-dispatch sweep finds leases older than 500 ms
  and asks the run: about 0.2 `checkDispatch` and 0.2 extra starts per run in
  `flat`, almost none in `shard8`. Deployed, the engine reads none. (On the
  14 December engine it was about 11 a run.) The verdicts compare against base
  under the same distortion, so this shows as base's figure, not as a
  regression; do not quote an absolute request count from Layer 2 as a
  deployed cost.
- **Base used to stall at the start of the one-shard scenarios.** On the
  14 December engine the shard completed only 10 to 60 runs a second for the
  first five to seven seconds, and accept p50 read 4 to 5 s. On the
  21 December engine it no longer does: `flat` completed about 600 in its
  first second, and accept p50 was 58 ms.
- **Local throughput is not deployed throughput.** Locally one shard now
  completes about 600 runs a second (150 to 400 on the 14 December engine,
  and the incident's candidate 800 when healthy); deployed, about 200.
  Compare base and candidate, never a local number with a deployed one.

### What it cannot see

**Read this before trusting a Layer 2 pass.** Every Layer 2 `compare.md`
carries the same warning at its top.

- **It catches an intermittent regression only as often as it happens.**
  A scenario is run again only when its first comparison failed, so a
  candidate that goes wrong in a fraction p of runs is caught about p of the
  time per compare, whatever the re-run rule (the rule only keeps that from
  dropping). Measured 21 December 2026 with a deliberately bad candidate that,
  in about one workerd process in three, took a finished run's slot back
  8 s late (800 ms at 10x, past the lost-dispatch interval), `flat` only:
  in 12 compares against its base the first candidate run was slow in 2 and
  both failed; 4 of its 16 runs were slow. Over every combination of those
  real runs in which the first candidate run was slow (420), the current
  rule failed all 420; judging each side by its median-drain run failed 156
  (37%), only those where a second slow run happened to come up. Base triples
  against base triples from the same runs failed 0 of 104. How often the incident's own candidate collapses
  here on the current harness has not been re-measured; on the 14 December
  engine and rules it collapsed in `flat-slow` 5 times in 5 and in `flat`
  1 in 5 (see "Calibration of the thresholds").
- **`shard8` did not reproduce the deployed eight-shard regression.** There
  the incident's candidate looks like a win (drain 2.5 s against 15 s). A
  candidate that is worse on eight shards deployed can look better here.
- **Effective latency is timer lateness, not the latency model.** All
  objects share one workerd thread, and a busy shard's timers fire late:
  calls the shard makes to runs asked about 50 ms and slept about 260 ms in
  `flat` (21 December 2026; on the 14 December engine 9 ms asked and 350
  slept, and an open loop offering 800 triggers a second achieved 280, where
  it now achieves about 770). `flat-slow`'s 3x moves the calls to runs less
  than 3x (160 ms asked, 250 slept); where it shows fully is in the calls
  runs make to index and queue shards, which are not busy and sleep what
  they ask (4 ms becomes 12, the finish path included). That, not a tripled
  round trip everywhere, is the measured difference between `flat` and
  `flat-slow`; that it is what tipped the 14 December shard into the
  collapse is the likeliest reading, not a proven one.
- **A pass is necessary, not sufficient.** Layer 3 is the final word for
  anything going to `main`.

Other settings tried on the 14 December engine, five or more compares each,
none adopted because none kept base against base clean: `flat` at 20x compression showed the
collapse 8 times in 8, but base against itself failed 6 of 42 pairings (one
base run's slot hold p99 crossed the 250 ms interval); `flat-slow` at 20x 5
of 5, base against base 6 of 12; `shard8` at 20x caught the candidate's
duplicate work 3 of 3 but base against base failed 4 of 12 (base's own slot
hold sits at the interval); `flat` at an offered 300 a second (so the
thread is less saturated) 0 of 2, with base against base already failing 2
of 6. The defaults stay at 10x and 800 a second.

- Real network behaviour: congestion, colo placement, a callee's queue
  under real load. Latency is drawn from idle-object calibration; `flat-slow`
  only scales it.
- Memory itself. Gauges count entries in the collections that note
  themselves; nothing measures isolate heap, and a collection that does not
  call `noteGauge` is not seen. The 128 MB limit is never hit locally.
- CPU time and duration charges, and anything that depends on several
  machines: locally every object shares one core.
- Runs longer than the local cap of about 2,800 live run objects; time
  compression stands in for longer runs, but not for anything that grows
  with run count rather than with time.
- Calls that bypass `#stubFor` (reported as coverage below 1), and durations
  not named `*_MS` that escape `scaledMs`.
- Durable Object resets and evictions under memory pressure.

## Checking that the gates are stable

A gate that fails on unchanged code catches nothing: every change then
argues its failure is noise. Both compares take `--self`, which measures
this tree on both sides (no base checkout, same harness) through the same
verdicts:

```sh
bun run ledger:compare -- --self    # from packages/engine; must exit 0
bun run sim:compare -- --self       # must exit 0, warnings allowed
```

Run each a few times, not once: a race that lands one time in four passes a
single run easily. Do it after changing the harness, a scenario, a
threshold, or anything timing-sensitive in the engine (a window measured in
milliseconds, a timer that batches work), and say in the pull request what
you ran. When a self-check fails, the failing scenario varies by more than
its gate absorbs, and a comparison against another tree says nothing about
that scenario until it is fixed: find what varies (the ledger's `compare.md`
lists each changed scenario by role and method; repeating one scenario with
`--only` narrows it), then remove the race from the measurement or widen the
gate with a measured reason, here.

Measured 21 December 2026, one laptop (aarch64, tmpfs), each three times on
one tree, after the review fixes (the per-run sim rule, the backlog floor,
the median ledger rule, the pinned `triggerAndWait` child):

| self-check | result | runtime |
|---|---|---|
| `ledger:compare -- --self` | 3 of 3 passed. Two measured the batch again (warm requests 127 to 167, cold 126 to 145, on both sides) and passed on the ranges; one of those warned that the warm batch's median requests read 132 against 146, inside both ranges. Cold `triggerAndWait` read 95 rows written and 15 requests on all six measurements (in five standalone measurements one read 96 and 12: its child finished before the parent parked). | 2 to 4 min |
| `sim:compare -- --self` | 3 of 3 passed, no warnings, no scenario run again | under 2 min |

An earlier round of five of each, before the review fixes, also passed 5 of
5 (then cold `triggerAndWait` read 89 to 96 rows written and the batch 127 to
172 requests).

Before the changes that made them stable, the same tree failed
`ledger:compare` against itself on most runs (a warm trivial run read 12,
16 or 20 queue rows), and `shard8` throughput under backlog read -39% and
-19% on two `sim:compare` runs.

## Layer 3: the deployed A/B

`packages/runmill/bench/README.md`, "Deployed A/B". Both engines deployed as
separate Workers on Cloudflare, the same load driven against each, both
orders, cost read from each side's own meter in Workers Analytics Engine
(Cloudflare's GraphQL Durable Object analytics drop a deleted namespace's rows
and have gone days without data on this account; labelled possibly incomplete
until two late reads agree; the allowance keeps the pre-flight estimate
whatever the meter says), everything deleted afterwards. It
is the final word, and it costs money: **only with the user's explicit
approval**, and only for a change that already passes Layers 1 and 2. `ab.ts
estimate` and `ab.ts run --dry-run` are free and touch nothing.

## Calibration of the thresholds

Measured on 14 December 2026, one laptop (aarch64, storage on tmpfs), on the
engine and the verdict rules of that day: a record of how the thresholds
were set, not current catch rates. The engine has since become several
times faster locally (see "The backlog is short now"), and the re-run rule
and the backlog's definition have changed. A full `sim:compare` took just
under 2 minutes.

**Base against itself**, twice: both passed. The largest moves were
completions a second under backlog 6% and 7%, drain time 5%, end-to-end p50
14%, extra starts 10% (0.36 against 0.40 a run), `checkDispatch` 7%, requests
a run 4%, rows written 1%. Every threshold sits at least twice past that,
most three times or more.

**The incident's candidate against its base** (the change applied to this
branch, its two new collections gauged for the experiment): a regression in
`flat-slow`, where its shard collapsed exactly as deployed, all 200 slots
held for 30 s while completions fell to 0 to 7 a second:

| `flat-slow` | base | candidate |
|---|---|---|
| completions/s under backlog | 159 | 57 (-64%) |
| drain time | 14.7 s | 41.9 s |
| slot hold p99 (interval 500 ms) | 75 ms | 19,784 ms |
| finish attempts per run | 1.01 | 13.2 |
| extra starts per run | 0.11 | 0.37 |
| stale-lease re-dispatches per run | 0.015 | 0.357 |
| pending-finish list, peak | none | 25,097 |
| rows written per run, under load | 9.7 | 20.8 (+114%) |
| end-to-end p50 | 9.1 s | 39.0 s |

Its `flat` and `shard8` runs were mostly healthy and much faster than base
(drain 2.5 s against 15 s); its collapse at 1x latency showed in 1 of 5
`flat` compares, and `flat-slow` (5 of 5) exists so a single compare does
not depend on catching it. See "What it cannot see" for those rates and
base's own noise in `flat-slow`. The deployed eight-shard regression is not reproduced: locally the
candidate wins there. On the healthy path Layer 1 passes the same candidate as
cheaper on every scenario: a warm trivial run 8 rows written and 6 requests
against 6 and 4, the flood 8 and 5 against 6 and 2.15, a 100-run batch 12%
cheaper. Under load it wrote twice the rows. Both layers are needed.
