/**
 * Query run summaries and details from application code. Tag queries read
 * the tag Durable Object. Other list queries read the sharded run index.
 */
import { type BatchId,
  type RunId,
  EngineError,
  engineLinkOf,
  isReplayPayloadUnavailable,
  ReplayPayloadUnavailableError,
  LIST_LOOKAHEAD_MS,
  MAX_LIST_LIMIT,
  parseSince,
  queryRunsPage,
  queueDOName,
  queueShardDOName,
  queueShardKey,
  retryDOCall,
  runDOName,
  shardIndexFor,
  newRunId,
  tagDOName,
  type SinceInput,
  type IndexRow,
  type RunsCursor,
  type RunsPage,
  type ReplaySource,
  type RunCancelResult,
  type RunSnapshot,
  type RunStatus,
  type RunTrace,
  type ScheduleTick,
} from "@runmill/engine";
import superjson from "superjson";
import { sdkConfig } from "./config";
import { currentTaskContext } from "./context";
import { resolveTarget } from "./env";
import { queueNameOf, queueShardsOf } from "./queue";
import { knownQueues } from "./queues";
import { getRegisteredTask } from "./registry";
import { parseTaskPayload } from "./task";

export interface RunsListOptions {
  task?: string;
  status?: RunStatus;
  /**
   * How far back to list, by when runs were listed (`listedAt`): a duration window
   * ending now (`"24h"`), or an absolute start as a `Date` or datetime
   * string. Defaults to `"24h"` and does not apply to tag queries. Any
   * window is accepted, up to 366 days back from its end; one call reads at
   * most the read budget of index objects and returns `next` for the rest.
   */
  since?: SinceInput;
  /**
   * Where the window of listing times ends: a duration back from now, or
   * an absolute end as a `Date` or datetime string. Defaults to an hour past
   * now so runs on a virtual clock still list. Does not apply to tag
   * queries.
   */
  until?: SinceInput;
  tag?: string;
  /**
   * Keep only runs that no other run triggered.
   */
  rootOnly?: boolean;
  /** Exact fairness lane the run dispatched through. */
  concurrencyKey?: string;
  /**
   * Runs one dynamic schedule produced, named by its task and its `id`. The
   * same filter as `scheduleKey` set to the schedule's `key`. Not with
   * `scheduleKey`.
   */
  schedule?: { task: string | { readonly id: string }; id: string };
  /**
   * Exact key of the schedule that produced the run: a code-defined
   * schedule's id, or a dynamic schedule's `key` (`<task id>::<id>`, which
   * `ctx.schedule.key` and a schedule row also carry). A dynamic schedule's
   * bare `id` matches nothing; pass `schedule: { task, id }` for that.
   */
  scheduleKey?: string;
  /**
   * Exact batch the run was started as part of.
   */
  batchKey?: BatchId;
  /**
   * Keep only runs a replay pass recorded drift on: the task's code changed
   * shape while the run was in flight.
   */
  drifted?: boolean;
  /**
   * Exact code version of the run's most recent pass: a Worker version id, or
   * an app's deployment id.
   */
  codeVersion?: string;
  /** Rows to return, 100 by default and at most 1,000 (`MAX_LIST_LIMIT`). */
  limit?: number;
  /**
   * Where the previous page ended: pass its `next` to read the rows after
   * it. A cursor `{ listedAt, runId }` naming a row also works. A run keeps
   * its place as it changes, so paging neither skips a run nor shows one
   * twice, and a run listed after the first page comes first in a new
   * listing. Its row reaches the index a moment after its `listedAt` is
   * set, so it can land just behind a cursor already held.
   */
  after?: RunsCursor;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

interface TagQueryStub {
  tagQuery(args: {
    env: string;
    key: string;
    status?: RunStatus;
    taskId?: string;
    rootOnly?: boolean;
    concurrencyKey?: string;
    scheduleKey?: string;
    batchKey?: BatchId;
    drifted?: boolean;
    codeVersion?: string;
    before?: { at: number; runId: string };
    limit?: number;
  }): Promise<IndexRow[]>;
}

interface RunStateStub {
  getState(): Promise<RunSnapshot>;
  /** Named `getTrace` because Workers reserves `trace` on an entrypoint. */
  getTrace(opts?: { logs?: number }): Promise<RunTrace>;
  cancel(args?: { by?: string }): Promise<RunCancelResult>;
  replaySource(): Promise<ReplaySource>;
}

interface QueueCancelStub {
  cancelPending(runId: RunId): Promise<boolean>;
}

interface QueueEnqueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    tags?: string[];
    replayOf?: RunId;
    scheduleTick?: ScheduleTick;
    chain?: number;
    initiator?: string;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
}

/**
 * Who a cancel or a replay acts for, as the handler passes it: the text the
 * run records as `canceledBy`, or as its `initiator`. Internal: the package
 * does not export it, so only a request's actor fills it.
 */
export const actingAs = Symbol("runmill.actingAs");

export interface ReplayOptions {
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
  /**
   * Payload for the new run, in place of the one the source run stored. It is
   * validated against the task's schema exactly as a trigger is, so an invalid
   * value throws `PayloadValidationError`. Passing the key at all counts as an
   * override, including with an explicit `undefined`.
   */
  payload?: unknown;
}

/**
 * The schedule key a runs listing filters on, from `scheduleKey` or
 * `schedule: { task, id }`. A filter that cannot match any run by
 * construction is refused rather than answered with an empty list: both
 * forms at once, an empty part, or a schedule of another task than `task`
 * (a schedule's runs are its own task's runs: a code-defined schedule's key
 * is its task id, a dynamic one's `<task id>::<id>`).
 */
export function scheduleFilterKey(opts: {
  task?: string;
  scheduleKey?: string;
  schedule?: { task: string | { readonly id: string }; id: string };
}): string | undefined {
  const { schedule } = opts;
  if (schedule !== undefined && opts.scheduleKey !== undefined) {
    throw new EngineError("pass either scheduleKey or schedule: { task, id }, not both");
  }
  let key = opts.scheduleKey;
  if (schedule !== undefined) {
    const task = typeof schedule.task === "string" ? schedule.task : schedule.task?.id;
    if (typeof task !== "string" || task === "" || typeof schedule.id !== "string" || schedule.id === "") {
      throw new EngineError("schedule filter needs a task and an id: schedule: { task, id }");
    }
    key = `${task}::${schedule.id}`;
  }
  if (key === undefined) return undefined;
  if (key === "") throw new EngineError("scheduleKey must not be empty");
  if (opts.task !== undefined && key !== opts.task && !key.startsWith(`${opts.task}::`)) {
    throw new EngineError(
      `schedule "${key}" cannot have produced a run of task "${opts.task}": a code-defined ` +
        `schedule's key is its task id, and a dynamic schedule's is "<task id>::<id>". For a ` +
        `dynamic schedule pass schedule: { task, id }`
    );
  }
  return key;
}

export const runs = {
  /**
   * One page of runs, newest listed first (see `IndexRow.listedAt`), with `next` to pass as `after`
   * for the rest. `next` is set when the page is full, or when the request
   * spent its read budget (`index.maxQueryTargets`) before reaching the start
   * of the window, in which case the page can be short, even empty, and the
   * listing is not over. Its absence means the end.
   */
  async list(opts: RunsListOptions = {}): Promise<RunsPage> {
    const scheduleKey = scheduleFilterKey(opts);
    const { envName, ns } = resolveTarget(opts.env, "runs");
    const limit = opts.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new EngineError(
        `runs.list limit must be a whole number from 1 to ${MAX_LIST_LIMIT} (got ${limit}); ` +
          `read further with \`after\``
      );
    }
    const after = opts.after;
    if (opts.tag !== undefined) {
      const tag = opts.tag;
      try {
        // One tag object holds the whole listing, so rows listed in the same
        // millisecond are ordered by run id alone.
        const page = await retryDOCall(() => {
          const stub = ns.get(ns.idFromName(tagDOName(envName, tag))) as unknown as TagQueryStub;
          return stub.tagQuery({
            env: envName,
            key: tag,
            status: opts.status,
            taskId: opts.task,
            rootOnly: opts.rootOnly,
            concurrencyKey: opts.concurrencyKey,
            scheduleKey,
            batchKey: opts.batchKey,
            drifted: opts.drifted,
            codeVersion: opts.codeVersion,
            // A cursor without a run id takes nothing at its time.
            before: after === undefined ? undefined : { at: after.listedAt, runId: after.runId ?? "" },
            limit,
          });
        });
        const last = page[page.length - 1];
        return page.length >= limit && last !== undefined
          ? { runs: page, next: { listedAt: last.listedAt, runId: last.runId } }
          : { runs: page };
      } catch (err) {
        // An unused tag has no Durable Object state and represents an empty list.
        if (err instanceof Error && err.message.includes("not initialized")) return { runs: [] };
        throw err;
      }
    }
    // The default end sits an hour past now to include runs on a virtual clock.
    const until =
      opts.until === undefined ? Date.now() + LIST_LOOKAHEAD_MS : parseSince(opts.until);
    const since = parseSince(opts.since ?? "24h");
    return queryRunsPage(ns, {
      env: envName,
      since,
      until,
      status: opts.status,
      taskId: opts.task,
      rootOnly: opts.rootOnly,
      concurrencyKey: opts.concurrencyKey,
      scheduleKey,
      batchKey: opts.batchKey,
      drifted: opts.drifted,
      codeVersion: opts.codeVersion,
      limit,
      after,
    }, sdkConfig().index);
  },

  /** Return run status, steps, metadata, and tags, or `undefined` if unknown. */
  async get(runId: RunId, opts: { env?: unknown } = {}): Promise<RunSnapshot | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "runs");
    try {
      return await retryDOCall(() => {
        const stub = ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as RunStateStub;
        return stub.getState();
      });
    } catch (err) {
      if (isUnknownRun(err)) return undefined;
      throw err;
    }
  },

  /**
   * Everything a waterfall needs for one run: lifecycle stamps, a flat span
   * list linked through `parentId`, log lines, and the runs this one started.
   * Returns `undefined` for an unknown run, like `runs.get`.
   *
   * `logs` caps the returned log lines and defaults to the engine's own cap.
   */
  async trace(
    runId: RunId,
    opts: { env?: unknown; logs?: number } = {}
  ): Promise<RunTrace | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "runs");
    try {
      return await retryDOCall(() => {
        const stub = ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as RunStateStub;
        return stub.getTrace({ logs: opts.logs });
      });
    } catch (err) {
      if (isUnknownRun(err)) return undefined;
      throw err;
    }
  },

  /**
   * Stop a run before it finishes. `canceled` is `false` when the run had
   * already reached a terminal state, so repeated calls are safe.
   *
   * The run object is marked first, which makes a dispatch that races this
   * call find a canceled run and refuse to execute it. A run that was still
   * queued has no object state, so the object keeps a cancellation record the
   * first dispatch honours, `pending` reports that, and the queue holding
   * the item then settles the run as canceled (so a parent or batch waiting
   * on it hears of it) and takes the item out of line.
   *
   * The cancel itself is what decides whether the run had started. Asking the
   * run first, as this used to, answered a moment earlier than the cancel
   * landed and cost a round trip to learn something the cancel already knew.
   */
  async cancel(runId: RunId, opts: { env?: unknown; [actingAs]?: string } = {}): Promise<Omit<RunCancelResult, "by">> {
    const { envName, ns } = resolveTarget(opts.env, "runs");
    const by = opts[actingAs];
    const result = await retryDOCall(() => {
      const stub = ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as RunStateStub;
      return stub.cancel(by === undefined ? undefined : { by });
    });
    if (result.pending) {
      // A queued run never told its object which queue holds it, so every
      // shard of every known queue is swept until one reports the removal.
      for (const name of knownQueues()) {
        let removed = false;
        for (let shard = 0; shard < queueShardsOf(name) && !removed; shard++) {
          // A fresh stub per attempt: one broken by a reset (a deploy) fails
          // every call made through it, so retrying on it never recovers.
          removed = await retryDOCall(() => {
            const stub = ns.get(
              ns.idFromName(queueShardDOName(envName, name, shard))
            ) as unknown as QueueCancelStub;
            return stub.cancelPending(runId);
          });
        }
        if (removed) break;
      }
    }
    // `by` names the engine object that canceled the run, which a bulk action
    // uses to tell its own repeated cancel; it is not this call's answer.
    const { by: _by, ...answer } = result;
    return answer;
  },

  /**
   * Start a new run of the same task with the same tags. The new run records
   * the source in `RunSnapshot.replayOf`. Returns `undefined` when the source
   * run is unknown or expired.
   *
   * Without a `payload` option the stored payload is enqueued as it was
   * recorded, so a task with a schema does not validate it a second time. A
   * payload the source kept in R2 is copied for the new run, which owns its
   * copy; when that object is gone, or this deployment has no `payloads`
   * option, the replay throws `ReplayPayloadUnavailableError` and starts no
   * run. With a `payload` option, the new value takes the trigger path: it is
   * validated against the task's schema and spills on its own if it is
   * oversized.
   */
  async replay(runId: RunId, opts: ReplayOptions & { [actingAs]?: string } = {}): Promise<{ runId: RunId } | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "runs");
    let source: ReplaySource;
    try {
      source = await retryDOCall(() => {
        const stub = ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as RunStateStub;
        return stub.replaySource();
      });
    } catch (err) {
      if (isUnknownRun(err)) return undefined;
      throw err;
    }
    // Prefer the task's current queue so a replay follows today's routing.
    const handle = getRegisteredTask(source.taskId);
    const queue = handle
      ? queueNameOf(handle.def.queue, handle.id)
      : (source.queue ?? source.taskId);
    // An override goes through the same validation a trigger uses, so a schema
    // task rejects a bad value here instead of failing the new run later.
    const payload =
      "payload" in opts
        ? superjson.stringify(
            handle?.def.schema
              ? await parseTaskPayload(handle.def.schema, opts.payload, source.taskId)
              : opts.payload
          )
        : source.payload;
    const replayRunId = newRunId();
    // A replay carries no concurrency or idempotency key, so its new run id
    // picks the shard.
    const shardKey = queueShardKey(queue, shardIndexFor(replayRunId, queueShardsOf(queue)));
    // A replay from a task body carries its run's call chain, as a trigger
    // does (see `EngineLink`), and one more for the read of the source run
    // the body made on the way.
    const caller = currentTaskContext();
    const link = caller ? engineLinkOf(caller) : undefined;
    const chain = link ? link.chain() + 1 : undefined;
    let enqueued: { runId: RunId };
    try {
      enqueued = await retryDOCall(() => {
        const stub = ns.get(
          ns.idFromName(queueDOName(envName, shardKey))
        ) as unknown as QueueEnqueueStub;
        return stub.enqueue({
          env: envName,
          queue: shardKey,
          taskId: source.taskId,
          payload,
          runId: replayRunId,
          tags: source.tags,
          replayOf: runId,
          // A replay of a scheduled run reports the tick the source ran for.
          scheduleTick: source.scheduleTick,
          chain,
          ...(opts[actingAs] === undefined ? {} : { initiator: opts[actingAs] }),
        });
      });
    } catch (err) {
      // Only the message survives the hop from the queue shard.
      if (isReplayPayloadUnavailable(err) && !(err instanceof ReplayPayloadUnavailableError)) {
        throw new ReplayPayloadUnavailableError((err as Error).message);
      }
      throw err;
    }
    return { runId: enqueued.runId };
  },
};

/** True when a run object holds no state, which reads as an unknown run. */
function isUnknownRun(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message.includes("not initialized") || err.message.includes("run not started"))
  );
}
