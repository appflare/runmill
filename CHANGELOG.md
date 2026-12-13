# Changelog

Changes a caller of `runmill`, `@runmill/engine`, the HTTP API or the
dashboard would notice. Internal fixes that change no answer are left out.

## Unreleased

### Breaking

- **Storage format 32.** Objects this release wakes are migrated from format 25
  to 32, and new objects are created in a lean layout of their role's own
  tables. An engine before format 32 refuses every object this one created or
  touched (`409` over HTTP), so a deploy of this release cannot be rolled back
  past. Before a deploy that crosses v26 or v30 on an object with millions of
  idempotency keys, index rows or queue items, raise `limits.cpu_ms`. See
  [Deploy: Rolling back](apps/web/content/docs/guides/deploy.mdx).
- **Running the engine locally needs `ctx.storage.kv`**, the synchronous
  key-value storage of SQLite-backed Durable Objects, which a run object keeps
  its run in. Cloudflare has it everywhere; `wrangler dev` and
  `@cloudflare/vitest-pool-workers` have it from their September 2025
  releases (wrangler 4.35, vitest-pool-workers 0.8.71). On an older local
  runtime a run fails with an `EngineError` that says to update.
- **`runs.list()` returns a page**, `{ runs, next }`, not an array. Pass `next`
  as `after` to read on; no `next` means the end. `limit` is a whole number
  from 1 to 1,000. The external client's `runs.list` and `GET /api/runs`
  (`after=`, answering `next`) page the same way.
- **Runs list newest listed first, not newest updated.** Each index row
  carries `listedAt`, the time its run first entered the listing, fixed from
  then on: within milliseconds of `createdAt` for a run that starts at once,
  and when it starts for one that was delayed or waited in a backlogged or
  paused queue. `runs.list`, the external client, `GET /api/runs`,
  `runmill runs list`, tag listings and the tag stream, `batches.get` members
  and the dashboard's runs list order by it, newest first. A run keeps its
  place as it changes, so paging reads each run once, and a run listed while
  you page arrives at the top. Its row reaches the index a moment after its
  `listedAt` is set, later if that write has to be retried, so a new listing
  from the top is what shows every run. The index no
  longer keeps a row per run ordered by its last change, which cost two rows
  written per run and one more per status change. `since` and `until` (and a
  bulk filter's `since`/`until`, `resolvedSince`/`resolvedUntil`, and an
  environment destroy's `since`) bound `listedAt`, not when a run last
  changed: a run listed before the window that finished inside it is no
  longer listed, swept or destroyed. The cursor is `{ listedAt, runId? }`
  (`RunsCursor`, was `{ updatedAt, runId? }`), and over HTTP
  `<listedAt>:<runId>` or `<listedAt>`; `GET /api/runs` answers any other
  form with a `400` that says to list again without `after`. `metrics.runs`
  counts each run in the bucket it was listed in, under its status now, and
  its duration samples are the newest listed finished runs, so a run longer
  than the range is not in them; the dashboard's metrics labels say so.
  `runmill runs list` prints `listed` and `created` columns where it printed
  `updated`. `deleteIndexRun` and `deleteTagRun` take the run's `listedAt`,
  which a lean object requires.
- **Dynamic schedules are keyed by `id`.** `schedules.create`, `get`,
  `delete` and the new calls take `{ id }`; `externalId` is now an optional
  owner label that many schedules may share. A call that passes only
  `externalId` throws an `EngineError` saying it was renamed. A schedule
  created before keeps its object: its old `externalId` is its `id`.
- **Idempotency keys are scoped to their task.** The same key on two tasks no
  longer finds the other task's run. Keys stored before the change are still
  found.
- **Reserved idempotency key prefixes.** A key that starts with `child:`,
  `sched:` or `task:` throws `ReservedIdempotencyKeyError` (exported from
  `runmill`) in the SDK, and over HTTP answers `400`. The engine's queue also
  refuses `task:` keys from any caller, so a hand-written key can no longer
  collide with another task's scoped key.
- **A handle that `trigger` returns inside a task body has no
  `publicAccessToken`.** Reading it throws; call `await handle.publicToken()`
  to mint one. Such a handle sent as JSON or returned from a step or task has
  no `publicAccessToken` key, so a handle read back from `step.do` has it
  `undefined`. A handle from outside a task still carries a plain
  `publicAccessToken`.
- **`step.do` hands the body its result as stored**, on the pass that runs
  the step as well as on replays: the SuperJSON round trip of the callback's
  value, not the value itself. A class instance comes back as plain data on
  the first pass too.
- **A `triggerAndWait` or batch in a task body is identified by what it asks
  for** (its task, payload and options, or its `idempotencyKey`), never by its
  order, and its child's id is derived from the parent. A body whose waited
  call starts a new child on three passes in a row fails the run with an
  error naming the task and the two usual causes, instead of starting children
  forever. A call that would start a duplicate child fails the run. See
  [Child runs](apps/web/content/docs/concepts/child-runs.mdx).
- **Completing a waitpoint answers whether the completion was accepted.**
  `wait.complete`, the client's `waitpoints.complete` and
  `POST /api/waitpoints/:id/complete` answer `true` (`200`) when a waiting run
  took the completion or it is stored, and `false` (`404`) only when it was
  refused: ten completions of the id are stored already, or a different one is
  being delivered to the runs waiting on it right now. A completion no waiting
  run takes is stored, up to ten per id, for 30 days. On an id no run has
  waited on, the first run to park there takes the oldest; on an id runs have
  waited on, a run takes the oldest that arrived after the run was created.
  The published version stored one completion and answered `false` (`404`) to
  a second one, and to a completion of an id whose run had already consumed
  one; both are now accepted and stored. A `true` whose delivery outlived its
  call can still be let go at the cap, and a payload identical to one being
  delivered is taken for a retry of it; an id per wait avoids both.
- **Cron expressions with a year field are refused**, and a stored one stops
  cleanly after its last run. Dynamic schedules are held to an interval floor
  (`schedules.minInterval`, one minute by default), and a cron is judged by
  its gaps on its own clock.
- **Dynamic schedule ids are checked**: at most 256 characters, no `::`, no
  control characters, not `.` or `..`, and no unpaired surrogate.
- **A schedule's payload is held to the trigger's size limit**; a larger one
  spills to R2 like a trigger payload, and one over the limit throws
  `PayloadTooLargeError` (`413` over HTTP).
- **`POST /api/schedules/:id/kick`** answers with the key it was given and the
  route's own fields, not the schedule object's whole state.
- **Run metadata comes back with its keys sorted**, on every layout.

### Added

- Dynamic schedules: `schedules.update` (and `PATCH /api/schedules/:task/:id`),
  `pause`, `resume`, `list` (by task, `externalId` or `kind`, paged with a
  cursor), tags and a concurrency key on the runs a schedule starts, and the
  matching external client calls and HTTP routes (`GET`, `PUT`, `PATCH`,
  `DELETE`, `pause`, `resume`). `DELETE` of an unknown schedule answers `404`
  in the shared error shape. `update` with `payload: undefined` keeps the
  payload. Creating a schedule again with the same recurrence keeps its next
  tick.
- `ctx.schedule` on a run a schedule started, with the schedule's key; run
  rows carry it, and `runs.list({ schedule: { task, id } })` or
  `{ scheduleKey }` filters on it. A filter that cannot match is refused.
- A `trigger` inside a task body is recorded: replay returns the same child,
  and the child's id is derived from the parent. `deduplicated` reports what
  the first call was told on every pass.
- Token completions reach every run waiting on the token id, not only the
  last one to register. Offers are idempotent and retried until the run
  answers.
- `schedule.missed` alerts carry `reason: "payload-missing"` when a schedule's
  payload copy in R2 is gone, and the alert text says so. Such a schedule
  fires nothing until it is updated with a payload.
- `batches.get` takes `runs` (default 100, at most 1,000) and reads members
  under the listing read budget.
- `createRunmill({ index: { maxQueryTargets } })` sets how many index objects
  one listing or metrics read may touch.

### Changed

- A run keeps at most 256 characters of an error's name, 8,192 of its message
  and 16,384 of its stack, and cuts longer text with a mark saying how much
  was cut. An error large enough that the run could not store it left the
  run running, with nothing stored, and ran its body again on every start.
- An idempotency key is at most 512 characters; a longer one is refused at
  trigger with an `EngineError`, as a long tag or concurrency key is. A
  waitpoint token id is at most 512 characters too: `wait.forToken` fails the
  run with an `EngineError`, `wait.createToken` and `wait.complete` throw one,
  and `POST /api/waitpoints/:id/complete` answers `400`. `payloads.threshold`
  is at most 1 MiB, the most a run's record holds of one value; a larger one
  is refused at startup. A run
  whose record storage refuses when it completes fails with an `EngineError`
  that says so, without its output, instead of staying running; a step that
  storage refuses fails with one too, not a bare `SQLITE_TOOBIG`.
- Run objects, queue shards, index shards, tag objects, token objects and
  schedules created at format 32 write fewer rows, which is what Cloudflare
  bills SQLite storage by. Measured locally per warm run: a run object 7 fewer
  (12 to 5 for a run with no steps), a queue shard 16 rows to 4 or 5 for a
  run that starts when it is triggered (a queue with room and nothing
  waiting), an index shard 5 to 2, a tag object 1 fewer per tag, a schedule 4
  to 2 per tick, and a token wait 21 to 10 on its run object, 12 to 8 on the
  token object and 3 to 2 on the token directory. A new object's schema and
  identity cost one row fewer (its identity is kept on its format row), and a
  new queue shard's 29 to 23. Objects created before keep their layout and
  their costs. Such a run is stored already started and is started by the
  trigger call itself; a run that has to wait is queued as before.
- A run object keeps its run and its steps in the object's key-value storage
  (`ctx.storage.kv`), not in SQL tables, and has no `_rm_meta` table: its
  format and its name are fields of the run record, under the key `run`. The
  start, each step and the settle are a row each, with nothing to create
  first. A cancel that comes before a run's first start is that one key too,
  holding the format, so it costs a row and its expiry alarm. A run object
  that holds anything has the `run` key, and an engine refuses one whose
  format it does not know without writing. A 5-step run writes 10 rows to its
  run object, and 17 in all warm (5 on its queue shard, 2 on its index
  shard). Completing a waitpoint and a run's status write read the waits they
  need by their keys, so they cost the same on a run of 1,000 steps as on a
  run of one.
- The retention cleanup of an index shard or tag object created at format 32
  walks its rows in update order from where it last stopped, deleting expired
  completed and canceled rows on one walk and expired failed rows on another,
  still at most 200 rows read per write. Each walk gets at least half of
  them while it has rows left, and records where it stopped whenever it has,
  so it makes progress even when the object restarts between writes. See
  [Retention](apps/web/content/docs/guides/retention.mdx).
- Run listings accept any window. One request reads at most the read budget
  of index objects, newest bucket first, and answers the rows found with a
  `next` cursor where the budget ran out. A metrics read over a window wider
  than the budget still answers `400` (`IndexWindowTooWideError`).
- A schedule more than 1,000 ticks late fires once, for the latest tick.
  Schedule leases on the hub are spread over a quarter of an hour.
- The schedule watchdog no longer reports a schedule as missed because one
  kick went unanswered: a healthy schedule that was slow to answer, and whose
  renewal was lost, was reported to the alert rule though it missed nothing.
  The hub now reports an unreachable schedule only when a second sweep in a
  row, 15 minutes later, also gets no answer and nothing came from the
  schedule in between, so one that is truly gone is reported a sweep later
  than before. Late ticks a kick finds are reported even when its answer is
  lost: the schedule hands them to the next sweep's kick. An answer that
  arrives after the hub stopped waiting is recorded if the hub object has not
  restarted in the meantime.
- `run.failed` is alerted once per run, and a schedule's "failing" and
  "payload missing" reports once per run of failures or lost payload copy.
  A schedule's report is marked sent only after the alert hub took it, and
  is sent again until the hub does: on each retry of a failing tick, and on
  each tick of a schedule whose payload copy is gone. Each report carries a
  key the hub drops repeats of, so one sent again because its answer was
  lost is not delivered twice. The hub records the key only once every
  channel took the alert, so a hub reset in the middle of sending can still
  deliver one twice, but never not at all.
- An alarm that finds storage it cannot open (after a rollback) logs, puts
  itself back a minute out and backs off to once every 15 minutes, instead of
  being dropped after Cloudflare's retries. The count lives under a key of
  the object's key-value storage that no engine version uses otherwise. A migration
  that runs out of CPU ends before it is counted, and retries every minute.
- An alarm whose handler fails through the last of Cloudflare's retries logs
  the object and the error and puts itself back, a minute out the first time
  and twice as far each time in a row, up to an hour, instead of never firing
  again. That count lives in the object's key-value storage too. An object no
  longer keeps an alarm storage reports at a time already past, which may
  never fire.
- A queued run canceled through `runs.cancel` is settled as canceled, so its
  parent and batch hear of it.
- The dashboard's runs page polls only the first page of the list, not every
  row it has loaded, and reads on past it when more runs changed than it
  holds; rows on screen below the first page are refreshed one by one while
  unfinished. The header counts rows loaded. It reads older runs on demand when a window holds
  more than one request's read budget, and says so when that read fails. Its
  schedules page lists, filters, pauses, resumes and deletes dynamic
  schedules.
