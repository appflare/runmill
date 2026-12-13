/**
 * Lean queue, index, tag, queue directory and schedule objects as an engine
 * at each format left them, frozen as rows. Never edit an entry. Any later
 * rung must migrate these rows to objects the engine opens and works from
 * (see `frozen-shards.test.ts`). A format that changes how one of these
 * roles stores its rows adds its own entry, dumped from the same work once
 * the rung is written.
 *
 * Format 32: a queue shard on "duo" (two slots) that a pause stopped, with
 * one run executing whose start was lost, four waiting (one under an
 * idempotency key, two under a concurrency key), their lane records and a
 * depth sample; an index shard and a tag object holding three finished
 * runs; the environment's queue directory; an hourly schedule.
 *
 * The identity row is left out: the test names each object for itself.
 */
type Value = string | number | null;

export interface FrozenShard {
  /** The object's key within its role. */
  key: string;
  /** Rows by table, every column, as `SELECT *` read them. */
  rows: Record<string, Record<string, Value>[]>;
}

export const FROZEN_SHARDS: Record<number, Partial<Record<"queue" | "index" | "tag" | "queuedir" | "schedule", FrozenShard>>> = {
  32: {
    queue: {
      key: "duo",
      rows: {
        _rm_meta: [
          { key: "format_version", value: "32" },
          { key: "lane_check_at", value: "1797075267460" },
          { key: "paused", value: "1" },
          { key: "queue_dir", value: "1" },
        ],
        idem: [
          { key: "task:6:record:order-1", run_id: "run_frozenq1", expires_at: 1799666967474 },
        ],
        queue_depth: [
          { at: 1797074940000, pending: 4, executing: 1 },
        ],
        queue_item: [
          { run_id: "run_frozenq0", task_id: "record", payload: "{\"json\":{\"tag\":\"frozen:0\"}}", score: 1797074967467, state: "pending", started: 0, parent: null, leased_at: null, enqueued_at: 1797074967467, tags: null, replay_of: null, concurrency_key: null, parent_run_id: null, root_run_id: null, batch_id: null, batch_settle: null, resume_at: null, dispatch_ack: 0, pending_version: null, code_version: null, code_tag: null, drifted: null, parked_at: null, token_at: null, metered: null, dispatch_lease: null, schedule_tick: null, seq: 1840204766686208, idem_key: null },
          { run_id: "run_frozenq1", task_id: "record", payload: "{\"json\":{\"tag\":\"frozen:1\"}}", score: 1797074967474, state: "pending", started: 0, parent: null, leased_at: null, enqueued_at: 1797074967474, tags: null, replay_of: null, concurrency_key: null, parent_run_id: null, root_run_id: null, batch_id: null, batch_settle: null, resume_at: null, dispatch_ack: 0, pending_version: null, code_version: null, code_tag: null, drifted: null, parked_at: null, token_at: null, metered: null, dispatch_lease: null, schedule_tick: null, seq: 1840204766694400, idem_key: "task:6:record:order-1" },
          { run_id: "run_frozenq2", task_id: "record", payload: "{\"json\":{\"tag\":\"frozen:2\"}}", score: 1797074967482, state: "pending", started: 0, parent: null, leased_at: null, enqueued_at: 1797074967482, tags: null, replay_of: null, concurrency_key: "tenant-1", parent_run_id: null, root_run_id: null, batch_id: null, batch_settle: null, resume_at: null, dispatch_ack: 0, pending_version: null, code_version: null, code_tag: null, drifted: null, parked_at: null, token_at: null, metered: null, dispatch_lease: null, schedule_tick: null, seq: 1840204766701568, idem_key: null },
          { run_id: "run_frozenq3", task_id: "record", payload: "{\"json\":{\"tag\":\"frozen:3\"}}", score: 1797074967488, state: "pending", started: 0, parent: null, leased_at: null, enqueued_at: 1797074967488, tags: null, replay_of: null, concurrency_key: "tenant-1", parent_run_id: null, root_run_id: null, batch_id: null, batch_settle: null, resume_at: null, dispatch_ack: 0, pending_version: null, code_version: null, code_tag: null, drifted: null, parked_at: null, token_at: null, metered: null, dispatch_lease: null, schedule_tick: null, seq: 1840204766708736, idem_key: null },
          { run_id: "run_frozenx", task_id: "record", payload: "{\"json\":{\"tag\":\"frozen:x\"}}", score: 1797074967446, state: "executing", started: 1, parent: null, leased_at: 1797074967446, enqueued_at: 1797074967446, tags: null, replay_of: null, concurrency_key: null, parent_run_id: null, root_run_id: null, batch_id: null, batch_settle: null, resume_at: null, dispatch_ack: 0, pending_version: null, code_version: null, code_tag: null, drifted: null, parked_at: null, token_at: null, metered: null, dispatch_lease: 1797074967446, schedule_tick: null, seq: 1840204766665728, idem_key: null },
        ],
        queue_lane: [
          { lane: "", executing: 1, head: 1797074967467, rhead: null },
          { lane: ".tenant-1", executing: 0, head: 1797074967482, rhead: null },
        ],
      },
    },
    index: {
      key: "499187:0",
      rows: {
        _rm_meta: [
          { key: "format_version", value: "32" },
        ],
        index_run: [
          { run_id: "run_01m9n07py5e06ay8g2xzp1vn62", task_id: "boom", status: "failed", queue: "simple", error_name: "AbortRunError", created_at: 1797074967564, listed_at: 1797074967564, updated_at: 1797074967610, started_at: 1797074967581, finished_at: 1797074967610, parent_run_id: null, concurrency_key: null, schedule_key: null, tags: "[\"frozen-tag\"]", attempts: 1, batch_key: null, drifted: null, code_version: null, code_tag: null },
          { run_id: "run_01m9n07py5efwag5b4hkr84kjx", task_id: "simple", status: "completed", queue: "simple", error_name: null, created_at: 1797074967500, listed_at: 1797074967500, updated_at: 1797074967542, started_at: 1797074967535, finished_at: 1797074967541, parent_run_id: null, concurrency_key: null, schedule_key: null, tags: "[\"frozen-tag\"]", attempts: 1, batch_key: null, drifted: null, code_version: null, code_tag: null },
          { run_id: "run_01m9n07py5fw9ratjn4w4bbryz", task_id: "simple", status: "completed", queue: "simple", error_name: null, created_at: 1797074967620, listed_at: 1797074967620, updated_at: 1797074967629, started_at: 1797074967628, finished_at: 1797074967628, parent_run_id: null, concurrency_key: null, schedule_key: null, tags: "[\"frozen-tag\"]", attempts: 1, batch_key: null, drifted: null, code_version: null, code_tag: null },
        ],
      },
    },
    tag: {
      key: "frozen-tag",
      rows: {
        _rm_meta: [
          { key: "event_seq", value: "6" },
          { key: "format_version", value: "32" },
        ],
        index_run: [
          { run_id: "run_01m9n07py5e06ay8g2xzp1vn62", task_id: "boom", status: "failed", queue: "simple", error_name: "AbortRunError", created_at: 1797074967564, listed_at: 1797074967564, updated_at: 1797074967610, started_at: 1797074967581, finished_at: 1797074967610, parent_run_id: null, concurrency_key: null, schedule_key: null, tags: "[\"frozen-tag\"]", attempts: 1, batch_key: null, drifted: null, code_version: null, code_tag: null },
          { run_id: "run_01m9n07py5efwag5b4hkr84kjx", task_id: "simple", status: "completed", queue: "simple", error_name: null, created_at: 1797074967500, listed_at: 1797074967500, updated_at: 1797074967542, started_at: 1797074967535, finished_at: 1797074967541, parent_run_id: null, concurrency_key: null, schedule_key: null, tags: "[\"frozen-tag\"]", attempts: 1, batch_key: null, drifted: null, code_version: null, code_tag: null },
          { run_id: "run_01m9n07py5fw9ratjn4w4bbryz", task_id: "simple", status: "completed", queue: "simple", error_name: null, created_at: 1797074967620, listed_at: 1797074967620, updated_at: 1797074967629, started_at: 1797074967628, finished_at: 1797074967628, parent_run_id: null, concurrency_key: null, schedule_key: null, tags: "[\"frozen-tag\"]", attempts: 1, batch_key: null, drifted: null, code_version: null, code_tag: null },
        ],
      },
    },
    queuedir: {
      key: "hub",
      rows: {
        _rm_meta: [
          { key: "format_version", value: "32" },
        ],
        queue_dir: [
          { shard_key: "duo", added_at: 1797074967458 },
          { shard_key: "simple", added_at: 1797074967511 },
        ],
      },
    },
    schedule: {
      key: "simple::hourly",
      rows: {
        _rm_meta: [
          { key: "format_version", value: "32" },
          { key: "hub_lease", value: "1797078958493" },
          { key: "sched_ticks", value: "{\"n\":1797078568491}" },
          { key: "sched_version", value: "1797074968493" },
          { key: "schedule_spec", value: "{\"taskId\":\"simple\",\"queue\":\"simple\",\"everyMs\":3600000,\"active\":true,\"anchor\":1797074968491,\"payloadJson\":\"{\\\"json\\\":{\\\"n\\\":5}}\"}" },
        ],
      },
    },
  },
};
