import { LANE_OF, LANE_TRIGGERS, RESUMABLE } from "./lanes";
import type { Migration, FormatMeta } from "../storage/format";
import { RUN_INFO_KEYS } from "./run-store";
import { LANE_CHECK_MS } from "./admission";

/**
 * Durable Object storage migrations. The engine creates `_rm_meta` separately
 * because that table records the current migration version.
 */
export const DO_MIGRATIONS: Migration<SqlStorage>[] = [
  {
    to: 1,
    describe: "initial run + memo schema",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          output TEXT,
          error TEXT,
          run_attempts INTEGER NOT NULL DEFAULT 0,
          run_format INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS queue_item (
          run_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          payload TEXT,
          score INTEGER NOT NULL,
          state TEXT NOT NULL,
          started INTEGER NOT NULL DEFAULT 0,
          parent TEXT,
          leased_at INTEGER,
          enqueued_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS idem (
          key TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS index_run (
          run_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL,
          queue TEXT,
          error_name TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS logs (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          pass INTEGER NOT NULL,
          level TEXT NOT NULL,
          message TEXT NOT NULL,
          data TEXT,
          at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS memo (
          key TEXT PRIMARY KEY,
          id TEXT NOT NULL,
          kind TEXT NOT NULL,
          seq INTEGER NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL,
          result TEXT,
          error TEXT,
          resume_at INTEGER,
          token_id TEXT,
          aborted INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 2,
    describe: "tags on runs and queue items",
    up: (sql) => {
      sql.exec(`ALTER TABLE run ADD COLUMN tags TEXT`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN tags TEXT`);
    },
  },
  {
    to: 3,
    describe: "persisted run streams",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS stream_chunk (
          stream TEXT NOT NULL,
          idx INTEGER NOT NULL,
          data TEXT NOT NULL,
          at INTEGER NOT NULL,
          PRIMARY KEY (stream, idx)
        )`);
    },
  },
  {
    to: 4,
    describe: "alert throttle groups and delivery activity",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS alert_group (
          key TEXT PRIMARY KEY,
          rule_idx INTEGER NOT NULL,
          window_start INTEGER NOT NULL,
          suppressed INTEGER NOT NULL,
          last_event TEXT NOT NULL,
          digest_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS alert_activity (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          event_type TEXT NOT NULL,
          channel TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT
        )`);
    },
  },
  {
    to: 5,
    describe: "replay source on queue items",
    up: (sql) => {
      sql.exec(`ALTER TABLE queue_item ADD COLUMN replay_of TEXT`);
    },
  },
  {
    to: 6,
    describe: "concurrency key on queue items",
    up: (sql) => {
      sql.exec(`ALTER TABLE queue_item ADD COLUMN concurrency_key TEXT`);
    },
  },
  {
    to: 7,
    describe: "alert acknowledgement, delivery outbox, and schedule registry",
    up: (sql) => {
      sql.exec(`ALTER TABLE alert_group ADD COLUMN acked INTEGER DEFAULT 0`);
      sql.exec(`ALTER TABLE alert_group ADD COLUMN snoozed_until INTEGER`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS alert_outbox (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          due_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL,
          channel TEXT NOT NULL,
          delivery TEXT NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS schedule_registry (
          key TEXT PRIMARY KEY,
          task_id TEXT,
          next_tick INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 8,
    describe: "buffered waitpoint completions on token directories",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS token_result (
          key TEXT PRIMARY KEY,
          result TEXT NOT NULL,
          completed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 9,
    describe: "run lifecycle timestamps, attempt records, spans, and children",
    up: (sql) => {
      sql.exec(`ALTER TABLE run ADD COLUMN dequeued_at INTEGER`);
      sql.exec(`ALTER TABLE run ADD COLUMN started_at INTEGER`);
      sql.exec(`ALTER TABLE run ADD COLUMN finished_at INTEGER`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_attempt (
          attempt INTEGER PRIMARY KEY,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          error TEXT
        )`);
      // Timings live beside the memo instead of inside it: the memo holds one
      // row per operation and would lose every execution but the last, while a
      // waterfall needs each retry. `memo_key` plus `execution` is unique, so a
      // step retried three times keeps three rows and a wait keeps one across
      // the passes that park and resume it. The executor reports boundaries
      // through a synchronous hook, so nothing here adds an await to a pass.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_span (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          memo_key TEXT NOT NULL,
          name TEXT NOT NULL,
          execution INTEGER NOT NULL,
          attempt INTEGER NOT NULL,
          pass INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          status TEXT NOT NULL,
          error TEXT,
          child_run_id TEXT,
          resume_at INTEGER,
          token_id TEXT
        )`);
      sql.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS run_span_memo ON run_span (memo_key, execution)`
      );
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_child (
          run_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          waited INTEGER NOT NULL DEFAULT 0
        )`);
    },
  },
  {
    to: 10,
    describe: "index row duration stamps and queue depth samples",
    up: (sql) => {
      // Index and tag objects share this table. The stamps let the metrics
      // plane compute per-task durations without opening one run object per
      // row. Rows written before v10 keep NULLs and drop out of percentiles.
      sql.exec(`ALTER TABLE index_run ADD COLUMN started_at INTEGER`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN finished_at INTEGER`);
      // Ring buffer of queue depth readings, one row per sample bucket. The
      // queue trims it to the newest QUEUE_DEPTH_SAMPLES rows on every write,
      // so the table never grows past that.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS queue_depth (
          at INTEGER PRIMARY KEY,
          pending INTEGER NOT NULL,
          executing INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 11,
    describe: "index row parentage, lane, and schedule origin",
    up: (sql) => {
      // Index and tag objects share this table, as they do for the v10 stamps.
      // These three answer the runs list's root-only, concurrency key, and
      // schedule filters without opening a run object per row. Rows written
      // before v11 keep NULLs, so they never match those filters.
      sql.exec(`ALTER TABLE index_run ADD COLUMN parent_run_id TEXT`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN concurrency_key TEXT`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN schedule_key TEXT`);
      // A queue item carries the run that triggered it and that run's root
      // down to the run object, which stamps both as metadata at start. The
      // root travels with the item because a run cannot read its parent's
      // root without a sub-request.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN parent_run_id TEXT`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN root_run_id TEXT`);
    },
  },
  {
    to: 12,
    describe: "index row tags and attempt count",
    up: (sql) => {
      // Index and tag objects share this table, as they do for the v10 and v11
      // columns. `tags` holds the run's tag list as a JSON array, so the runs
      // list can show a chip per tag without opening one run object per row.
      // `attempts` holds the number of task body attempts the run has opened.
      // Rows written before v12 keep NULLs and show nothing.
      sql.exec(`ALTER TABLE index_run ADD COLUMN tags TEXT`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN attempts INTEGER`);
    },
  },
  {
    to: 13,
    describe: "waitpoint token directory",
    up: (sql) => {
      // 1. One row per waitpoint token that is still open in the environment,
      //    on the one object with the `tokendir` role. `state` is either
      //    `outstanding` (nothing has completed it yet) or `buffered` (a
      //    completion arrived before any run parked on the id, and the token
      //    object is holding it). Rows are written best effort off the
      //    correctness path, so the listing can lag but nothing depends on it.
      //    `run_id` and `task_id` stay NULL for a token minted outside a run
      //    that no run has parked on yet.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS token_directory (
          token_id TEXT PRIMARY KEY,
          run_id TEXT,
          task_id TEXT,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          timeout_at INTEGER,
          updated_at INTEGER NOT NULL
        )`);
      // 2. Listings come back newest first and the row cap drops the oldest,
      //    so both orderings read this index instead of sorting the table.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS token_directory_created ON token_directory (created_at)`
      );
    },
  },
  {
    to: 14,
    describe: "batch grouping on queue items and index rows",
    up: (sql) => {
      // A batch trigger mints one id and stamps it on every member. The queue
      // item carries it down to the run object, the way v11 carries parentage,
      // because the run cannot ask the batch call what it was part of.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN batch_id TEXT`);
      // Index and tag objects share this table. `batch_key` answers the runs
      // list's batch filter and is what the batch listing groups by. Rows
      // written before v14 keep NULL, so they belong to no batch.
      sql.exec(`ALTER TABLE index_run ADD COLUMN batch_key TEXT`);
    },
  },
  {
    to: 15,
    describe: "batch objects, their members, and batch-settled queue items",
    up: (sql) => {
      // 1. One row per batch, on the one object with the `batch` role. The
      //    caller streams members in, seals the batch with its final total,
      //    and the counters below decide when every member has settled. A
      //    batch with no waiting parent leaves `parent_token` NULL and simply
      //    records outcomes; one with a parent completes a single waitpoint on
      //    it, which is what makes the parent wake once for the whole batch.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS batch_meta (
          batch_id TEXT PRIMARY KEY,
          parent_run_id TEXT,
          parent_env TEXT,
          parent_token TEXT,
          root_run_id TEXT,
          sealed INTEGER NOT NULL DEFAULT 0,
          total INTEGER,
          appended INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL DEFAULT 0,
          settled INTEGER NOT NULL DEFAULT 0,
          succeeded INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          canceled INTEGER NOT NULL DEFAULT 0,
          canceling INTEGER NOT NULL DEFAULT 0,
          notified INTEGER NOT NULL DEFAULT 0,
          notify_attempts INTEGER NOT NULL DEFAULT 0,
          cancel_sweeps INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          settled_at INTEGER
        )`);
      // 2. One row per member, keyed by its position in the batch. The ordinal
      //    is the primary key, so an append that is retried after a Durable
      //    Object reset writes the same rows again instead of duplicating
      //    them. A member payload is bounded like a trigger payload, because
      //    the child run stores it as its own.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS batch_member (
          ordinal INTEGER PRIMARY KEY,
          task_id TEXT NOT NULL,
          payload TEXT NOT NULL,
          options TEXT,
          state TEXT NOT NULL,
          run_id TEXT,
          ok INTEGER,
          output TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      // 3. The create loop marches through pending members in ordinal order,
      //    and a settling child is found by its run id, so both reads hit an
      //    index instead of scanning a table that has no size limit.
      sql.exec(`CREATE INDEX IF NOT EXISTS batch_member_state ON batch_member (state, ordinal)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS batch_member_run ON batch_member (run_id)`);
      // 4. A member of a batch object settles against that object rather than
      //    against the run that made the call: one counter bump per child
      //    instead of one parent replay per child. The flag travels down on
      //    the queue item the way parentage and the batch id do, because the
      //    child cannot ask the call what kind of batch it belonged to. Items
      //    written before v15 keep NULL and settle against their parent, which
      //    is what every batch before this version did.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN batch_settle INTEGER`);
    },
  },
  {
    to: 16,
    describe: "bulk actions, their members, and the bulk directory",
    up: (sql) => {
      // 1. One row per bulk action, on the one object with the `bulk` role. A
      //    selection action arrives with its members and opens in `acting`; a
      //    filter action stores the filter, resolves its members from the
      //    index, and stops at `awaiting-confirmation` holding the matched
      //    total until a human confirms it. The resolve cursor is where the
      //    next tick picks up: a bucket, a shard inside it, and the last run id
      //    read from that target. The acting phase needs no cursor of its own,
      //    because a member's state is one, and the drain always takes the
      //    lowest ordinal that is still `pending`.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS bulk_meta (
          bulk_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          name TEXT,
          source TEXT NOT NULL,
          filter TEXT,
          status TEXT NOT NULL,
          matched INTEGER NOT NULL DEFAULT 0,
          done INTEGER NOT NULL DEFAULT 0,
          skipped INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          resolve_since INTEGER,
          resolve_until INTEGER,
          resolve_bucket INTEGER,
          resolve_shard INTEGER,
          resolve_cursor TEXT,
          aborting INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER
        )`);
      // 2. One row per target, keyed by its position in the action. Ordinals
      //    are assigned as targets arrive and never move, so a page read once
      //    reads the same members forever and a drain resumed after a reset
      //    picks up where it stopped.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS bulk_member (
          ordinal INTEGER PRIMARY KEY,
          run_id TEXT NOT NULL,
          task_id TEXT,
          state TEXT NOT NULL,
          outcome TEXT,
          reason TEXT,
          error TEXT,
          created_run_id TEXT,
          updated_at INTEGER NOT NULL
        )`);
      // 3. A run belongs to an action once. The unique index is what
      //    deduplicates a selection that names the same id twice and a resolve
      //    that meets the same run in two index buckets, so `matched` counts
      //    distinct runs and the same run is never acted on twice.
      sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS bulk_member_run ON bulk_member (run_id)`);
      // 4. The drain reads the lowest pending ordinals on every tick, so that
      //    read hits an index rather than scanning a table with no size limit.
      sql.exec(`CREATE INDEX IF NOT EXISTS bulk_member_state ON bulk_member (state, ordinal)`);
      // 5. One row per action in the environment, on the one object with the
      //    `bulkdir` role. Written best effort off the acting path, the way the
      //    waitpoint directory is: a directory that is down costs a listing row
      //    and never an outcome. Listings never touch member data, so a
      //    listing costs one read of this table whatever the actions hold.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS bulk_directory (
          bulk_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          name TEXT,
          status TEXT NOT NULL,
          matched INTEGER NOT NULL DEFAULT 0,
          done INTEGER NOT NULL DEFAULT 0,
          skipped INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      // 6. Listings come back newest first and the row cap drops the oldest,
      //    so both orderings read this index instead of sorting the table.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS bulk_directory_created ON bulk_directory (created_at)`
      );
    },
  },
  {
    to: 17,
    describe: "the batch directory",
    up: (sql) => {
      // 1. One row per batch in the environment, on the one object with the
      //    `batchdir` role. It mirrors `bulk_directory`: written best effort off
      //    the correctness path, so a directory that is down costs a listing row
      //    and never a member run. Listings never touch member data, so listing
      //    a thousand batches costs one read of this table whatever the batches
      //    hold.
      //
      //    The row outlives the batch object. A settled batch is pruned on the
      //    `retention.completedRuns` period the way a terminal run is, and this
      //    row is the audit trail it leaves: `status`, the counters, and the
      //    stamps stay readable after the members are gone.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS batch_directory (
          batch_id TEXT PRIMARY KEY,
          parent_run_id TEXT,
          status TEXT NOT NULL,
          total INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL DEFAULT 0,
          settled INTEGER NOT NULL DEFAULT 0,
          succeeded INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          canceled INTEGER NOT NULL DEFAULT 0,
          tasks TEXT,
          more_tasks INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          settled_at INTEGER
        )`);
      // 2. Listings come back newest first and the row cap drops the oldest, so
      //    both orderings read this index instead of sorting the table.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS batch_directory_created ON batch_directory (created_at)`
      );
    },
  },
  {
    to: 18,
    describe: "per-member batch create attempts",
    up: (sql) => {
      // A member's enqueue can fail with the enqueue having landed: the call is
      // idempotent per run id, so the drain retries it rather than declaring
      // the member dead on the first throw. That retry needs a budget, and the
      // budget has to survive an object reset the way the member row does, so
      // it lives on the member instead of in memory. Rows written before v18
      // start at zero, which is what a member that has never been tried holds.
      sql.exec(`ALTER TABLE batch_member ADD COLUMN create_attempts INTEGER NOT NULL DEFAULT 0`);
    },
  },
  {
    to: 19,
    describe: "parked resume times and the batch reconcile cursor",
    up: (sql) => {
      // 1. When a run suspends on a timed wait, it parks its queue item and
      //    relies on its own alarm to come back. Every other state on the item
      //    has a sweep behind it: `pending` has admission, `executing` has the
      //    lease watchdog. `parked` had nothing, so an alarm lost to a local
      //    restart or a platform hiccup stranded the run with no second path.
      //    Recording the moment the run expects to resume is what makes the
      //    queue able to notice, the way `next_tick` is what lets the alert hub
      //    notice a schedule that missed its own tick.
      //
      //    A wait with no deadline (a token with no timeout) records NULL and
      //    stays out of the sweep on purpose: nothing is overdue about it, and
      //    its recovery is the completion delivery path, not a timer. Items
      //    written before v19 keep NULL too, which puts an already parked run
      //    in the same position it was in before the column existed.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN resume_at INTEGER`);
      // 2. The sweep asks for parked items that are past due, and it runs on
      //    every dispatch. Without an index that is a full scan of a table with
      //    no size limit, so a queue holding thousands of legitimately parked
      //    runs would pay for all of them on every tick. With it, a dispatch
      //    that finds nothing overdue reads the front of the index and stops.
      //    This is the first index on `queue_item`; the state-only reads that
      //    predate it are unchanged, though they can use it as a prefix.
      sql.exec(`CREATE INDEX IF NOT EXISTS queue_item_parked ON queue_item (state, resume_at)`);
      // 3. A sealed batch whose members are all created arms no alarm today: it
      //    waits to be told, once per child, that a child finished. If those
      //    notifications die, the batch and the parent waiting on it stop
      //    forever with the work already done. The reconcile pass fixes that by
      //    asking the member runs directly, and it needs two pieces of state
      //    that outlive an object reset the way `create_attempts` does.
      //
      //    `reconcile_attempts` is the backoff position, so a batch that keeps
      //    finding nothing slows from seconds to minutes instead of polling its
      //    members forever. It resets whenever a pass settles something, which
      //    is also what gives the parent notify a fresh budget.
      sql.exec(`ALTER TABLE batch_meta ADD COLUMN reconcile_attempts INTEGER NOT NULL DEFAULT 0`);
      //    `reconcile_cursor` is the ordinal the next pass starts from. A pass
      //    reads a bounded slice, so a batch with more outstanding members than
      //    one slice holds would otherwise re-read the same head forever and
      //    never reach the rest. The cursor wraps to zero at the end of a
      //    sweep. Rows written before v19 start at zero, which is the start.
      sql.exec(`ALTER TABLE batch_meta ADD COLUMN reconcile_cursor INTEGER NOT NULL DEFAULT 0`);
    },
  },
  {
    to: 20,
    describe: "dispatch acknowledgement, bulk member detail, and the environment destroyer",
    up: (sql) => {
      // 1. A queue leases an item and then starts its run without awaiting the
      //    call, because awaiting it from the queue would block the release and
      //    finish callbacks that same call makes and the two objects would
      //    deadlock. The cost is that a dispatch which never arrives is
      //    invisible: the lease says this queue tried, never that the run
      //    began, so a lost dispatch looks exactly like a run quietly working
      //    and only the full lease timeout could tell them apart.
      //
      //    This column is the missing half. It is set once the queue has
      //    evidence the run object exists, which a run gives for free whenever
      //    it parks or asks for its slot back, and otherwise by a single read
      //    the queue makes after a short interval. An unacknowledged lease past
      //    that interval is a lost dispatch with near certainty, and starting
      //    the run again is the whole repair.
      //
      //    Items written before v20 start at zero, which costs each one that is
      //    still executing at the upgrade a single read and nothing after that.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN dispatch_ack INTEGER NOT NULL DEFAULT 0`);
      // 2. The scan asks for executing items that are unacknowledged and past
      //    due, ordered oldest first, and it runs on every dispatch. Without an
      //    index that is a scan of every executing item on the shard on every
      //    pass. With it, a queue whose dispatches are all landing reads the
      //    front of the index, finds nothing, and makes no calls at all, which
      //    is the property that keeps the healthy path free.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_item_unacked ON queue_item (state, dispatch_ack, leased_at)`
      );
      // 3. A bulk cancel now plants a cancellation record on a target that has
      //    no object yet, instead of recording it as a run it could not find.
      //    Those targets are done: the record is committed and the dispatch
      //    cannot miss it. They are not done in the same way as a run that was
      //    stopped mid-flight, though, because the run still reads as pending
      //    until its queue reaches it, and an operator looking at the action
      //    deserves to be told which kind of done they have. `reason` cannot
      //    carry it: that column says why a member was skipped, and these
      //    members were not skipped.
      //
      //    Members written before v20 leave it NULL, which is what every member
      //    that is not a cancel-before-start holds anyway.
      sql.exec(`ALTER TABLE bulk_member ADD COLUMN detail TEXT`);
      // 4. Retiring an environment is a walk over every object it owns, and
      //    that walk does not fit in one request. Done inline it cleared about
      //    450 runs before the subrequest ceiling stopped it, and returned an
      //    error rather than a summary, so the caller could not even tell how
      //    far it got. These two tables move the walk onto an object that ticks
      //    on its own alarm, which is what batches and bulk actions already do
      //    with work whose size nobody should hold a request open for.
      //
      //    One row, pinned to id 1: the object is the walk, so a second row
      //    would mean two walks in one place. A destroy that arrives while one
      //    is running joins it instead, and that check is a read of this row.
      //
      //    The counters are kept rather than derived because the objects they
      //    count are gone by the time anyone reads them. A cursor of bucket,
      //    shard, and run id is what lets the run walk resume mid-bucket after
      //    a reset, and the phase is what orders everything else.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS destroy_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          destroy_id TEXT NOT NULL,
          status TEXT NOT NULL,
          phase TEXT NOT NULL,
          since_ms INTEGER NOT NULL,
          until_ms INTEGER NOT NULL,
          first_bucket INTEGER NOT NULL,
          last_bucket INTEGER NOT NULL,
          cursor_bucket INTEGER NOT NULL,
          cursor_shard INTEGER NOT NULL,
          cursor_run TEXT,
          matched INTEGER NOT NULL DEFAULT 0,
          runs INTEGER NOT NULL DEFAULT 0,
          queues INTEGER NOT NULL DEFAULT 0,
          schedules INTEGER NOT NULL DEFAULT 0,
          tags INTEGER NOT NULL DEFAULT 0,
          tokens INTEGER NOT NULL DEFAULT 0,
          index_buckets INTEGER NOT NULL DEFAULT 0,
          batches INTEGER NOT NULL DEFAULT 0,
          bulks INTEGER NOT NULL DEFAULT 0,
          ticks INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER
        )`);
      // 5. The work list. Queues and schedules are known when the walk starts;
      //    tags and waitpoint tokens are discovered from the runs themselves
      //    and only the run knows about them, so they have to be written down
      //    as they are found or they are lost when the run's storage goes.
      //
      //    The primary key is what deduplicates: ten thousand runs carrying the
      //    same tag record it once, and a token two runs waited on is wiped
      //    once. `done` is what makes a tick resumable, because a tick that
      //    wipes half a list and then ends must not start that list again.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS destroy_target (
          kind TEXT NOT NULL,
          key TEXT NOT NULL,
          done INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (kind, key)
        )`);
      // 6. Every drain reads "the next few targets of this kind that are not
      //    done", so that is the index. Without it a list of a hundred thousand
      //    tags is re-scanned from the top on every tick.
      sql.exec(`CREATE INDEX IF NOT EXISTS destroy_target_todo ON destroy_target (kind, done)`);
    },
  },
  {
    to: 21,
    describe: "app-hosted passes: run sessions and the app registry",
    up: (sql) => {
      // 1. A task whose code lives in an app rather than in this Worker runs
      //    each pass over HTTP. The session row is the engine's record of that
      //    invocation: when it was dispatched, when the app answered, when it
      //    was last heard from, and how it ended. The pass number is the key,
      //    because a run has at most one session per pass and the ticket the
      //    app presents is bound to it. A row in `dispatching` or `attached`
      //    whose `last_seen_at` falls past the grace is a lost session, which
      //    is what the run's alarm looks for.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_session (
          pass INTEGER PRIMARY KEY,
          attempt INTEGER NOT NULL,
          ticket TEXT NOT NULL,
          app TEXT NOT NULL,
          app_url TEXT NOT NULL,
          deployment_id TEXT,
          region TEXT,
          state TEXT NOT NULL,
          dispatched_at INTEGER NOT NULL,
          attached_at INTEGER,
          last_seen_at INTEGER NOT NULL,
          ended_at INTEGER,
          error TEXT
        )`);
      // 2. The environment's app registry, on its own hub object. One row per
      //    app: where its route is, which deployment last registered it, and
      //    the manifest it sent. The manifest is stored whole because it is
      //    small and the registry's only reader walks it to find a task; the
      //    bypass secret sits in its own column so a listing can leave it out.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS app_registry (
          name TEXT PRIMARY KEY,
          url TEXT NOT NULL,
          deployment_id TEXT,
          branch TEXT,
          sdk TEXT,
          manifest TEXT NOT NULL,
          bypass TEXT,
          registered_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 22,
    describe: "connected runners: the pool and the instance on a session",
    up: (sql) => {
      // 1. A runner that dials in rather than being called at a URL. The pool
      //    object keeps one row per connected instance: what it serves and
      //    how many passes it takes at once. The socket itself is the sign of
      //    life; a row whose socket is gone is dropped on the next look.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS pool_instance (
          instance TEXT PRIMARY KEY,
          app TEXT NOT NULL,
          capacity INTEGER NOT NULL,
          tasks TEXT NOT NULL,
          sdk TEXT,
          connected_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        )`);
      // 2. Which instance holds which run's pass. Capacity is the count of
      //    these per instance, so it survives the pool object hibernating.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS pool_assignment (
          run_id TEXT PRIMARY KEY,
          instance TEXT NOT NULL,
          pass INTEGER NOT NULL,
          assigned_at INTEGER NOT NULL
        )`);
      // 3. Passes no instance had room for, oldest first. Freed capacity or
      //    a new runner takes from here.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS pool_waiting (
          run_id TEXT PRIMARY KEY,
          pass INTEGER NOT NULL,
          ticket TEXT NOT NULL,
          task_id TEXT NOT NULL,
          queued_at INTEGER NOT NULL
        )`);
      // 4. The runner instance a pass went to, on the run's session row.
      sql.exec(`ALTER TABLE run_session ADD COLUMN instance TEXT`);
    },
  },
  {
    to: 23,
    describe: "code versions per pass and replay drift findings",
    up: (sql) => {
      // 1. Which deployed code each pass ran on. Runs are not pinned to the
      //    code they started with, so a run that lives across deploys runs on
      //    several versions, and an operator asking "what code did this run
      //    on" needs the whole answer. A row per pass would grow with every
      //    wait a long poll loop takes, so a row is written only where the
      //    version changes: `pass` is the first pass that ran on it, and it
      //    holds until the next row. That keeps the table as long as the
      //    number of deploys the run lived through, which is short.
      //
      //    `version` NULL is a pass that reported no version: a Worker without
      //    the version metadata binding, or an app with no deployment id.
      //    Writing it down rather than skipping it is what keeps "the version
      //    of the latest pass" honest when the binding goes away, and what
      //    lets the first row say whether the first pass was known.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_version (
          pass INTEGER PRIMARY KEY,
          version TEXT,
          tag TEXT,
          source TEXT,
          app TEXT,
          at INTEGER NOT NULL
        )`);
      //    A run that already took passes before this rung has no record of
      //    what they ran on, and its first recorded row would otherwise claim
      //    to be the version it started on. One unknown row from pass 1 says
      //    what is true instead: the early passes are not known. `pass_count`
      //    exists exactly when a run object has opened a pass, so every other
      //    object (and a run still waiting for its first pass) gets nothing.
      sql.exec(`
        INSERT OR IGNORE INTO run_version (pass, version, tag, source, app, at)
          SELECT 1, NULL, NULL, NULL, NULL, COALESCE(run.started_at, run.created_at)
            FROM run
           WHERE EXISTS (SELECT 1 FROM _rm_meta WHERE key = 'pass_count')`);
      // 2. What drift a replay pass observed: the task's code changing shape
      //    under a run that was already in flight. A finding is recorded once,
      //    on the pass that first saw it, with the version that pass ran on
      //    and the version in effect before the run's latest version change
      //    up to that pass, so a deploy reads as the cause even when the
      //    finding surfaced a few passes after it, and identical versions
      //    (a run that had seen one version) read as code that is not
      //    deterministic. Later passes that see the same finding again only
      //    move `last_pass`. The engine stops adding findings past a small cap,
      //    so a run whose code keeps changing cannot grow this without bound.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_drift (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          step_ids TEXT NOT NULL,
          count INTEGER NOT NULL,
          pass INTEGER NOT NULL,
          last_pass INTEGER NOT NULL,
          version TEXT,
          previous_version TEXT,
          at INTEGER NOT NULL
        )`);
      // 3. Carried on the index row so the runs list can mark and filter
      //    drifted runs, and filter by the code a run last ran on, without
      //    opening one run object per row. Rows written before v23 hold NULL
      //    in both and drop out of either filter, which for `drifted` is also
      //    the truth: no engine before this one recorded drift.
      sql.exec(`ALTER TABLE index_run ADD COLUMN drifted INTEGER`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN code_version TEXT`);
    },
  },
  {
    to: 24,
    describe: "the code version tag, pending-version recovery, the queue directory and memo body attempts",
    up: (sql) => {
      // 1. The tag a Worker deploy set with `--tag`, next to the version id
      //    the row already carries, so the runs list can name a run's code the
      //    way people named it. Filtering stays on the id. Rows written before
      //    v24 hold NULL and show the id alone.
      sql.exec(`ALTER TABLE index_run ADD COLUMN code_tag TEXT`);
      // 2. A parked queue item whose run is waiting for its task to be
      //    deployed again rather than for a time or a token. The shard checks
      //    for the tasks of these items on a ladder of its own, when it starts
      //    on code that registers the task, and when an app that serves the
      //    task registers. The index serves the check's distinct task ids and
      //    the lookup a park makes to tell whether its task is newly marked.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN pending_version INTEGER`);
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_item_pending_version ON queue_item (task_id)
           WHERE pending_version = 1`
      );
      // 3. What a run last told its queue about its own passes, carried on
      //    the item when the run parks, so a pre-deploy check can count the
      //    runs in flight by the code they last ran on without opening one
      //    run object per item: the version id and tag of the latest pass,
      //    whether the run has recorded drift, and when it parked. All NULL on
      //    an item that has not parked since v24, which the check reports as
      //    an unknown version.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN code_version TEXT`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN code_tag TEXT`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN drifted INTEGER`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN parked_at INTEGER`);
      // 4. The environment's queue directory: every queue shard that has
      //    admitted work, so a reader can reach a queue that configuration no
      //    longer names. A shard adds itself once, on the dispatch that
      //    follows its first item, retrying until the add lands.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS queue_dir (
          shard_key TEXT PRIMARY KEY,
          added_at INTEGER NOT NULL
        )`);
      // 5. The body attempt each memo entry was created on. A body retry may
      //    take another path than the attempt before it, so drift compares
      //    only entries of the attempt that is running. Entries written
      //    before v24 hold NULL, which reads as the first attempt.
      sql.exec(`ALTER TABLE memo ADD COLUMN body_attempt INTEGER`);
    },
  },
  {
    to: 25,
    describe: "rate tokens of runs put back in line for a returning task",
    up: (sql) => {
      // A dispatch that finds the run's task missing runs no task code, so it
      // must not cost the queue a rate token, and the run must pay one when
      // its task is back and it really starts.
      //
      // `token_at` is when the item's current dispatch spent a token, set by
      // an admission that spent one and cleared by the park that follows. A
      // park as `pending-version` takes that entry back out of the window.
      //
      // `metered` marks an item that parked as `pending-version` and has not
      // run a pass since. Its next admission from the line spends a token
      // like a first start. The index serves the read that tells whether any
      // run of a task this shard put back in line has still to prove the
      // task is served.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN token_at INTEGER`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN metered INTEGER`);
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_item_metered ON queue_item (task_id)
           WHERE metered = 1`
      );
    },
  },
  {
    to: 26,
    describe: "indexes for bounded index cleanup, schedule listings, idempotency lookups and expiry, and lane admission",
    up: (sql) => {
      // Indexes only: no table changes and no data rewritten. On an object
      // that already holds rows each statement builds its index in one pass
      // over the table, once, on the first wake after the deploy.
      //
      // 1. Index and tag objects. Listings, tag listings and the metrics
      //    sample read newest first inside an `updated_at` window, which
      //    without this index was a full scan and a sort on every read.
      sql.exec(`CREATE INDEX IF NOT EXISTS index_run_updated ON index_run (updated_at)`);
      // 2. The retention cleanup of index and tag rows, which used to scan
      //    the whole table on every write. Only finished rows can expire, so
      //    only they are indexed, and a run's live upserts never touch it.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS index_run_expiry ON index_run (status, updated_at)
           WHERE status IN ('completed', 'canceled', 'failed')`
      );
      //    And the runs of one schedule, newest first, which through the
      //    time index alone read every newer row of every other run. Only
      //    rows a schedule started are indexed, so a run without one never
      //    writes to it.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS index_run_schedule ON index_run (schedule_key, updated_at)
           WHERE schedule_key IS NOT NULL`
      );
      // 3. Queue shards. The key a run was admitted under, looked up by run
      //    id when the run is dispatched and when a run that produced no
      //    result frees its key.
      sql.exec(`CREATE INDEX IF NOT EXISTS idem_run ON idem (run_id)`);
      // 4. Expired keys, deleted a bounded batch at a time.
      sql.exec(`CREATE INDEX IF NOT EXISTS idem_expiry ON idem (expires_at)`);
      // 5. Items waiting for admission, by lane and in admission order:
      //    admission reads the head of each lane with room instead of every
      //    due item, and the next wake reads one entry per lane. Equal scores
      //    keep the order admission always gave them, which came from the
      //    index it used to read through: an item never dispatched first,
      //    then by lease time, then in the order the items arrived.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_item_lane
           ON queue_item (concurrency_key, score, dispatch_ack, leased_at)
           WHERE state = 'pending'`
      );
      // 6. The waiting items that spend no rate token (an item whose run has
      //    run a pass and is not metered), in the same order, so a queue whose
      //    rate budget is spent finds them without reading the fresh items in
      //    front of them.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_item_resumable
           ON queue_item (concurrency_key, score, dispatch_ack, leased_at)
           WHERE state = 'pending' AND started = 1 AND metered IS NULL`
      );
      // 7. The waiting items by score alone, so "is anything due" and "when
      //    is the next one due" are a seek each however many lanes hold
      //    items. Without it both questions read an entry or more per lane.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_item_due ON queue_item (score)
           WHERE state = 'pending'`
      );
    },
  },
  {
    to: 27,
    describe: "child and batch completions kept for a wait not registered yet",
    up: (sql) => {
      // A child or batch can finish before the run that awaits it has written
      // the waitpoint entry its completion lands on: the entry is created
      // only once the spawn returns, and the spawn can return late. The run
      // keeps such a completion here, under the engine-owned token id it was
      // addressed to, and applies it when it parks on that token. Rows leave
      // when they are applied and when the run settles.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS kept_completion (
          token_id TEXT PRIMARY KEY,
          result TEXT NOT NULL,
          kept_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 28,
    describe: "the dispatch lease a queue item is executing under",
    up: (sql) => {
      // The number the queue gave the item's latest admission, re-dispatch,
      // or granted slot, handed to the run with it. A release carries the
      // number of the pass that parks, so a late copy of an earlier pass's
      // release, delivered after the queue let the run in again, is told
      // apart and does not park the newer one. `leased_at` cannot serve:
      // a renewal moves it. Items admitted before v28 hold NULL, which
      // accepts any release, as every release was accepted before.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN dispatch_lease INTEGER`);
    },
  },
  {
    to: 29,
    describe: "dynamic schedule directories and the schedule tick on queue items",
    up: (sql) => {
      // 1. The tick a schedule enqueued an item for: the schedule's id and
      //    owner, the tick time, the tick before it, and the time zone, as
      //    JSON. Dispatch hands it to the run, which reports it as
      //    `ctx.schedule`. Null on every item no schedule produced.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN schedule_tick TEXT`);
      // 2. One row per dynamic schedule, on the `schedowner` object of its
      //    owner and on the `schedshard` object its key hashes to. The key
      //    is the listing order, so a page is a range read of the primary
      //    key after the cursor. `version` orders the writes of one
      //    schedule: a write older than the row it meets is dropped.
      //    `anchor` is when the schedule was last configured or resumed,
      //    which is all a listing needs to work out the next run.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS sched_dir (
          task_id TEXT NOT NULL,
          schedule_id TEXT NOT NULL,
          external_id TEXT,
          active INTEGER NOT NULL,
          cron TEXT,
          every_ms INTEGER,
          timezone TEXT,
          anchor INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          version INTEGER NOT NULL,
          PRIMARY KEY (task_id, schedule_id)
        )`);
      // 3. Removals, kept for a while so a write that arrives after the
      //    removal it predates cannot bring the row back. Pruned oldest
      //    first, a few at a time, by the writes that follow.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS sched_dir_gone (
          task_id TEXT NOT NULL,
          schedule_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          gone_at INTEGER NOT NULL,
          PRIMARY KEY (task_id, schedule_id)
        )`);
      sql.exec(`CREATE INDEX IF NOT EXISTS sched_dir_gone_at ON sched_dir_gone (gone_at)`);
    },
  },
  {
    to: 30,
    describe: "a record per queue lane, kept by triggers, for admission",
    up: (sql) => {
      // 1. One row per lane that holds an executing or a waiting item: how
      //    many items it has executing, the lowest score among its waiting
      //    items, and the lowest among the waiting items that spend no rate
      //    token. Admission reads the lanes that can take something from it
      //    instead of stepping through every lane with a waiting item, and a
      //    resuming run's lane count is one row. See `admission.ts`.
      //
      //    `lane` is the concurrency key with a one-character prefix, and the
      //    empty string for the lane of items without a key, because a
      //    primary key cannot hold NULL. Without rowid, so a lane costs one
      //    row and not a row plus a key index entry.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS queue_lane (
          lane TEXT NOT NULL PRIMARY KEY,
          executing INTEGER NOT NULL,
          head INTEGER,
          rhead INTEGER
        ) WITHOUT ROWID`);
      // 2. Lanes with a waiting item, by executing count and then by head:
      //    "lanes with room and a due item" is, for each executing count
      //    below the limit, a range on `head`. The limit is not in the index,
      //    so changing it changes nothing stored. The second is the same for
      //    the items that need no rate token.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_lane_due ON queue_lane (executing, head) WHERE head IS NOT NULL`
      );
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_lane_resumable ON queue_lane (executing, rhead) WHERE rhead IS NOT NULL`
      );
      // 3. The records of the items already queued, in one pass.
      sql.exec(`
        INSERT OR REPLACE INTO queue_lane (lane, executing, head, rhead)
        SELECT ${LANE_OF("concurrency_key")},
               SUM(state = 'executing'),
               MIN(CASE WHEN state = 'pending' THEN score END),
               MIN(CASE WHEN ${RESUMABLE("")} THEN score END)
          FROM queue_item
         WHERE state IN ('pending', 'executing')
         GROUP BY concurrency_key`);
      // 4. Triggers keep the records in step with `queue_item` inside the
      //    statement that changes an item, whichever statement that is, so
      //    no write path can leave a lane behind. They name `queue_item`'s
      //    columns, so a later rung that drops or renames one of them has to
      //    drop the triggers first and create them again after. Nothing may
      //    write `queue_item` with REPLACE conflict resolution: SQLite deletes
      //    the row it replaces without firing the delete trigger.
      for (const statement of LANE_TRIGGERS) sql.exec(statement);
      // 5. Executing items by lane, so the shard's check of the records
      //    counts a lane's executing items with a seek instead of reading
      //    every executing item on the shard (see `checkLaneRange`).
      sql.exec(
        `CREATE INDEX IF NOT EXISTS queue_item_executing ON queue_item (concurrency_key)
           WHERE state = 'executing'`
      );
      // 6. The records were just built from the items, so a shard that holds
      //    any has its first check a full interval from now rather than on
      //    its first dispatch. An object that holds none writes nothing.
      sql.exec(
        `INSERT OR REPLACE INTO _rm_meta (key, value)
         SELECT 'lane_check_at', ? WHERE EXISTS (SELECT 1 FROM queue_lane)`,
        String(Date.now() + LANE_CHECK_MS)
      );
    },
  },
  {
    to: 31,
    describe: "an indexed deadline and a version on the alert hub's schedule registry",
    up: (sql) => {
      // The time past which the hub's watchdog counts a schedule as dead, so
      // a sweep is a range of an index from the oldest deadline up to now and
      // reads only the rows that are overdue. Rows written before v31 were
      // due at their next tick plus the half hour of grace the sweep allowed
      // then, which is what they are given here. Every other object has an
      // empty registry, which this reads nothing of.
      sql.exec(`ALTER TABLE schedule_registry ADD COLUMN due_at INTEGER`);
      sql.exec(`UPDATE schedule_registry SET due_at = next_tick + 1800000`);
      sql.exec(`CREATE INDEX IF NOT EXISTS schedule_registry_due ON schedule_registry (due_at)`);
      // The schedule's version on its last registration, so a removal sent
      // before it and arriving after it leaves it. NULL on rows written
      // before v31, which any removal removes.
      sql.exec(`ALTER TABLE schedule_registry ADD COLUMN version INTEGER`);
    },
  },
  {
    to: 32,
    describe: "new objects are lean; a run's steps and bookkeeping move onto its rows; runs list by when first listed",
    up: (sql) => {
      // Every object that climbs to this rung was built by the ladder and
      // keeps every table, and its name in the three `do_*` rows, where an
      // engine before this format reads it. Moving the format number is what
      // makes such an engine refuse the object from here on. Objects created
      // from here on are lean (see `layout.ts`) and start at this format or
      // a later one, so this rung never runs on one. From the next rung on,
      // a rung runs on both kinds of object: see `ifTable` in `layout.ts`.
      //
      // A run keeps its steps and its bookkeeping in fewer rows from this
      // format on (see `run-store.ts`), and this rung moves a run object
      // there. Every object gets the columns. Only one that holds a run row
      // has anything to move, so no other runs the statements that move it:
      // the ladder builds every object of the full layout, and each
      // statement is prepared and kept in that object's statement cache.
      // Each is one statement whatever the run holds: spans already in
      // `run_span` and every attempt and version but the newest stay where
      // they are, as history.
      //
      // 1. A step's span on its memo row, and on a token wait's row the
      //    delivery it took and whether the token object holds a row for it.
      sql.exec(`ALTER TABLE memo ADD COLUMN span TEXT`);
      sql.exec(`ALTER TABLE memo ADD COLUMN took TEXT`);
      sql.exec(`ALTER TABLE memo ADD COLUMN token_reg INTEGER`);
      // 0. Index and tag objects list runs newest listed first from this
      //    format on, not newest updated (see `index_run` in `layout.ts`):
      //    each row carries when its run was first listed (a row written
      //    before lists under its creation time), and an index by that
      //    replaces the update-order one, which nothing reads any more and
      //    which cost a row on every write. The schedule index follows the
      //    new order. Only an object named as one of those roles, or not
      //    named yet, holds or can come to hold rows there; every other
      //    object keeps its empty table as the ladder left it.
      //    `index_run_expiry` stays: the retention cleanup of a full object
      //    reads it.
      const role = sql.exec(`SELECT value FROM _rm_meta WHERE key = 'do_role'`).toArray()[0]?.value;
      if (role === undefined || role === "index" || role === "tag") {
        sql.exec(`ALTER TABLE index_run ADD COLUMN listed_at INTEGER`);
        sql.exec(`UPDATE index_run SET listed_at = created_at`);
        sql.exec(`CREATE INDEX IF NOT EXISTS index_run_listed ON index_run (listed_at, run_id)`);
        sql.exec(`DROP INDEX IF EXISTS index_run_updated`);
        sql.exec(`DROP INDEX IF EXISTS index_run_schedule`);
        sql.exec(
          `CREATE INDEX IF NOT EXISTS index_run_schedule ON index_run (schedule_key, listed_at, run_id)
             WHERE schedule_key IS NOT NULL`
        );
      }
      // 2. The run's start facts and bookkeeping on its row. `pass_log` is
      //    new here and starts empty: a pass before it left no record of
      //    settling, so no earlier pass can be called cut off.
      for (const column of [
        "info TEXT",
        "pass INTEGER",
        "pass_lease TEXT",
        "dispatch_lease INTEGER",
        "attempt TEXT",
        "version TEXT",
        "duties TEXT",
        "prune_at INTEGER",
        "index_state TEXT",
        "pass_log TEXT",
      ]) {
        sql.exec(`ALTER TABLE run ADD COLUMN ${column}`);
      }
      if (sql.exec(`SELECT 1 FROM run LIMIT 1`).toArray().length === 0) return;
      // 3. A token wait's delivery and registration, from the `_rm_meta`
      //    keys that held them.
      // A join, so each delivery finds its wait by the wait's key: one read
      // of the deliveries and one lookup each, however many there are.
      sql.exec(
        `UPDATE memo SET took = substr(m.key, 12)
           FROM (SELECT key, value FROM _rm_meta WHERE key > 'token_took:' AND key < 'token_took;') AS m
          WHERE memo.key = m.value`
      );
      sql.exec(
        `UPDATE memo SET token_reg = 1
          WHERE key IN (SELECT substr(key, 11) FROM _rm_meta WHERE key > 'token_reg:' AND key < 'token_reg;')`
      );
      // 4. The start facts and bookkeeping from `_rm_meta`, and the newest
      //    attempt and version from their tables.
      const facts = RUN_INFO_KEYS.map((k) => `'${k}'`).join(", ");
      const meta = (key: string) => `(SELECT value FROM _rm_meta WHERE key = '${key}')`;
      // The index row's stamp becomes the run row's `updated_at`, which
      // never goes back, so a write after the upgrade is never older than
      // one sent before it.
      sql.exec(`
        UPDATE run SET
          info = (SELECT json_group_object(key, value) FROM _rm_meta WHERE key IN (${facts})),
          pass = CAST(${meta("pass_count")} AS INTEGER),
          pass_lease = ${meta("pass_lease")},
          dispatch_lease = CAST(${meta("dispatch_lease")} AS INTEGER),
          duties = ${meta("duties")},
          prune_at = CAST(${meta("prune_at")} AS INTEGER),
          updated_at = MAX(updated_at, COALESCE(CAST(${meta("index_stamp")} AS INTEGER), 0)),
          index_state = (
            SELECT CASE WHEN COUNT(*) = 0 THEN NULL ELSE json_group_object(
                     CASE key WHEN 'index_at' THEN 'at' WHEN 'index_old' THEN 'old' ELSE 'landed' END,
                     CASE key WHEN 'index_old' THEN json(value) ELSE value END) END
              FROM _rm_meta WHERE key IN ('index_at', 'index_old', 'index_landed')),
          attempt = (
            SELECT json_object('attempt', attempt, 'started_at', started_at, 'ended_at', ended_at, 'error', error)
              FROM run_attempt ORDER BY attempt DESC LIMIT 1),
          version = (
            SELECT json_object('pass', pass, 'version', version, 'tag', tag, 'source', source, 'app', app, 'at', at)
              FROM run_version ORDER BY pass DESC LIMIT 1)`);
      // A run with a registered token wait is marked as one (see
      // `#releaseEndedTokenWaits`), then the token keys go.
      sql.exec(
        `UPDATE run SET info = json_set(COALESCE(info, '{}'), '$.token_reg', '1')
          WHERE EXISTS (SELECT 1 FROM _rm_meta WHERE key > 'token_reg:' AND key < 'token_reg;')`
      );
      sql.exec(
        `DELETE FROM _rm_meta WHERE (key > 'token_took:' AND key < 'token_took;') OR (key > 'token_reg:' AND key < 'token_reg;')`
      );
      sql.exec(`DELETE FROM run_attempt WHERE attempt = (SELECT MAX(attempt) FROM run_attempt)`);
      sql.exec(`DELETE FROM run_version WHERE pass = (SELECT MAX(pass) FROM run_version)`);
      sql.exec(
        `DELETE FROM _rm_meta WHERE key IN (${facts}, 'pass_count', 'pass_lease', 'dispatch_lease',
           'duties', 'prune_at', 'index_stamp', 'index_at', 'index_old', 'index_landed')`
      );
    },
  },
];

export function bootstrapMeta(sql: SqlStorage): FormatMeta {
  sql.exec(`CREATE TABLE IF NOT EXISTS _rm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  return formatMeta(sql);
}

/** The format version of an object whose `_rm_meta` exists. */
export function formatMeta(sql: SqlStorage): FormatMeta {
  return {
    getFormatVersion() {
      const v = metaGet(sql, "format_version");
      return v === undefined ? null : Number(v);
    },
    setFormatVersion(version: number) {
      metaSet(sql, "format_version", String(version));
    },
  };
}

export function metaGet(sql: SqlStorage, key: string): string | undefined {
  const rows = sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, key).toArray();
  return rows.length ? String(rows[0]!.value) : undefined;
}

export function metaSet(sql: SqlStorage, key: string, value: string): void {
  sql.exec(
    `INSERT INTO _rm_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value
  );
}

