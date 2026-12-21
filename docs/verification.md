# Verifying a performance change

A change that claims to make the engine faster or cheaper is checked in
three layers, cheapest first. Each layer sees things the one before cannot,
and none of them sees everything.

| layer | command (from `packages/engine`) | what it measures | cost | runtime |
|---|---|---|---|---|
| 1. Cost ledger | `bun run ledger:compare` | rows written and read, Durable Object requests, calls between objects, per run, on every object a run touches, healthy path | free, local | about 2 min; about 4 when a scenario is measured again |
| 2. Load simulation | `bun run sim:compare` | behaviour under a sustained backlog with calibrated latency and compressed recovery intervals: completions, slot hold, duplicate work, memory gauges, cost under load | free, local | about 4 min (2 for `sim`); up to 2 more for each scenario run again |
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
workerd. Each holds a backlog for 15 s (`SUSTAIN_SECONDS` in
`test/sim/profile.ts`): the harness keeps a set number of runs waiting for
their first start, triggers not yet answered included, and offers another
run whenever fewer wait. Then it stops offering and the backlog drains.

| scenario | queue | backlog held | latency |
|---|---|---|---|
| `flat` | 1 shard, 200 slots | 1,000 waiting; the first 1,000 in one bulk enqueue, then trigger by trigger | calibrated, time compressed 10x |
| `flat-slow` | same | same | 3x calibrated, standing in for objects queueing work under load, which the idle-object calibration cannot see |
| `shard8` | 8 shards, 200 slots each | 2,000 waiting, enqueued in bulk, 100 a shard at a time | calibrated, 10x |
| `flat-cloud` | 1 shard, 100 slots | 500 waiting, trigger by trigger | calibrated, no compression, plus each object's output gate and Cloudflare's alarm floor |
| `shard8-cloud` | 8 shards, 200 slots each | 2,000 waiting, trigger by trigger | as `flat-cloud` |

In the three 10x scenarios, 15 s stands for 150 s deployed: thirty
lost-dispatch intervals and two and a half leases. The two cloud scenarios
run at 1x, so their 15 s is 15 s deployed. A scenario takes about 25 s of wall time with
workerd's start and the drain, so `bun run sim` about 2 minutes and
`sim:compare` about 4, plus about 2 for each scenario run again. That is the
budget: a longer window costs every compare the same again per 15 s.

**Why the backlog is held, not offered (#40).** The scenarios used to offer
a fixed 2,400 runs (an open loop of 800 triggers a second after a burst of
600, or a set number of triggers in flight), sized when a local shard
completed 150 to 400 runs a second. Once the engine completed about 600,
`flat` had offered all 2,400 within 2.6 s and drained them in about 4: a
fault that builds up only once a backlog has lasted a while had 3 to 4 s to
show. A loop closed on the backlog keeps it there for the whole window
however fast the engine is, and a candidate that slows down is offered fewer
runs rather than buried; its backlog stays the same size and its
completions fall. Measured 21 December 2026, one laptop (aarch64, tmpfs),
one `bun run sim` each, seconds with more runs waiting than the backlog
floor (below):

| scenario | before: runs, peak waiting, backlog | after: runs, peak waiting, backlog | completions/s under backlog, before and after |
|---|---|---|---|
| `flat` | 2,400, 921, 3.8 s | 8,111, 999, 16.4 s | 617, 492 |
| `flat-slow` | 2,400, 910, 3.8 s | 8,199, 1,000, 16.2 s | 607, 500 |
| `shard8` | 2,400, 114, 0.9 s | 12,300, 1,991, 17.6 s | 820 (not judged), 690 |
| `flat-cloud` | 2,400, 1,156, 10.3 s | 4,331, 500, 17.5 s | 223, 243 |
| `shard8-cloud` | 2,400, 944, 4.1 s | 9,649, 2,000, 18.8 s | 510, 497 |

`shard8` is topped up in bulk because single triggers did not hold a
backlog there: eight shards dispatch a run as fast as one workerd answers
its trigger, so with 2,000 triggers in flight the accept p50 was 2.5 s, no
run ever waited for a slot, and the harness's own timers stalled for up to
12 s at a time (2.6 s on the old `shard8` too).

**Settled run objects are evicted.** Every run object stays open in the
one workerd until workerd evicts it, about 10 s after its last request, and
local SQLite gives out near 3,000 open databases in one process
(`SQLITE_NOMEM`, measured: 3,019 open at 1.1 GB resident). At 600
completions a second that is about 4 s of backlog, which is why the old
scenarios stopped at 2,400 runs. So once a run has completed (its queue
item is deleted) and its object has seen no request, call or write for 1 s
(`SETTLED_IDLE_MS`), the harness evicts it: `__simEvict` on the meter's
wrapper calls `ctx.abort()`, which resets the object and closes its
database, and its storage stays. An object serving a request is never
evicted: the meter counts each object's entries in flight
(`meter.inFlight`), and `__simEvict` answers without resetting while one is
open, so a run still waiting on a reply keeps what it holds in memory.
Live run objects then peak at about 800 to 1,000. Deployed, Cloudflare
evicts an idle object after 70 to 140 s (7 to 14 s at 10x), so this is
sooner than deployed.

Eviction is not free, and it changes what the engine shows. Resetting
about 550 objects a second costs the one workerd thread, and the shard's
own calls go out later, so its 10x re-dispatch distortion (below) grows.
`flat` over a 3 s window, eviction on against off, four interleaved pairs
(21 December 2026):

| | eviction on | eviction off |
|---|---|---|
| completions/s under backlog | 543 to 552 | 605 to 629 |
| extra starts per run | 0.27 to 0.29 | 0.19 to 0.23 |
| `checkDispatch` per run | 0.29 to 0.30 | 0.21 to 0.24 |
| DO requests per run | 3.89 to 3.91 | 3.71 to 3.79 |

About a tenth less throughput and a third more re-dispatch. Base and
candidate both carry it, so the verdicts compare like with like, but no
figure from a held-backlog scenario is the engine's alone.

A completed run of the simulation's task is sent nothing more but those
re-dispatches. When one reaches a run already evicted, it wakes from
storage and the report counts it as woken after eviction, by method: 24 to
55 of about 8,000 to 8,300 in `flat` and `flat-slow` (all `start`: the
shard re-dispatching a run it took for lost, below), up to 6 in `shard8`,
none in the cloud scenarios. A run warns when more than 1% of its evicted
runs are woken, when any is woken by a method other than `start` or
`checkDispatch` (the engine sending a completed run something), or when
the candidate's share is more than twice base's and half a point above it.
More than 2,400 live run objects warns too.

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
`waiters`, `alertsInFlight` and `callers` on the engine object class
(`src/do/runmill.ts`). Not gauged: the run span log's maps in
`src/do/run-store.ts`, bounded by one run's pass. **Any new in-memory
collection on an engine object that can grow with load must note itself
with `this.#gauge(name, size)`**; a collection that does not is invisible
here, and memory is the one thing nothing else counts.

### What it measures

Everything a verdict reads is observed from outside the engine, so a
candidate need not instrument itself (gauges excepted):

- accepts, end-to-end and accept latency: the harness's own triggers (in
  `shard8`, topped up in bulk, each chunk of 100 is timed as one accept);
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
| drained | the candidate left runs unfinished or triggers failed where base did not (after 100 failed triggers the harness stops offering runs; the check fails all the same) |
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
(`backlogFloor`: 20 on one shard of 200, 160 on eight). Now that the
backlog is held, every scenario is judged on it. In six runs of one tree
(the three self-checks below, 21 December 2026) it read: `flat` 493 to 504
completions a second over 16.3 s, `flat-slow` 477 to 503 over 16.1 to
16.3 s, `shard8` 641 to 698 over 17.2 to 17.8 s, `flat-cloud` 234 to 246
over 17.0 to 17.7 s, `shard8-cloud` 468 to 502 over 18.7 to 19.2 s.

### Reading it, and what is not deployed behaviour

Figures below are from one `bun run sim` on 21 December 2026 unless dated
otherwise; they move with the engine, so read them as an order of size.

- **Timers in a busy object fire late.** All objects share one thread, and a
  busy object's timers run late, so latency the model asks for in a busy
  caller is slept far longer: in `flat`, calls the queue shard makes to runs
  ask about 40 ms (most are first calls) and sleep about 300 ms, while calls
  runs make to index shards sleep what they ask. The report prints asked
  against slept, by callee role. Read the injected latency as a minimum.
- **The shard re-reads some dispatches at 10x.** Because its own `start`
  calls go out late, the lost-dispatch sweep finds leases older than 500 ms
  and asks the run: about 0.38 `checkDispatch` and 0.36 extra starts per run
  in `flat`, 0.11 and 0.08 in `shard8`. Deployed, the engine reads none. (On
  the 14 December engine it was about 11 a run. With the short backlog of
  the scenarios before #40 it read 0.2 and 0.2 in `flat`. Two things raised
  it, about equally: the harness's eviction of settled runs (0.19 to 0.23
  extra starts over 3 s without it, 0.27 to 0.29 with it; see "Settled run
  objects are evicted"), and the backlog lasting longer (0.36 over 15 s).
  Rows written per run under load read 8.7 against 8.2.) The verdicts compare against base
  under the same distortion, so this shows as base's figure, not as a
  regression; do not quote an absolute request count from Layer 2 as a
  deployed cost.
- **Base used to stall at the start of the one-shard scenarios.** On the
  14 December engine the shard completed only 10 to 60 runs a second for the
  first five to seven seconds, and accept p50 read 4 to 5 s. On the
  21 December engine it no longer does: `flat` completed about 600 in its
  first second.
- **Local throughput is not deployed throughput.** Locally one shard now
  completes about 600 runs a second over a few seconds and about 500 over a
  held backlog of 15 s, about two thirds of the difference the harness's
  own eviction (150 to 400 on the 14 December engine, and the
  incident's candidate 800 when healthy); deployed, about 200.
  Compare base and candidate, never a local number with a deployed one.

### What it cannot see

**Read this before trusting a Layer 2 pass.** Every Layer 2 `compare.md`
carries the same warning at its top.

- **It catches an intermittent regression only as often as it happens.**
  A scenario is run again only when its first comparison failed, so a
  candidate that goes wrong in a fraction p of runs is caught about p of the
  time per compare, whatever the re-run rule (the rule only keeps that from
  dropping). Measured 21 December 2026 with a deliberately bad candidate that,
  in about one workerd process in three, took every finished run's slot back
  8 s late (800 ms at 10x, past the lost-dispatch interval), `flat` only.
  With the backlog held (#40): in 12 compares against its base the first
  candidate run was slow in 3, and all 3 failed; the 9 others passed. 6 of
  its 18 runs were slow. A slow run read 230 completions a second under
  backlog against base's 500 (-55%), slot hold p99 1.3 s against 60 ms, 8.7
  `checkDispatch` per run against 0.37, and failed 9 checks. Pairing every
  real run with every other: each slow run failed against each base run
  (108 of 108), no healthy candidate run did (0 of 216), and no base run
  against another base run (0 of 306). Before the backlog was held (#39's
  scenarios), 12 compares caught the first candidate run slow in 2, both
  failed, and 4 of 16 runs were slow; over every combination of those runs
  in which the first candidate run was slow (420), the per-run rule failed
  all 420, where judging each side by its median-drain run failed 156
  (37%). Base triples against base triples from the same runs failed 0 of
  104. So with the held backlog the catch rate is still the rate the fault
  happens, and a slow run is told from a healthy one every time. (#39's
  patch was not kept; the candidate measured here is a recreation from its
  description, and the two rounds share no runs.)
  How often the incident's own candidate collapses
  here on the current harness has not been re-measured; on the 14 December
  engine and rules it collapsed in `flat-slow` 5 times in 5 and in `flat`
  1 in 5 (see "Calibration of the thresholds").
- **What the held backlog catches that the old window did not (#40).** A
  fault built on purpose to take seconds of backlog to show (21 December
  2026; the patch is in #42's description, not in the engine): the queue
  shard keeps every run it finishes in a list it never trims or gauges, and
  passes over it on each finish, so each costs more than the last
  (n² / 100 steps). Three full compares against `main`'s engine each way:
  with the scenarios before this change (2,400 runs, about 4 s), 3 of 3
  passed, `flat` reading 571 to 584 completions a second under backlog
  against base's 596 to 612 (-4 to -6%); with the held backlog, 3 of 3
  failed, `flat` 298 to 302 against 497 to 506 (-39 to -41%), end-to-end
  p99 5.0 to 5.2 s against 2.3 to 2.4 s, and `flat-slow` the same; each
  compare failed 11 checks across the two. `shard8` and the cloud scenarios passed: eight shards
  split the list eightfold, and `flat-cloud` offers about half the runs.
  The slow shard's re-dispatches also reached evicted runs: 13 to 17% of
  them were woken again against base's 0.3 to 0.6%, which warns.
- **`shard8` did not reproduce the deployed eight-shard regression.** There
  the incident's candidate looks like a win (drain 2.5 s against 15 s). A
  candidate that is worse on eight shards deployed can look better here.
- **Effective latency is timer lateness, not the latency model.** All
  objects share one workerd thread, and a busy shard's timers fire late:
  calls the shard makes to runs asked about 40 ms and slept about 300 ms in
  `flat` (21 December 2026; on the 14 December engine 9 ms asked and 350
  slept, and an open loop offering 800 triggers a second achieved 280).
  `flat-slow`'s 3x moves the calls to runs less than 3x (130 ms asked, 290
  slept); where it shows fully is in the calls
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
of 6. The defaults stayed at 10x and 800 a second (the offered rate has
since given way to a held backlog, #40).

- Real network behaviour: congestion, colo placement, a callee's queue
  under real load. Latency is drawn from idle-object calibration; `flat-slow`
  only scales it.
- Memory itself. Gauges count entries in the collections that note
  themselves; nothing measures isolate heap, and a collection that does not
  call `noteGauge` is not seen. The 128 MB limit is never hit locally.
- CPU time and duration charges, and anything that depends on several
  machines: locally every object shares one core.
- A backlog held longer than 15 s, or more runs than one window offers
  (about 4,200 to 12,300 a scenario): time compression stands in for longer
  runs, but not for anything that grows with run count rather than with
  time. And settled run objects are evicted sooner than deployed (see
  "Settled run objects are evicted"); the report counts any woken again.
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
| `sim:compare -- --self` | 3 of 3 passed, no warnings, no scenario run again (before the backlog was held, #40; again 3 of 3 after it, below) | under 2 min |

With the backlog held (#40), the same day: `sim:compare -- --self` passed
3 of 3, no warnings, no scenario run again, 228 s each. The largest move
base against candidate on any check that gates throughput or cost was 9%
(`shard8-cloud` completions a second overall); completions a second under
backlog moved at most 8% (`shard8`), drain time 7% (`flat-cloud`), rows
written per run 1%, requests 5%. The thresholds are 25%, 25%, 10% and 15%.
Slot hold p99 in the 10x scenarios read 48 to 214 ms against an interval of
500.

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
