# Bench harness (resilience round 3)

Throughput and latency for the Runmill engine on a **real deployed Cloudflare
Workers environment**, driven over HTTPS from a laptop.

Round 1 injected faults inside a single isolate. Round 2 killed the isolate.
This round stops breaking things and starts measuring them, on the only
platform whose numbers are worth quoting: Cloudflare's, over the public
internet, with Durable Objects that really are single-threaded and really do
have to talk to each other over a network.

Like the durability harness, everything here is excluded from the normal
suites. The directory is not in `packages/runmill/tsconfig.json`'s `include`
list and no Vitest config references it, so `turbo test`, `turbo typecheck`,
and `turbo build` do not see it.

## Read this before interpreting any result

**Every number here includes a real round trip to Cloudflare.** The driver runs
on one machine in one place, and each trigger is an HTTPS request that has to
reach an edge, run a Worker, call one or more Durable Objects, and come back.
None of that is subtracted, because none of it is subtracted for a real caller
either.

That makes one control mandatory, and `flood.ts` runs it before anything else:
the same flood aimed at `/bench/health`, a route answered inside the Worker
that never touches a Durable Object. It is the ceiling this driver, this
machine, and this network path can produce at each concurrency level. **A
throughput figure only says something about the engine when it is well below
its control.** Without that comparison, "the engine saturated" and "the client
ran out of sockets" produce identical tables.

The second thing to hold onto: **concurrency here is the driver's, not the
queue's.** A level labelled c=128 means 128 HTTP requests in flight from the
driver. Queue concurrency is a separate setting, left at 200 on every measured
queue, and it is not what the levels are sweeping.

## Layout

```
app/                the fixture Worker, deployed as runmill-bench
  tasks.ts          tasks, queues, schedule, alerts, spill config
  worker.ts         entry point, health probe, alert sink, tree starter
  wrangler.jsonc    name: runmill-bench, class: Runmill, workers.dev only
lib/
  api.ts            HTTPS admin API client; failures are classified, not thrown
  stats.ts          percentiles, the worker pool, the open-loop generator
  harness.ts        origin, key file, artifact directory, logging
flood.ts            A: trigger throughput, unsharded against eight shards
batches.ts          B: 5,000 member fire-and-forget, 1,000 member wait tree
bulk.ts             C: selection cancel mid-flight, filter replay through the gate
readplane.ts        D: dashboard reads while a campaign runs
soak.ts             E: 20 minutes of mixed low-rate load with invariant probes
sustained.ts        F: one long flood at one level, latency over time
sweep.ts            the invariant sweep and final verdict, over HTTP
destroy.ts          empty the environment and prove it is empty
ab.ts               deployed A/B, calibration probe, sweep (see "Deployed A/B")
ab/                 its modules, unit tests, the A/B fixture and the probe Worker
```

Artifacts land in `/tmp/runmill-bench/<scenario>/`, never in the repository.
Each driver log's first line names the checkout and commit it was run from,
which the harness finds from its own location, so a run from any clone or
worktree records the code it measured. The API key is read from
`/tmp/runmill-bench-key.txt`, is never printed, and is never written into an
artifact. The origin is printed with its workers.dev subdomain masked, because
the subdomain identifies the account.

## The fixture

Two tasks carry the comparison that matters. `bench-noop` and
`bench-noop-shard` have byte-identical bodies and differ only in their queue,
one unsharded and one with eight shards. Everything that would appear in both
curves (request overhead, task body cost, index writes) is common mode, so the
gap between them is the queue object's own serialization and nothing else.

Every pacing knob is left at its shipped default: four index shards, one hour
buckets, 100 batch members created per tick, 100 bulk targets acted per tick,
eight index targets resolved per tick. The round exists to find out what the
defaults do, and tuning them would measure a configuration nobody runs.

`RUNMILL_ENV` is `production`, so the API fails closed and the whole round is
measured against the locked configuration rather than open mode.

## Running

The Worker must be deployed, the key file must exist, and `RUNMILL_BENCH_URL`
must name the deployed Worker's origin. There is no default origin.

```bash
cd "$(git rev-parse --show-toplevel)"
export RUNMILL_BENCH_URL=https://runmill-bench.<your-subdomain>.workers.dev

# Deploy (one time). The secret is generated locally and never leaves /tmp.
bunx wrangler deploy --config packages/runmill/bench/app/wrangler.jsonc
node -e 'require("fs").writeFileSync("/tmp/runmill-bench-key.txt", require("crypto").randomBytes(32).toString("base64url"))'
bunx wrangler secret put RUNMILL_API_KEY --config packages/runmill/bench/app/wrangler.jsonc < /tmp/runmill-bench-key.txt

# A: trigger flood. ~25 min for the full matrix.
bun packages/runmill/bench/flood.ts --runs=1000 --levels=8,16,32,64,128

# B: batch scale.
bun packages/runmill/bench/batches.ts --members=5000 --tree=1000

# C: bulk scale. Run readplane.ts next to it, not after it.
bun packages/runmill/bench/bulk.ts --terminal=3000 --inflight=2000 &
bun packages/runmill/bench/readplane.ts --seconds=600

# E: soak, then the verdict.
bun packages/runmill/bench/soak.ts --minutes=20 --rate=2
bun packages/runmill/bench/sweep.ts --since=6h

# F: one sustained flood at the best level from A, then the verdict again.
bun packages/runmill/bench/sustained.ts --runs=100000 --concurrency=128
bun packages/runmill/bench/sweep.ts --since=6h

# Cleanup. Leaves the Worker deployed. Follows the walk and prints the curve.
bun packages/runmill/bench/destroy.ts --since=6h
```

## Cleanup

This was a finding of round 3 and is now a fixed one. It is worth recording
what it was, because the shape of the fix is the interesting part.

`destroy.ts` calls `POST /api/environments/:name/destroy`. That route used to
delete every object it found **inside the request that called it**, against the
usual 1,000 subrequest budget, so at roughly two subrequests per run it cleared
about 450 runs and then died. It returned neither a partial summary nor a
cursor, so the response said nothing about how far it got. Clearing a round's
worth of runs meant calling it in a loop for hours and counting the runs
yourself.

The walk now runs on an object of its own and ticks on its own alarm, the way
batches and bulk actions already did. The route answers in milliseconds with a
handle, `GET` on the same path reports the phase and the counts by kind, and
`destroy.ts` follows that to the end and prints the curve. It pauses every queue
itself before it deletes anything, so the old instruction to pause them first no
longer applies.

A wide `since` is now a number of ticks rather than a number of subrequests in
one request. The default 90 days is about 8,640 bucket-shard targets, which the
walk gets through at a hundred object calls a tick; a narrower window is simply
faster. Pass one that covers your data.

If the Worker is genuinely finished with, `wrangler delete --name runmill-bench`
removes the Worker, its Durable Object namespace, and every object in it at
once, which is still the fastest way to empty it and the only way to stop paying
for the name.

`RUNMILL_BENCH_URL` sets the origin, `RUNMILL_BENCH_KEY_FILE` overrides the key
path and `RUNMILL_BENCH_OUT` the artifact directory, so the same drivers work
against any deployment, including `wrangler dev` on `http://127.0.0.1:<port>`.

## Reading the drivers

`flood.ts` drains fully between levels, so a level never inherits the previous
level's backlog. Drain is watched on `GET /api/queues` once a second, which is
cheap enough not to become part of the load, and the drain clock stops at the
**first** empty reading rather than the confirming one: the confirmation costs
another second of wall clock and belongs to the method, not the system.

Every read of the runs list pages through it: one request answers at most
1,000 rows and hands back `next` to pass as `after` (`BenchApi.runsAll`).

Latency percentiles come from index rows, not from the driver's clock. `e2e`
is `finishedAt - createdAt` as the Worker recorded them, so it excludes the
driver's own network time in both directions and describes the run rather than
the request.

`sweep.ts` refuses to judge a moving system: it waits for every queue to go
quiet and stay quiet before it checks anything, because a run that is still
executing is not a violation and calling it one would make the verdict a coin
flip on timing. `bench-slow` is exempt by name, because the bulk campaign
leaves runs parked there on purpose.

## Adding a scenario

Take an `harness("name")`, use `api` for every call so failures land in the
classified tally, put percentiles on `api.stats(label)` by passing a stable
`label`, and write both a `results.json` and a `report.md` into `h.out`. The
error classifier in `lib/api.ts` is the place to add a new platform failure
mode; unknown failures are kept verbatim rather than folded into a neighbour,
so a new one shows up as itself the first time it happens.

## Deployed A/B

A local benchmark once showed a change +50-100% faster. Deployed side by side
on Cloudflare it was 2-10x slower at completing runs under load and ~17% more
expensive per run. `ab.ts` automates the deployed comparison, because that is
the only number worth trusting. It is the third of three layers; run the two
free local ones first (`docs/verification.md`).

**Agents: never run `ab.ts run` or `ab.ts probe`, and never create or edit the
allowance file, without the user's explicit approval in the conversation.**
See AGENTS.md.

```bash
bun packages/runmill/bench/ab.ts estimate --profile=quick     # free, touches nothing
bun packages/runmill/bench/ab.ts run --profile=quick --dry-run # free: builds and verifies both bundles locally
bun packages/runmill/bench/ab.ts run --profile=quick [--base=origin/main] [--out-dir=<dir>] [--expect=<marker>]
bun packages/runmill/bench/ab.ts probe --out=<calibration.json>
bun packages/runmill/bench/ab.ts sweep [--dry-run]
bun test packages/runmill/bench/ab                             # unit tests, no network
```

`run`, `probe` and `sweep` need `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` (Workers Scripts edit, Workers subdomain read, Account
Analytics read, which the Analytics Engine SQL API needs).

### What `run` does

1. Checks out the base ref (default `origin/main`, since a local `main` can lag) as a temporary detached worktree
   under the run directory and runs `bun install` there. The candidate is the
   working tree `ab.ts` runs from, uncommitted changes included.
2. Copies `ab/app/` (the A/B fixture) into the base checkout and writes one
   wrangler config per side into the run directory, with `main` pointing into
   that side's checkout, so each side bundles its own engine.
3. Bundles both with `wrangler deploy --dry-run` and checks that every engine
   module in each bundle resolves inside its own checkout, and that the
   bundles differ when the engine source does. `--expect=<string>` adds the
   hand-run check: a string that must be in the candidate's bundle and not the
   base's.
4. Deploys `runmill-ab-<id>-base` and `runmill-ab-<id>-cand`, sets a fresh
   `RUNMILL_API_KEY` over stdin, and waits until both answer.
5. Runs each segment on both sides, alternating which goes first, by running
   `sustained.ts` or `flood.ts` unchanged against each Worker.
6. Deletes both Workers (and with them their Durable Object namespaces, which
   it confirms), removes the base checkout, and closes the allowance (the
   estimate stays spent).
7. Reads each side's cost meter and prints the comparison and a verdict per
   metric.

**Cost comes from the fixture's own meter** (`ab/app/meter.ts`), not from
Cloudflare's GraphQL analytics, which cannot price a run: a deleted
namespace's Durable Object rows are dropped, and on this account the datasets
went days without new rows (December 2026). Each side counts, as Layer 1's
meter does, rows read and written (from every SQL cursor, plus key-value
operations), Durable Object requests (every entry from outside), Worker
requests, and active time (an approximation of billed duration, labelled so,
priced but given no verdict), including work handed to `waitUntil`,
and writes them to the account's Workers Analytics Engine dataset
`runmill_ab_meter` under its Worker's name. Analytics Engine is account-level,
so the figures outlive teardown; sums are weighted by `_sample_interval`. On
local workerd (600 runs a side, December 2026) it agreed with Layer 1: the base
engine metered 5.19 requests, 8.48 rows written and 51 rows read per run
(Layer 1: 5.2, 8, 51), the throughput branch 3.19, 6.49 and 10.7 (3.2, 6,
5-15); the extra half row written is first-run schema setup.

Points arrive within about a minute, and nothing says when a run's are all in.
The report calls the meter settled only when two consecutive reads, both at
least 5 minutes after the load ended, agree (`--analytics-wait`, default 10
minutes, bounds how long it tries). Two empty reads never count as settled.
Otherwise every cost figure is labelled "meter possibly incomplete", and a
lower candidate figure is called "inconclusive", never "better": missing points
look exactly like a cheaper candidate.

| profile | segments | runs (both sides) | reserved |
| --- | --- | --- | --- |
| quick | flat 5k at c=64 base first; 8 shards 6k at c=128 candidate first | 22,000 | $0.60 |
| full | flood 1,500/level at c=16..128; flat 15k; 8 shards 30k; then 8 shards 20k and flat 5k candidate first | 164,000 | $3.79 |
| probe | four in-Cloudflare latency measurements, 300 samples each | 0 | $0.05 |

A difference under 10% on throughput (15% on latency and backlog) is called
noise unless both orderings show it in the same direction. A large difference
is called only when every segment and both orderings agree; otherwise the call
is "inconclusive". A segment that did not finish on either side (the wall
ceiling, a driver crash, no drain observed) is left out of every figure and
called "INCOMPLETE (worse)": its placeholder row would otherwise read as an
empty backlog and no stuck runs. `run` exits 1 when any verdict is worse or
any segment incomplete.

### Guards

- **Allowance.** `~/.config/runmill/cloud-allowance.json`, `{ "remainingUsd": n }`,
  created and topped up only by a human; no flag points the tool elsewhere.
  The estimate is runs x $15 per million x 1.5 + $0.10, a fixed formula, and
  a run whose estimate does not fit is refused. The estimate is deducted
  before anything is deployed and stays spent: the allowance is never
  credited back from the meter, whose points arrive late, so a figure
  read too early would hand back money that was spent. Only a run that fails
  before its first Cloudflare call gets the whole reservation back. Every
  movement is appended to `cloud-spend.jsonl` next to it.
- **Ceilings.** 200,000 runs per invocation and 90 minutes of wall time (10 for
  the probe), as constants. At the wall ceiling driving stops and teardown runs.
- **Lock.** `cloud-ab.lock` next to the allowance: one `run`, `probe` or
  `sweep` at a time. A lock whose process is gone is taken over, under a
  short-lived `cloud-ab.lock.takeover` and only if it still names the dead
  process, so of several processes taking over the same stale lock exactly
  one holds it; a live one is never broken.
- **Teardown** runs on return, on error, on SIGINT/SIGTERM/SIGHUP and on an
  uncaught exception. Only SIGKILL skips it, which is what the next two are for.
  Every wrangler call has a timeout (5 minutes, 2 for a secret or delete) and
  is killed by a signal: a deploy in flight is killed and waited for, then
  deleted. A delete counts as done only when the account's script and
  namespace lists no longer show the Worker; anything left, or a list that
  cannot be read, ends the run with a loud banner and exit code 3: run
  `ab.ts sweep`.
- **Expiry.** Each deployed Worker carries `RUNMILL_AB_EXPIRES_AT` (start + wall
  ceiling + 15 minutes) and refuses every request after it, health included;
  without one it refuses everything. The A/B fixture has no schedule, no
  alerts and no R2 bucket, so a leftover costs nothing while idle.
- **Names.** Everything is `runmill-ab-<8 chars>-(base|cand|probe)`. Deploy,
  secret and delete refuse any other name, and `sweep` deletes only names
  matching that pattern exactly.
- **Secrets.** The API key is generated into a 0600 file in the run directory,
  which must be outside the repository. The workers.dev subdomain is masked in
  every line printed or logged, wrangler's output included.

The base ref must support the fixture's small surface (`createRunmill`,
`createRunmillHandler`, `withRunmill`, `queue`, `task`) and the admin API the
drivers call. The probe writes p50/p90/p99/mean for Worker to Durable Object,
Durable Object to Durable Object (warm and fresh object), and a SQL write
followed by an outbound call, with the colo and time, to the path given by
`--out`.
