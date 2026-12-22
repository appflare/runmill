import type { BatchId, BulkId, RunId } from "@runmill/engine";
export type { BatchId, BulkId, RunId } from "@runmill/engine";
export { isBatchId, isBulkId, isRunId } from "@runmill/engine/id";
/**
 * Typed HTTP client for triggering tasks and inspecting runs from Node.js,
 * Bun, or another Worker. A type-only import of the task module gives
 * `trigger` its task ID, payload, and output types.
 *
 *   import { createClient } from "runmill/client";
 *   import type * as jobs from "../../worker/src/jobs";
 *   const client = createClient<typeof jobs>({ url, apiKey });
 *   await client.trigger("send-receipt", { orderId, to });
 *
 * The client encodes payloads with SuperJSON, preserving values such as
 * `Date`, `Map`, and `BigInt`.
 */
import superjson from "superjson";
import type {
  BatchDirectoryRow,
  BatchMemberOutcome,
  BatchOutcomePage,
  BatchOutcomePageRaw,
  BatchProgress,
  BatchTriggerResult,
  BulkDetail,
  BulkDirectoryRow,
  BulkFilter,
  BulkRecord,
  BulkStartResult,
  DestroyHandle,
  DestroyProgress,
  IndexRow,
  MetricsRange,
  QueuesMetrics,
  RunStatus,
  RunTrace,
  RunsMetrics,
  WaitpointRow,
} from "@runmill/engine";
export { requiredRole, roleMayCall } from "../routes";
import { decodeRun, type PublicRun } from "./subscriptions";

export type {
  DestroyCounts,
  DestroyHandle,
  DestroyPhase,
  DestroyProgress,
  DestroyStatus,
  BatchDirectoryRow,
  BatchDirectoryStatus,
  BatchMemberOutcome,
  BatchOutcomePage,
  BatchProgress,
  BatchTriggerResult,
  BulkDetail,
  BulkDirectoryRow,
  BulkFilter,
  BulkKind,
  BulkMemberRow,
  BulkMemberState,
  BulkOutcome,
  BulkRecord,
  BulkSkipReason,
  BulkSource,
  BulkStartResult,
  BulkStatus,
  RunTrace,
  RunTraceHeader,
  RunChildRef,
  TraceSpan,
  TraceSpanKind,
  TraceSpanStatus,
  MetricsRange,
  QueueDepthPoint,
  QueueDepthSeries,
  QueuesMetrics,
  RunsMetrics,
  RunsSeriesPoint,
  TaskDurationStats,
  WaitpointRow,
  WaitpointState,
} from "@runmill/engine";

export {
  REAUTH_CLOSE_CODE,
  SubscriptionClosedError,
  RunSubscription,
  TagSubscription,
  decodeRun,
  type ConnectFn,
  type RunSubscriptionState,
  type SubscriptionOptions,
  type TagSubscriptionState,
} from "./subscriptions";

type Entry<T> = T extends { readonly "~client": { readonly id: infer Id extends string; readonly payload: infer P; readonly output: infer O } }
  ? string extends Id
    ? never
    : { id: Id; payload: P; output: O } // A `runmill/effect` task, by its structural marker.
  : T extends { def: { id: infer Id extends string; run: (payload: infer P, ctx: never) => infer R } }
    ? string extends Id
      ? never // Exclude non-literal IDs that would widen the task ID union.
      : { id: Id; payload: P; output: Awaited<R> }
    : never;
type Entries<M> = { [K in keyof M]: Entry<M[K]> }[keyof M];
/** Literal task IDs exported by the task module. */
export type TaskIds<M> = Entries<M>["id"];
type PayloadFor<M, I> = Extract<Entries<M>, { id: I }>["payload"];
type OutputFor<M, I> = Extract<Entries<M>, { id: I }>["output"];
/**
 * Task ids a schedule call takes: the task module's when the client was
 * given one, any string otherwise, since a schedule's task may be served by
 * an app the module does not name.
 */
type ScheduleTaskId<M> = [TaskIds<M>] extends [never] ? string : TaskIds<M> & string;
type SchedulePayloadFor<M, I> = [TaskIds<M>] extends [never] ? unknown : PayloadFor<M, I>;

/** A fetch the client calls the handler with. */
export type ClientFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Where the client reaches the handler, and as whom.
 *
 * Over HTTP, `apiKey` is a key it sends as `Authorization: Bearer`. Over a
 * service binding to `RunmillInternal`, pass the binding's fetch and no key:
 * the binding's `props` say who the caller is.
 *
 *   createClient({ url: "https://internal/admin/runmill", fetch: env.JOBS.fetch.bind(env.JOBS) })
 */
export type ClientOptions =
  | {
      /** Absolute handler mount, e.g. "https://myapp.com/admin/runmill". */
      url: string;
      apiKey: string;
      /** Fetch implementation. Defaults to `globalThis.fetch`. */
      fetch?: ClientFetch;
    }
  | {
      /**
       * Absolute handler mount. Over a service binding the host is not
       * looked up, so any will do; the path is the mount path.
       */
      url: string;
      /** No key: the binding authenticates the call. */
      apiKey?: undefined;
      /** A service binding's fetch, bound to it: `env.JOBS.fetch.bind(env.JOBS)`. */
      fetch: ClientFetch;
    };

export interface ClientTriggerOptions {
  idempotencyKey?: string;
  delay?: string;
  tags?: string[];
  /**
   * Fairness lane on the queue. Each distinct key gets the queue's full
   * concurrency limit; runs without a key share one default lane.
   */
  concurrencyKey?: string;
  /** Route through a different configured queue (trigger-time override). */
  queue?: string;
  /** Lifetime of the returned `token` (default "15m"). */
  publicTokenExpiresIn?: string;
  force?: boolean;
}

export interface TriggeredRun {
  runId: RunId;
  deduplicated: boolean;
  /**
   * Token that grants read access to this run. Not required in open mode.
   * Absent when a trigger token's call was deduplicated: the run it names
   * may be another caller's.
   */
  token?: string;
}

/** Queue depth and limits as reported by `GET /api/queues`. */
export interface ClientQueue {
  name: string;
  pending: number;
  executing: number;
  parked: number;
  /** Lanes summed over every shard of the queue. */
  lanes: number;
  /** True only when every shard is paused. */
  paused: boolean;
  concurrency: number;
  rateLimit?: { max: number; per: number };
  /** Durable Objects this queue spreads across. */
  shards: number;
}

export interface ClientRunsListOptions {
  task?: string;
  status?: RunStatus;
  /** Runs listed (`listedAt`) in a duration window ending now (`"24h"`), or since an absolute start. */
  since?: string | Date;
  /** Where the window of listing times ends: a duration back from now, or an absolute end. */
  until?: string | Date;
  tag?: string;
  /** Runs started by one batch trigger. Sent as `batch=`. */
  batch?: BatchId;
  /** Only runs a replay pass recorded drift on. Sent as `drifted=`. */
  drifted?: boolean;
  /** Only runs whose most recent pass ran on this code version id. Sent as `codeVersion=`. */
  codeVersion?: string;
  /**
   * Runs one schedule produced, by its key: a code-defined schedule's id, or
   * a listed schedule's `key`. Sent as `schedule=`.
   */
  scheduleKey?: string;
  /** Runs one dynamic schedule produced. Sent as `scheduleTask=` and `scheduleId=`. */
  schedule?: { task: string; id: string };
  /** Rows per page, 100 by default and at most 1,000 (`400` above). */
  limit?: number;
  /** A page's `next`, to read the rows after it. */
  after?: string;
}

/** One page of `client.runs.list`. */
export interface ClientRunsPage {
  runs: IndexRow[];
  /**
   * Pass it as `after` for the rest. Set on a full page, and on a short or
   * empty one when the request spent its read budget before reaching the
   * start of the window. Absent at the end. Runs are listed newest listed
   * first (`listedAt`) and keep their place as they change, so each shows up
   * once.
   */
  next?: string;
}

/**
 * Where a batch detail's headline came from. `object` is the batch's own
 * object, which is live. `directory` is the row a pruned batch left behind:
 * final counters, no member outcomes. `index` is a batch whose object and
 * directory row did not answer (pruned, never written or trimmed from the
 * directory, or a failed read), counted from its member index rows.
 */
export type ClientBatchDetailSource = "object" | "directory" | "index";

/**
 * One batch from `GET /api/batches/:id`: its headline, the first page of its
 * member runs, and, while its object is still there, live progress.
 */
export interface ClientBatchDetail {
  batch: BatchDirectoryRow;
  runs: IndexRow[];
  /** Absent unless `source` is `object`. */
  progress?: BatchProgress;
  source: ClientBatchDetailSource;
}

/** One schedule as `GET /api/schedules` lists it. Times are epoch ms. */
export interface ClientSchedule {
  /** `code` for a schedule defined in code, `dynamic` for one created at runtime. */
  kind: "code" | "dynamic";
  /** The schedule's id: a code-defined schedule's task id, or a dynamic schedule's `id`. */
  id: string;
  /** The name `POST /api/schedules/:key/kick` takes. */
  key: string;
  taskId: string;
  /** Owner label of a dynamic schedule. */
  externalId?: string;
  cron?: string;
  /** The interval as a duration string, such as `"1h"`, that `create` takes back. */
  every?: string;
  everyMs?: number;
  timezone?: string;
  active: boolean;
  /** Next tick. Absent while paused. `nextTick` is the same instant. */
  nextRunAt?: number;
  nextTick?: number;
  /** Dynamic schedules only. */
  createdAt?: number;
  updatedAt?: number;
  /** Rows of `removed` only: when a reconcile deactivated it because the code no longer defines it. */
  removedAt?: number;
}

/** One dynamic schedule with its payload, from the single-schedule routes. */
export interface ClientScheduleDetail<P = unknown> extends ClientSchedule {
  kind: "dynamic";
  payload: P;
  tags: string[];
  concurrencyKey?: string;
  /** When the last tick that fired was scheduled for. */
  lastScheduledAt?: number;
  /**
   * The payload's copy in R2 is gone: `payload` is undefined and the
   * schedule fires nothing until `update` gives it a payload again.
   */
  payloadMissing?: boolean;
}

export interface ClientSchedulesListOptions {
  task?: string;
  externalId?: string;
  /** Only schedules defined in code, or only ones created at runtime. */
  kind?: "code" | "dynamic";
  limit?: number;
  cursor?: string;
}

/** Names one dynamic schedule of a task. */
export interface ClientScheduleRef {
  /** The schedule's `id`, unique within its task. */
  id: string;
}

export interface ClientScheduleCreateOptions<P = unknown> extends ClientScheduleRef {
  externalId?: string;
  cron?: string;
  /** A duration string such as `"1h"`. */
  every?: string;
  timezone?: string;
  payload: P;
  active?: boolean;
  tags?: string[];
  concurrencyKey?: string;
}

/**
 * What `schedules.update` changes. Left out or `undefined`, a field is kept;
 * `null` clears `externalId`, `timezone` and `concurrencyKey`, and stores a
 * `null` payload for `payload`.
 */
export interface ClientScheduleChanges<P = unknown> extends ClientScheduleRef {
  externalId?: string | null;
  cron?: string;
  /** A duration string such as `"1h"`. */
  every?: string;
  timezone?: string | null;
  payload?: P;
  active?: boolean;
  tags?: string[];
  concurrencyKey?: string | null;
}

export class RunmillClientError extends Error {
  override readonly name = "RunmillClientError";
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function createClient<M = Record<string, unknown>>(opts: ClientOptions) {
  // A key that is undefined at runtime (`apiKey: env.KEY!` with no such
  // secret, or untyped JavaScript) would otherwise send every request with
  // no Authorization header. Only a service binding's fetch goes without one.
  if (opts.apiKey === undefined && opts.fetch === undefined) {
    throw new TypeError(
      "createClient needs an apiKey, or the fetch of a service binding to RunmillInternal: apiKey is undefined"
    );
  }
  const base = opts.url.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const headers: Record<string, string> =
    opts.apiKey === undefined
      ? { "Content-Type": "application/json" }
      : { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" };

  async function call(path: string, init?: RequestInit): Promise<Response> {
    const res = await doFetch(`${base}${path}`, { ...init, headers: { ...headers, ...init?.headers } });
    if (res.status === 401) {
      throw new RunmillClientError(
        401,
        opts.apiKey === undefined ? "unauthorized. Pass an apiKey, or a fetch that reaches RunmillInternal" : "unauthorized. Check the apiKey"
      );
    }
    return res;
  }

  async function expectOk<T>(res: Response): Promise<T> {
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new RunmillClientError(res.status, body.error ?? `request failed (${res.status})`);
    }
    return res.json() as Promise<T>;
  }

  /** Both bulk starters post the same body; only the kind and shape differ. */
  async function startBulkAction(
    kind: "replay" | "cancel",
    target: RunId[] | { filter: BulkFilter },
    name?: string
  ): Promise<BulkStartResult> {
    const res = await call("/api/bulk", {
      method: "POST",
      body: JSON.stringify(
        Array.isArray(target)
          ? { kind, name, runIds: target }
          : { kind, name, filter: target.filter }
      ),
    });
    return expectOk<BulkStartResult>(res);
  }

  return {
    /** Start a run. TypeScript checks the payload against the task signature. */
    async trigger<I extends TaskIds<M> & string>(
      taskId: I,
      payload: PayloadFor<M, I>,
      triggerOpts: ClientTriggerOptions = {}
    ): Promise<TriggeredRun> {
      const res = await call(`/api/tasks/${encodeURIComponent(taskId)}/trigger`, {
        method: "POST",
        body: JSON.stringify({
          payloadSuperjson: superjson.stringify(payload),
          idempotencyKey: triggerOpts.idempotencyKey,
          delay: triggerOpts.delay,
          tags: triggerOpts.tags,
          concurrencyKey: triggerOpts.concurrencyKey,
          queue: triggerOpts.queue,
          publicTokenExpiresIn: triggerOpts.publicTokenExpiresIn,
          force: triggerOpts.force,
        }),
      });
      return expectOk<TriggeredRun>(res);
    },

    runs: {
      /** Decoded run details, or `undefined` if the run is unknown or expired. */
      async get<I extends TaskIds<M> & string = TaskIds<M> & string>(
        runId: RunId
      ): Promise<PublicRun<OutputFor<M, I>> | undefined> {
        const res = await call(`/api/runs/${encodeURIComponent(runId)}`);
        if (res.status === 404) return undefined;
        const body = await expectOk<{ run: unknown }>(res);
        return decodeRun<OutputFor<M, I>>(body.run);
      },

      /**
       * Waterfall view of one run: lifecycle stamps, a flat span list linked
       * through `parentId`, log lines, and child runs. Returns `undefined` for
       * an unknown run. A `run:<id>` token may read its own run's trace.
       */
      async trace(runId: RunId, traceOpts: { logs?: number } = {}): Promise<RunTrace | undefined> {
        const qs = traceOpts.logs !== undefined ? `?logs=${traceOpts.logs}` : "";
        const res = await call(`/api/runs/${encodeURIComponent(runId)}/trace${qs}`);
        if (res.status === 404) return undefined;
        const body = await expectOk<{ trace: RunTrace }>(res);
        return body.trace;
      },

      /**
       * Stop a run. Returns false when it already reached a terminal state.
       * Requires the API key.
       */
      async cancel(runId: RunId): Promise<boolean> {
        const res = await call(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
        const body = await expectOk<{ canceled: boolean }>(res);
        return body.canceled;
      },

      /**
       * Start a new run of the same task with the same tags, and return its
       * run ID. Requires the API key. Throws `RunmillClientError` with status
       * 404 when the source run is unknown.
       *
       * Without `payload` the source run's stored payload is reused as it was
       * recorded. With it, the value replaces the payload and is validated
       * against the task's schema, which answers 400 on a mismatch.
       */
      async replay(runId: RunId, replayOpts: { payload?: unknown } = {}): Promise<RunId> {
        const res = await call(`/api/runs/${encodeURIComponent(runId)}/replay`, {
          method: "POST",
          body:
            "payload" in replayOpts
              ? JSON.stringify({ payloadSuperjson: superjson.stringify(replayOpts.payload) })
              : undefined,
        });
        const body = await expectOk<{ runId: RunId }>(res);
        return body.runId;
      },

      /**
       * One page of runs, and `next` to pass as `after` for the rest: set on
       * a full page, and on a short or empty one when the request spent its
       * read budget before reaching the start of the window. Absent at the end.
       */
      async list(listOpts: ClientRunsListOptions = {}): Promise<ClientRunsPage> {
        const params = new URLSearchParams();
        const { scheduleKey, schedule, ...rest } = listOpts;
        for (const [k, v] of Object.entries(rest)) {
          if (v !== undefined) params.set(k, v instanceof Date ? v.toISOString() : String(v));
        }
        if (scheduleKey !== undefined) params.set("schedule", scheduleKey);
        if (schedule !== undefined) {
          params.set("scheduleTask", schedule.task);
          params.set("scheduleId", schedule.id);
        }
        const qs = params.size > 0 ? `?${params}` : "";
        const body = await expectOk<ClientRunsPage>(await call(`/api/runs${qs}`));
        return body.next === undefined ? { runs: body.runs } : { runs: body.runs, next: body.next };
      },
    },

    schedules: {
      /**
       * Schedules defined in code and created at runtime, a page at a time.
       * Pass the returned `cursor` for the next page. With `externalId`, only
       * that owner's dynamic schedules. The first page of a listing that
       * includes code-defined ones also has `removed`: the code-defined
       * schedules the code no longer defines, which a reconcile deactivated,
       * most recent first. Requires the API key.
       */
      async list(
        listOpts: ClientSchedulesListOptions = {}
      ): Promise<{ schedules: ClientSchedule[]; removed?: ClientSchedule[]; cursor?: string }> {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(listOpts)) {
          if (v !== undefined) params.set(k, String(v));
        }
        const qs = params.size > 0 ? `?${params}` : "";
        return expectOk<{ schedules: ClientSchedule[]; removed?: ClientSchedule[]; cursor?: string }>(
          await call(`/api/schedules${qs}`)
        );
      },

      /**
       * One dynamic schedule with its payload, or `undefined` when there is
       * none. Calls take the task id and `{ id }`, as the SDK's
       * `schedules` take the task and `{ id }`.
       */
      async get<I extends ScheduleTaskId<M>>(
        taskId: I,
        ref: ClientScheduleRef
      ): Promise<ClientScheduleDetail<SchedulePayloadFor<M, I>> | undefined> {
        const res = await call(scheduleRoute(taskId, ref.id));
        if (res.status === 404) return undefined;
        return decodeSchedule((await expectOk<{ schedule: RawScheduleDetail }>(res)).schedule);
      },

      /**
       * Create a dynamic schedule, or replace the one with this `id`. Left
       * unset, `active` keeps an existing schedule paused or active.
       */
      async create<I extends ScheduleTaskId<M>>(
        taskId: I,
        createOpts: ClientScheduleCreateOptions<SchedulePayloadFor<M, I>>
      ): Promise<ClientScheduleDetail<SchedulePayloadFor<M, I>>> {
        const { id, payload, ...rest } = createOpts;
        const res = await call(scheduleRoute(taskId, id), {
          method: "PUT",
          body: JSON.stringify({ ...rest, payloadSuperjson: superjson.stringify(payload) }),
        });
        return decodeSchedule((await expectOk<{ schedule: RawScheduleDetail }>(res)).schedule);
      },

      /**
       * Change the fields given and keep the rest; `null` clears `externalId`,
       * `timezone` and `concurrencyKey`. Throws a `RunmillClientError` with
       * status 404 when there is no schedule with this `id`.
       */
      async update<I extends ScheduleTaskId<M>>(
        taskId: I,
        changes: ClientScheduleChanges<SchedulePayloadFor<M, I>>
      ): Promise<ClientScheduleDetail<SchedulePayloadFor<M, I>>> {
        const { id, payload, ...rest } = changes;
        const res = await call(scheduleRoute(taskId, id), {
          method: "PATCH",
          body: JSON.stringify({
            ...rest,
            // Left out and `undefined` both keep it.
            ...(payload !== undefined ? { payloadSuperjson: superjson.stringify(payload) } : {}),
          }),
        });
        return decodeSchedule((await expectOk<{ schedule: RawScheduleDetail }>(res)).schedule);
      },

      /** Stop a dynamic schedule firing. `undefined` when there is none. */
      async pause<I extends ScheduleTaskId<M>>(
        taskId: I,
        ref: ClientScheduleRef
      ): Promise<ClientScheduleDetail<SchedulePayloadFor<M, I>> | undefined> {
        const res = await call(`${scheduleRoute(taskId, ref.id)}/pause`, { method: "POST" });
        if (res.status === 404) return undefined;
        return decodeSchedule((await expectOk<{ schedule: RawScheduleDetail }>(res)).schedule);
      },

      /** Start a paused dynamic schedule again from now. `undefined` when there is none. */
      async resume<I extends ScheduleTaskId<M>>(
        taskId: I,
        ref: ClientScheduleRef
      ): Promise<ClientScheduleDetail<SchedulePayloadFor<M, I>> | undefined> {
        const res = await call(`${scheduleRoute(taskId, ref.id)}/resume`, { method: "POST" });
        if (res.status === 404) return undefined;
        return decodeSchedule((await expectOk<{ schedule: RawScheduleDetail }>(res)).schedule);
      },

      /** Delete a dynamic schedule. True when one existed. */
      async delete(taskId: ScheduleTaskId<M>, ref: ClientScheduleRef): Promise<boolean> {
        const res = await call(scheduleRoute(taskId, ref.id), { method: "DELETE" });
        if (res.status === 404) return false;
        return (await expectOk<{ deleted: boolean }>(res)).deleted;
      },
    },

    queues: {
      /** Every configured queue and every task's default queue. */
      async list(): Promise<ClientQueue[]> {
        const body = await expectOk<{ queues: ClientQueue[] }>(await call("/api/queues"));
        return body.queues;
      },

      /**
       * Stop admitting new runs on a queue. Triggers still enqueue. Throws
       * `RunmillClientError` with status 404 for an unknown queue.
       */
      async pause(name: string): Promise<ClientQueue> {
        const res = await call(`/api/queues/${encodeURIComponent(name)}/pause`, { method: "POST" });
        return (await expectOk<{ queue: ClientQueue }>(res)).queue;
      },

      /** Admit work again, starting with everything already due. */
      async resume(name: string): Promise<ClientQueue> {
        const res = await call(`/api/queues/${encodeURIComponent(name)}/resume`, { method: "POST" });
        return (await expectOk<{ queue: ClientQueue }>(res)).queue;
      },
    },

    batches: {
      /**
       * Batches in this environment, newest first, from the directory hub. A
       * batch is the set of runs one `batch.triggerAndWait` or `batch.trigger`
       * call started. The directory is written best effort and capped, so treat
       * the list as a view rather than a ledger, and read a row's counters as
       * of its last status change rather than as of its last member. Requires
       * the API key.
       */
      async list(listOpts: { limit?: number } = {}): Promise<BatchDirectoryRow[]> {
        const params = new URLSearchParams();
        if (listOpts.limit !== undefined) params.set("limit", String(listOpts.limit));
        const qs = params.size > 0 ? `?${params}` : "";
        return (
          await expectOk<{ batches: BatchDirectoryRow[] }>(await call(`/api/batches${qs}`))
        ).batches;
      },

      /**
       * One batch's headline, its member runs, and its live progress, or
       * `undefined` when no object, no directory row, and no member run carries
       * the id. A batch started moments ago answers from its object, before any
       * member has reached the index; one retention has pruned answers from its
       * directory row with no outcomes left to page. `since` widens the member
       * search only for a batch with neither an object nor a directory row.
       */
      async get(
        batchId: BatchId,
        getOpts: { limit?: number; since?: string | Date } = {}
      ): Promise<ClientBatchDetail | undefined> {
        const params = new URLSearchParams();
        if (getOpts.limit !== undefined) params.set("limit", String(getOpts.limit));
        if (getOpts.since !== undefined) {
          params.set(
            "since",
            getOpts.since instanceof Date ? getOpts.since.toISOString() : getOpts.since
          );
        }
        const qs = params.size > 0 ? `?${params}` : "";
        const res = await call(`/api/batches/${encodeURIComponent(batchId)}${qs}`);
        if (res.status === 404) return undefined;
        return expectOk<ClientBatchDetail>(res);
      },

      /**
       * One page of member outcomes in ordinal order. Pass the returned
       * `cursor` for the next page; its absence means the last page. Outputs
       * arrive SuperJSON-encoded and are decoded here.
       */
      async outcomes(
        batchId: BatchId,
        pageOpts: { cursor?: number; limit?: number } = {}
      ): Promise<BatchOutcomePage> {
        const params = new URLSearchParams();
        if (pageOpts.cursor !== undefined) params.set("cursor", String(pageOpts.cursor));
        if (pageOpts.limit !== undefined) params.set("limit", String(pageOpts.limit));
        const qs = params.size > 0 ? `?${params}` : "";
        const page = await expectOk<BatchOutcomePageRaw>(
          await call(`/api/batches/${encodeURIComponent(batchId)}/outcomes${qs}`)
        );
        return {
          outcomes: page.outcomes.map((row): BatchMemberOutcome => {
            const head = { ordinal: row.ordinal, taskId: row.taskId, runId: row.runId };
            return row.ok
              ? {
                  ...head,
                  ok: true,
                  output: row.outputJson === undefined ? undefined : superjson.parse(row.outputJson),
                }
              : { ...head, ok: false, error: row.error ?? { name: "Error", message: "member failed" } };
          }),
          cursor: page.cursor,
        };
      },
    },

    bulk: {
      /**
       * Replay runs that already exist: either a list of run ids, or every run
       * a filter matches. Returns the action's id as soon as it is recorded;
       * the work happens on the action's own alarm.
       *
       * A filter action pauses at `awaiting-confirmation` holding the true
       * matched count, so `confirm` is what starts it acting. A selection acts
       * straight away. Requires the API key.
       */
      async replay(
        target: RunId[] | { filter: BulkFilter },
        startOpts: { name?: string } = {}
      ): Promise<BulkStartResult> {
        return startBulkAction("replay", target, startOpts.name);
      },

      /**
       * Cancel runs that already exist, in the same two shapes as `replay`. A
       * target that already reached a terminal state is skipped rather than
       * failed. Requires the API key.
       */
      async cancel(
        target: RunId[] | { filter: BulkFilter },
        startOpts: { name?: string } = {}
      ): Promise<BulkStartResult> {
        return startBulkAction("cancel", target, startOpts.name);
      },

      /**
       * One action's live record and a page of its targets, or `undefined`
       * when no action holds the id. Pass the returned `cursor` for the next
       * page.
       */
      async get(bulkId: BulkId, pageOpts: { cursor?: number; limit?: number } = {}): Promise<BulkDetail | undefined> {
        const params = new URLSearchParams();
        if (pageOpts.cursor !== undefined) params.set("cursor", String(pageOpts.cursor));
        if (pageOpts.limit !== undefined) params.set("limit", String(pageOpts.limit));
        const qs = params.size > 0 ? `?${params}` : "";
        const res = await call(`/api/bulk/${encodeURIComponent(bulkId)}${qs}`);
        if (res.status === 404) return undefined;
        return expectOk<BulkDetail>(res);
      },

      /**
       * Actions in the environment, newest first. The directory is written
       * best effort and capped, so treat the list as a view rather than a
       * ledger; `get` is the authority on one action.
       */
      async list(listOpts: { limit?: number } = {}): Promise<BulkDirectoryRow[]> {
        const qs = listOpts.limit !== undefined ? `?limit=${listOpts.limit}` : "";
        const body = await expectOk<{ actions: BulkDirectoryRow[] }>(await call(`/api/bulk${qs}`));
        return body.actions;
      },

      /** Let a filter action act on what it resolved. */
      async confirm(bulkId: BulkId): Promise<BulkRecord> {
        const res = await call(`/api/bulk/${encodeURIComponent(bulkId)}/confirm`, {
          method: "POST",
        });
        return (await expectOk<{ bulk: BulkRecord }>(res)).bulk;
      },

      /**
       * Stop an action. Before it acts this discards it; while it is acting it
       * stops issuing new operations and records the rest as skipped.
       * Operations already issued are not undone.
       */
      async abort(bulkId: BulkId): Promise<BulkRecord> {
        const res = await call(`/api/bulk/${encodeURIComponent(bulkId)}/abort`, { method: "POST" });
        return (await expectOk<{ bulk: BulkRecord }>(res)).bulk;
      },
    },

    environments: {
      /**
       * Start retiring an environment: every object it owns, in the order that
       * keeps a half-deleted run from being re-dispatched. Returns a handle as
       * soon as the work is written down, because the walk runs on its own
       * object and its own alarm rather than inside this request.
       *
       * `confirm` must equal `name`, and destroying the deployment's own
       * production environment needs `iKnowThisIsProduction` as well. A call
       * made while a walk is already running returns that walk's handle with
       * `started: false`. Requires the API key.
       */
      async destroy(
        name: string,
        destroyOpts: {
          confirm: string;
          /** A duration window ending now (`"90d"`), or an absolute start. */
          since?: string | Date;
          /**
           * Visit every index object of the window: slower, and certain to
           * find runs an older Runmill indexed (see `DestroyEnvironmentOptions.full`).
           */
          full?: boolean;
          iKnowThisIsProduction?: boolean;
        }
      ): Promise<DestroyHandle> {
        const res = await call(`/api/environments/${encodeURIComponent(name)}/destroy`, {
          method: "POST",
          body: JSON.stringify({
            confirm: destroyOpts.confirm,
            since: destroyOpts.since,
            full: destroyOpts.full,
            iKnowThisIsProduction: destroyOpts.iKnowThisIsProduction,
          }),
        });
        return expectOk<DestroyHandle>(res);
      },

      /**
       * How far a destroy has got: the phase, the counts by kind, and a cursor
       * while it is still running. `undefined` when this environment was never
       * asked to destroy itself, which is a different answer from a walk that
       * found nothing.
       */
      async destroyStatus(name: string): Promise<DestroyProgress | undefined> {
        const res = await call(`/api/environments/${encodeURIComponent(name)}/destroy`);
        if (res.status === 404) return undefined;
        return (await expectOk<{ destroy: DestroyProgress }>(res)).destroy;
      },
    },

    /**
     * Start one batch of a single task with many payloads. Every payload is
     * validated against the task's schema server side, and a rejection names
     * the positions that failed. Requires the API key or a `trigger:` token.
     */
    async batchTrigger<I extends TaskIds<M> & string>(
      taskId: I,
      payloads: Array<PayloadFor<M, I>>
    ): Promise<BatchTriggerResult> {
      const res = await call(`/api/tasks/${encodeURIComponent(taskId)}/batch-trigger`, {
        method: "POST",
        body: JSON.stringify({ payloadsSuperjson: superjson.stringify(payloads) }),
      });
      return expectOk<BatchTriggerResult>(res);
    },

    metrics: {
      /**
       * Runs by status over the range, bucketed, plus per-task duration
       * percentiles. Requires the API key.
       */
      async runs(metricsOpts: { range?: MetricsRange } = {}): Promise<RunsMetrics> {
        const qs = metricsOpts.range !== undefined ? `?range=${metricsOpts.range}` : "";
        const body = await expectOk<{ metrics: RunsMetrics }>(await call(`/api/metrics/runs${qs}`));
        return body.metrics;
      },

      /** Depth series per queue, shards summed. Requires the API key. */
      async queues(metricsOpts: { range?: MetricsRange } = {}): Promise<QueuesMetrics> {
        const qs = metricsOpts.range !== undefined ? `?range=${metricsOpts.range}` : "";
        const body = await expectOk<{ metrics: QueuesMetrics }>(
          await call(`/api/metrics/queues${qs}`)
        );
        return body.metrics;
      },
    },

    waitpoints: {
      /**
       * Open waitpoint tokens in the environment, newest first: minted,
       * parked on, or holding a completion that arrived before any run waited.
       * Requires the API key. The directory is written best effort and capped,
       * so treat the list as a view rather than a ledger.
       */
      async list(listOpts: { limit?: number } = {}): Promise<WaitpointRow[]> {
        const qs = listOpts.limit !== undefined ? `?limit=${listOpts.limit}` : "";
        const body = await expectOk<{ waitpoints: WaitpointRow[] }>(
          await call(`/api/waitpoints${qs}`)
        );
        return body.waitpoints;
      },

      /**
       * One token's directory row plus whether a completion is buffered for
       * it. Returns `undefined` when the directory does not list the id, which
       * a completed or timed out token also looks like.
       */
      async get(
        tokenId: string
      ): Promise<{ waitpoint: WaitpointRow; buffered: boolean } | undefined> {
        const res = await call(`/api/waitpoints/${encodeURIComponent(tokenId)}`);
        if (res.status === 404) return undefined;
        return expectOk<{ waitpoint: WaitpointRow; buffered: boolean }>(res);
      },

      /**
       * Complete a waitpoint by its stable ID. Every run waiting on it resumes;
       * a completion no waiting run takes is held: for the first run to park
       * on an ID no run has waited on, and on an ID runs have used, only for a
       * run created before it arrived. Returns false only when no waiting run
       * took it and an earlier completion of that ID is still held.
       */
      async complete(tokenId: string, payload: unknown): Promise<boolean> {
        const res = await call(`/api/waitpoints/${encodeURIComponent(tokenId)}/complete`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (res.status === 404) return false;
        await expectOk(res);
        return true;
      },
    },
  };
}

export type RunmillClient<M = Record<string, unknown>> = ReturnType<typeof createClient<M>>;
export type { PublicRun };

type RawScheduleDetail = Omit<ClientScheduleDetail, "payload"> & {
  payload: unknown;
  payloadSuperjson: string;
};

const scheduleRoute = (taskId: string, id: string) =>
  `/api/schedules/${encodeURIComponent(taskId)}/${encodeURIComponent(id)}`;

/** Restore the payload from its SuperJSON form, so a `Date` comes back a `Date`. */
function decodeSchedule<P>(raw: RawScheduleDetail): ClientScheduleDetail<P> {
  const { payloadSuperjson, ...rest } = raw;
  return { ...rest, payload: superjson.parse(payloadSuperjson) as P };
}
