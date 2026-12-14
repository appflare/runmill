# Durability harness (resilience round 2)

Process-death durability for the Runmill engine: kill `wrangler dev`
ungracefully, restart it on the same state directory, and ask whether the
engine still agrees with a model of what it was told to do.

Round 1 injected faults inside a single isolate. This round kills the isolate.
Everything here is harness code and is excluded from the normal suites: the
directory is not in `packages/runmill/tsconfig.json`'s `include` list and no
Vitest config references it, so `turbo test`, `turbo typecheck`, and
`turbo build` do not see it.

## Read this before interpreting any result

Local `wrangler dev` **persists a Durable Object alarm to disk and then never
re-schedules it after the process restarts.** `control-alarm.ts` proves this on
a plain Durable Object with no Runmill in it: the alarm row survives in
`_cf_METADATA` with the exact due time, the process is killed before the
deadline, and after a restart the alarm never fires, not on boot and not when
the object is touched by an unrelated method.

The engine drives almost all recovery from alarms, so under this harness
nothing restarts by itself. That is a property of local dev, not of the engine,
and every campaign here separates the two:

- **HARD** violations are correctness failures that no alarm would have fixed.
- **PLATFORM** violations are work that stopped only because the alarm that
  would have resumed it was destroyed by the kill.
- **SOFT** losses are missing listing rows, best effort by design.

`control-touch.ts` measures which external call revives which stuck object, so
the campaigns can drive recovery through documented entry points rather than
waiting for alarms that will never arrive.

## Layout

```
app/                        the fixture Worker under test
  tasks.ts                  tasks, queues, schedule, shared config
  worker.ts                 default entry (long retention)
  worker-retention.ts       campaign C entry (20s / 25s retention)
  wrangler.jsonc            name: runmill-durability, class: Runmill
  wrangler.retention.jsonc  same name and class, short-retention entry
lib/
  proc.ts                   start wrangler dev, SIGKILL its whole process group
  api.ts                    admin API client; failures are data, not exceptions
  model.ts                  what the driver asked for, and how sure it is
  workload.ts               phases that steer where the kill lands
  invariants.ts             convergence waiting, the sweep, and recovery levers
  state.ts                  reads the .sqlite files directly
  paths.ts                  the repository root and the scratch directory
control-alarm.ts            does the kill kill workerd; do alarms survive
control-touch.ts            which call revives which stuck object
campaign-a.ts               kill and restart convergence
campaign-c.ts               retention vacuum under restart pressure
```

The fixture app runs in open mode (`RUNMILL_ENV=dev`, no `RUNMILL_API_KEY`), so
the driver sends no credentials. State always lives in a scratch directory,
never in the repo, via `--persist-to`: `RUNMILL_DUR_DIR`, or `/tmp/runmill-dur`
without it. The tools find the repository from their own location, so they run
from any checkout.

## Running

Run one at a time. Each drives `workerd`, and two at once will fight over CPU
and produce timing artifacts that look like findings.

```bash
# From the repository root. Scratch state goes to $RUNMILL_DUR_DIR
# (default /tmp/runmill-dur), shown below as $DUR.

# Controls. Run these first; they decide how to read everything else.
bun packages/runmill/durability/control-alarm.ts     # ~2 min
bun packages/runmill/durability/control-touch.ts     # ~6 min

# A: kill and restart convergence, 5 cycles at varied kill points.
bun packages/runmill/durability/campaign-a.ts --cycles=5 --port=8830 --fresh
#   --cycles=N  --port=N  --state=DIR  --out=DIR  --seed=N  --fresh
#   Artifacts: $DUR/campaign-a/{results.json,driver.log,wrangler.log}
#   Exit code is non-zero when any HARD violation fired.

# C: retention vacuum under restart pressure.
bun packages/runmill/durability/campaign-c.ts
#   Artifacts: $DUR/campaign-c/{results.json,driver.log,w.log}
```

## Campaign A

Each cycle builds state, starts a phase's load, SIGKILLs the process group
mid-load, restarts on the same state, applies the recovery levers, and sweeps.
State accumulates across cycles on purpose, so a run created in cycle 1 is
still being checked after five kills.

Phases steer the kill: `enqueue-burst` (mid-enqueue), `batch-creation`
(mid-append and seal), `child-settlement` (parents parked on batches whose
children are still finishing), `bulk-drain` (mid-drain), `parked-waits` (runs
parked on tokens and timers).

The recovery levers are the calls a real operator could make, and each one is
the documented entry point that re-arms one role's alarm:

| Stuck thing | Lever |
| --- | --- |
| run killed mid-attempt, lease stale | `POST /api/queues/:name/resume` (re-dispatches every shard, sweeping stale leases) |
| terminal run with an undelivered duty list | `GET /api/runs/:id` (re-drives duties) |
| bulk action stopped while `acting` | `POST /api/bulk/:id/confirm`, or `POST /api/bulk/:id/kick` |
| bulk action stopped while `resolving` | `POST /api/bulk/:id/kick` |
| schedule that missed a tick | `POST /api/schedules/:id/kick` |
| batch stalled mid-creation | `POST /api/batches/:id/kick` |
| sealed batch whose members never reported | recovers on its own, no lever needed |
| run parked on a `wait.for` timer or a step retry backoff | recovers on its own, no lever needed |

The last four rows were the findings of round 2 and are now the fixes. Three
things changed, and each one closed a gap this harness is what exposed.

A queue item parked on a timed wait now records when its run expects to be
back, and the queue's dispatch sweep re-kicks anything that is more than a
minute past due. That is the whole reason a lost alarm was fatal here: the run
had no second path, and a step retry backoff was worse than a sleep because it
reports `running` with its lease already released, which put it out of reach of
the lease watchdog by construction rather than by accident.

A sealed batch whose members are all created now reconciles against their runs
on its own alarm, on a slow ladder that backs off toward five minutes. It used
to arm no alarm at all in that state, which is why `sealed=true total=800
created=800 settled=788` could sit forever with every straggler already
terminal on disk.

The two `kick` routes are the hand-operated versions of the same thing, for an
operator who is looking at a stalled object now and does not want to wait out a
backoff. Both are idempotent and take no confirmation.

Note what did **not** change: local `wrangler dev` still never re-schedules a
persisted alarm after a restart, so under this harness the recovery paths above
still need something to arm the first alarm. What changed is that the recovery
exists at all, and that the run and batch cases now have one.

## Campaign C

Uses the short-retention entry point (completed 20s, failed 25s) so the vacuum
window is something a test can stand next to. Seeds terminal runs, kills the
process four times inside the vacuum window, then checks half-vacuumed state in
both directions:

- storage gone but the index row remains, which shows up over HTTP as a listed
  run that cannot be opened;
- the index row gone but storage remains, an orphan nothing can find, which is
  why the campaign reads the SQLite files instead of trusting the API.

A late group of runs seeded after the kills must still be readable once it has
finished and before its retention is due, which is what separates "retention
works" from "everything vanished". After the vacuum, with the process alive
throughout, the same group should be gone.

Whether the early runs were pruned (`retention-pruned-early`) is **not
meaningful locally**, and the campaign says so in the finding. The kills drop
their prune alarms (see above), and touching a run does not re-arm retention
once its duty list is empty: `#reDriveDuties` returns early on a run that owes
nothing. So under local dev an early run may be pruned or not for reasons that
say nothing about the engine.

## Adding a phase or an invariant

A phase is a case in `startPhase` in `lib/workload.ts`: start work, do not
await it, and record every accepted id in the model. An invariant is a
`checks.fail` (correctness), `checks.platformLimit` (stopped by a lost alarm),
or `checks.warn` (a lost listing row) in `lib/invariants.ts`. Keep the
distinction: an invariant filed in the wrong bucket either blames the engine
for the harness or hides a real failure under noise.
