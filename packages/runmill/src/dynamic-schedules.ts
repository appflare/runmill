/**
 * Create recurring runs at runtime for an existing task: one schedule per
 * thing your users schedule. Each schedule is its own object, keyed by the
 * task and an `id` you choose, so creating the same `id` again updates it.
 * Each tick enqueues a run of the task with the stored payload.
 *
 * `externalId` is a separate, optional owner label (a user or org id). Many
 * schedules can share one, and `list({ externalId })` returns them.
 */
import superjson from "superjson";
import {
  EngineError,
  MAX_INLINE_BYTES,
  PayloadTooLargeError,
  SCHEDULE_DIR_SHARDS,
  SCHEDULE_LIST_LIMIT_MAX,
  compareScheduleCursor,
  formatDuration,
  parseDuration,
  retryDOCall,
  scheduleDOName,
  scheduleOwnerDOName,
  scheduleShardDOName,
  type DurationInput,
  type ScheduleDirCursor,
  scheduleDirNextRun,
  type ScheduleChanges,
  type ScheduleDirRow,
  type ScheduleState,
  validateRecurrence,
  validateRunLabels,
  validateScheduleIds,
} from "@runmill/engine";
import { resolveTarget } from "./env";
import { sdkConfig } from "./config";
import { queueNameOf } from "./queue";
import { parseTaskPayload, type TaskHandle } from "./task";

export interface DynamicScheduleOptions<P> {
  /**
   * Your id for this schedule, unique within the task. Creating with an `id`
   * that exists updates that schedule.
   */
  id: string;
  /**
   * Owner label, such as a user or org id. Not unique: many schedules can
   * share one, and `schedules.list({ externalId })` returns them. Creating
   * again without it clears it.
   */
  externalId?: string;
  cron?: string;
  /**
   * Run interval. Pass either `cron` or `every`, but not both. Shorter than
   * the instance's `schedules.minInterval` (one minute unless configured) is
   * refused.
   */
  every?: DurationInput;
  timezone?: string;
  /** Payload passed to the task on each tick. Validated by the task's schema, if it has one. */
  payload: P;
  /**
   * Whether the schedule fires. Creating a new schedule with `false` creates
   * it paused. Left unset, a new schedule is active and an existing one keeps
   * whatever it was, so updating a paused schedule does not resume it.
   */
  active?: boolean;
  /** Tags on every run the schedule creates. Same limits as a trigger's. */
  tags?: string[];
  /**
   * Concurrency key on every run the schedule creates. Pass the owner's id to
   * give each owner a lane of its own, so one owner's backlog cannot hold up
   * another's.
   */
  concurrencyKey?: string;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

/**
 * What `schedules.update` changes. A field left out, or passed as
 * `undefined`, keeps its value; `null` clears `externalId`, `timezone` and
 * `concurrencyKey`. Passing `cron` or `every` replaces the recurrence,
 * whichever of the two the schedule had. A schedule always has a payload:
 * `payload: null` stores `null` as it, which the task then receives (and its
 * schema must accept), the same as `"payload": null` over HTTP.
 */
export interface DynamicScheduleChanges<P> {
  /** The schedule to change. */
  id: string;
  externalId?: string | null;
  cron?: string;
  every?: DurationInput;
  timezone?: string | null;
  payload?: P;
  /** `false` pauses, `true` resumes, as `pause` and `resume` do. */
  active?: boolean;
  tags?: string[];
  concurrencyKey?: string | null;
  env?: unknown;
}

/** `schedules.update` found no schedule with that `id`. */
export class ScheduleNotFoundError extends EngineError {
  override readonly name = "ScheduleNotFoundError";
}

/** One dynamic schedule as `list` returns it. */
export interface DynamicSchedule {
  id: string;
  taskId: string;
  /**
   * The schedule's key, `<task id>::<id>`: what `runs.list({ scheduleKey })`
   * and `ctx.schedule.key` carry for its runs.
   */
  key: string;
  externalId?: string;
  active: boolean;
  cron?: string;
  /** The interval as a duration string `create` and `update` take back, such as `"1h"`. */
  every?: string;
  /** The interval in milliseconds. */
  everyMs?: number;
  timezone?: string;
  /** Next tick. Undefined while paused. */
  nextRunAt?: Date;
  createdAt: Date;
  /** Last create, update, pause or resume. */
  updatedAt: Date;
}

/** One dynamic schedule as `create`, `get`, `pause` and `resume` return it. */
export interface DynamicScheduleDetail<P = unknown> extends DynamicSchedule {
  payload: P;
  tags: string[];
  concurrencyKey?: string;
  /**
   * The time of the last tick that fired: when it was scheduled for, which
   * is what `ctx.schedule.scheduledAt` was in its run, not when the run
   * started. Undefined until one has.
   */
  lastScheduledAt?: Date;
  /**
   * The payload's copy in R2 (kept there above the spill threshold) is gone:
   * `payload` is undefined, and the schedule fires nothing, reporting
   * `schedule.missed` once, until `update` gives it a payload again.
   */
  payloadMissing?: boolean;
}

export interface SchedulesListOptions {
  /** Only this owner's schedules: one read of one object. */
  externalId?: string;
  /** Only this task's schedules. A task handle or a task id. */
  task?: AnyTask;
  /** Rows per page. Defaults to 100, at most 500. */
  limit?: number;
  /** `cursor` from the previous page. */
  cursor?: string;
  env?: unknown;
}

export interface SchedulesPage {
  /** In task id order, then schedule id order. */
  schedules: DynamicSchedule[];
  /** Pass to the next call for the next page. Absent on the last page. */
  cursor?: string;
}

export interface ScheduleRef {
  /** The schedule's `id`, as given to `create`. */
  id: string;
  env?: unknown;
}

interface DynScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    cron?: string;
    everyMs?: number;
    timezone?: string;
    active?: boolean;
    payloadJson?: string;
    id: string;
    externalId?: string;
    tags?: string[];
    concurrencyKey?: string;
  }): Promise<ScheduleState>;
  updateSchedule(args: { env: string; key: string; changes: ScheduleChanges }): Promise<ScheduleState>;
  scheduleState(): Promise<ScheduleState>;
  setScheduleActive(args: { active: boolean }): Promise<ScheduleState>;
  deleteSchedule(): Promise<boolean>;
}

interface ScheduleDirListStub {
  scheduleDirList(args: {
    env: string;
    role: "schedowner" | "schedshard";
    key: string;
    taskId?: string;
    after?: ScheduleDirCursor;
    limit?: number;
  }): Promise<ScheduleDirRow[]>;
}

/** A task handle, or a task id for a task this code has no handle for. */
type AnyTask = TaskHandle<never, unknown> | TaskHandle<any, any> | string;

const taskIdOf = (task: AnyTask): string => (typeof task === "string" ? task : task.id);

/** Object key of a dynamic schedule. */
const keyOf = (taskId: string, id: string) => `${taskId}::${id}`;

/** The schedule's `id`, refused when a caller without types left it out. */
function requireId(method: string, taskId: string, opts: { id?: unknown }): string {
  if (typeof opts.id === "string" && opts.id.length > 0) return opts.id;
  throw new EngineError(`schedules.${method}("${taskId}"): pass the schedule's \`id\`.`);
}

function stubFor(ns: DurableObjectNamespace, envName: string, taskId: string, id: string) {
  return ns.get(ns.idFromName(scheduleDOName(envName, keyOf(taskId, id)))) as unknown as DynScheduleStub;
}

function toDetail<P>(state: ScheduleState): DynamicScheduleDetail<P> {
  return {
    ...toRow({
      id: state.id!,
      taskId: state.taskId!,
      externalId: state.externalId,
      active: state.active,
      cron: state.cron,
      everyMs: state.everyMs,
      timezone: state.timezone,
      createdAt: state.createdAt ?? 0,
      updatedAt: state.updatedAt ?? 0,
    }, state.nextTick),
    payload: (state.payloadJson === undefined ? undefined : superjson.parse(state.payloadJson)) as P,
    tags: state.tags ?? [],
    concurrencyKey: state.concurrencyKey,
    lastScheduledAt: state.lastTick === undefined ? undefined : new Date(state.lastTick),
    ...(state.payloadMissing ? { payloadMissing: true } : {}),
  };
}

/** `nextRunAt` is the object's own when it was read, or the listing's working out. */
function toRow(row: Omit<ScheduleDirRow, "anchor">, nextRunAt: number | undefined): DynamicSchedule {
  return {
    id: row.id,
    taskId: row.taskId,
    key: keyOf(row.taskId, row.id),
    externalId: row.externalId,
    active: row.active,
    cron: row.cron,
    every: row.everyMs === undefined ? undefined : formatDuration(row.everyMs),
    everyMs: row.everyMs,
    timezone: row.timezone,
    nextRunAt: nextRunAt === undefined ? undefined : new Date(nextRunAt),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

/** Whether a stored state is a dynamic schedule that exists. */
function isLive(state: ScheduleState, taskId: string): boolean {
  // Deleted and unconfigured schedules have no task ID, and code-defined ones
  // have no id.
  return state.taskId === taskId && state.id !== undefined;
}

const isUninitialized = (err: unknown) =>
  err instanceof Error && err.message.includes("not initialized");

export const schedules = {
  /**
   * Create a schedule, or update the one with this `id`. Every field is
   * replaced by what this call passes, except `active`: left unset, an
   * existing schedule keeps its paused or active state. An update with the
   * same recurrence and time zone keeps the next tick; a new recurrence or
   * time zone, or a resume through `active: true`, restarts it from now.
   * Returns the schedule as `get` would.
   */
  async create<P>(
    handle: TaskHandle<P, unknown>,
    opts: DynamicScheduleOptions<P>
  ): Promise<DynamicScheduleDetail<P>> {
    const id = requireId("create", handle.id, opts as { id?: unknown });
    const everyMs = opts.every === undefined ? undefined : parseDuration(opts.every);
    // The same check the schedule object makes before it stores anything,
    // made here first so its error is an `EngineError` in the caller's hands
    // rather than one that lost its class crossing to the object.
    validateRecurrence(
      { cron: opts.cron, everyMs, timezone: opts.timezone },
      {
        what: `schedules.create("${handle.id}")`,
        exactlyOne: true,
        minIntervalMs: sdkConfig().scheduleMinIntervalMs,
      }
    );
    validateScheduleIds({ id, externalId: opts.externalId }, `schedules.create("${handle.id}")`);
    validateRunLabels(opts.tags, opts.concurrencyKey);
    const payloadJson = await schedulePayloadJson(handle, opts.payload, "create");
    const { envName, ns } = resolveTarget(opts.env, "schedules");
    const state = await retryDOCall(() =>
      stubFor(ns, envName, handle.id, id).configureSchedule({
        env: envName,
        key: keyOf(handle.id, id),
        taskId: handle.id,
        queue: queueNameOf(handle.def.queue, handle.id),
        cron: opts.cron,
        everyMs,
        timezone: opts.timezone,
        active: opts.active,
        payloadJson,
        id,
        externalId: opts.externalId,
        tags: opts.tags,
        concurrencyKey: opts.concurrencyKey,
      })
    );
    return toDetail<P>(state);
  },

  /**
   * Change some of a schedule's fields and keep the rest, in one step of the
   * schedule's object, so two updates of different fields both land. Fields
   * are checked as `create` checks them. The next tick is kept unless the
   * recurrence or the time zone changes, or `active: true` resumes it.
   * Throws `ScheduleNotFoundError` when there is no schedule with this `id`.
   */
  async update<P>(
    handle: TaskHandle<P, unknown>,
    changes: DynamicScheduleChanges<P>
  ): Promise<DynamicScheduleDetail<P>> {
    const what = `schedules.update("${handle.id}")`;
    const id = requireId("update", handle.id, changes as { id?: unknown });
    const everyMs = changes.every === undefined ? undefined : parseDuration(changes.every);
    validateRecurrence(
      { cron: changes.cron, everyMs, timezone: changes.timezone ?? undefined },
      { what, partial: true, minIntervalMs: sdkConfig().scheduleMinIntervalMs }
    );
    validateScheduleIds({ id, externalId: changes.externalId ?? undefined }, what);
    validateRunLabels(changes.tags, changes.concurrencyKey ?? undefined);
    const scheduleChanges: ScheduleChanges = {
      cron: changes.cron,
      everyMs,
      timezone: changes.timezone,
      active: changes.active,
      externalId: changes.externalId,
      tags: changes.tags,
      concurrencyKey: changes.concurrencyKey,
      // Left out and `undefined` both keep it; `null` is a payload like any other.
      ...(changes.payload !== undefined
        ? { payloadJson: await schedulePayloadJson(handle, changes.payload, "update") }
        : {}),
    };
    const { envName, ns } = resolveTarget(changes.env, "schedules");
    const state = await retryDOCall(() =>
      stubFor(ns, envName, handle.id, id).updateSchedule({
        env: envName,
        key: keyOf(handle.id, id),
        changes: scheduleChanges,
      })
    );
    if (!isLive(state, handle.id)) {
      throw new ScheduleNotFoundError(`${what}: no schedule with id "${id}"`);
    }
    return toDetail<P>(state);
  },

  /** One schedule with its payload, or undefined when there is none with this `id`. */
  async get<P = unknown>(
    handle: AnyTask,
    opts: ScheduleRef
  ): Promise<DynamicScheduleDetail<P> | undefined> {
    const taskId = taskIdOf(handle);
    const id = requireId("get", taskId, opts as { id?: unknown });
    const { envName, ns } = resolveTarget(opts.env, "schedules");
    try {
      const state = await retryDOCall(() => stubFor(ns, envName, taskId, id).scheduleState());
      return isLive(state, taskId) ? toDetail<P>(state) : undefined;
    } catch (err) {
      if (isUninitialized(err)) return undefined;
      throw err;
    }
  },

  /**
   * Stop a schedule firing until `resume`. Nothing fires while it is paused
   * and no tick in that span is reported missed. Returns undefined when there
   * is no schedule with this `id`; pausing a paused schedule changes nothing.
   */
  async pause<P = unknown>(
    handle: AnyTask,
    opts: ScheduleRef
  ): Promise<DynamicScheduleDetail<P> | undefined> {
    return setActive<P>("pause", handle, opts, false);
  },

  /**
   * Start a paused schedule again. The next tick is the first one after now:
   * an interval counts from the resume, a cron fires at its next match.
   */
  async resume<P = unknown>(
    handle: AnyTask,
    opts: ScheduleRef
  ): Promise<DynamicScheduleDetail<P> | undefined> {
    return setActive<P>("resume", handle, opts, true);
  },

  /** Delete a schedule. True when one existed. */
  async delete(handle: AnyTask, opts: ScheduleRef): Promise<boolean> {
    const taskId = taskIdOf(handle);
    const id = requireId("delete", taskId, opts as { id?: unknown });
    const { envName, ns } = resolveTarget(opts.env, "schedules");
    try {
      return await retryDOCall(() => stubFor(ns, envName, taskId, id).deleteSchedule());
    } catch (err) {
      if (isUninitialized(err)) return false;
      throw err;
    }
  },

  /**
   * Dynamic schedules a page at a time, in task id then schedule id order.
   * With `externalId`, one owner's schedules, read from that owner's
   * directory alone. Without it, every schedule, or one task's, read from
   * each directory shard and merged. Pass the returned `cursor` for the next
   * page; rows created after the cursor's position appear on later pages, and
   * no row is returned twice.
   *
   * A schedule reaches the listing a moment after `create` returns at the
   * latest, and every row is sent until it lands, so a listing shortly after
   * a change shows it.
   */
  async list(opts: SchedulesListOptions = {}): Promise<SchedulesPage> {
    const limit = opts.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > SCHEDULE_LIST_LIMIT_MAX) {
      throw new EngineError(`schedules.list: limit must be a whole number from 1 to ${SCHEDULE_LIST_LIMIT_MAX}`);
    }
    if (opts.externalId !== undefined && (typeof opts.externalId !== "string" || opts.externalId === "")) {
      throw new EngineError("schedules.list: externalId must be a non-empty string");
    }
    const taskId = opts.task === undefined ? undefined : typeof opts.task === "string" ? opts.task : opts.task.id;
    const after = opts.cursor === undefined ? undefined : decodeCursor(opts.cursor);
    const { envName, ns } = resolveTarget(opts.env, "schedules");
    // One more than the page, so a full page knows whether anything follows.
    const ask = { env: envName, taskId, after, limit: limit + 1 };
    const list = (name: string, role: "schedowner" | "schedshard", key: string) =>
      retryDOCall(() =>
        (ns.get(ns.idFromName(name)) as unknown as ScheduleDirListStub).scheduleDirList({ ...ask, role, key })
      );
    let rows: ScheduleDirRow[];
    if (opts.externalId !== undefined) {
      rows = await list(scheduleOwnerDOName(envName, opts.externalId), "schedowner", opts.externalId);
    } else {
      const pages = await Promise.all(
        Array.from({ length: SCHEDULE_DIR_SHARDS }, (_, i) =>
          list(scheduleShardDOName(envName, i), "schedshard", String(i))
        )
      );
      // Each shard's page is sorted and starts after the cursor, so the first
      // `limit` of their merge are the next `limit` overall.
      rows = pages.flat().sort((a, b) => compareScheduleCursor(a, b));
    }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    // The next run is worked out here, for the rows this page returns, not by
    // each shard for every row it sent.
    const now = Date.now();
    return {
      schedules: page.map((row) => toRow(row, scheduleDirNextRun(row, now))),
      cursor: rows.length > limit && last ? encodeCursor({ taskId: last.taskId, id: last.id }) : undefined,
    };
  },
};

/**
 * A schedule's payload as it is stored: checked once against the task's
 * schema, the way a trigger checks its own, rather than failing every tick
 * that enqueues it, and held to a trigger payload's size limit. Without an R2
 * binding for large payloads that is what the schedule object can store
 * inline; with one, the object keeps a large payload in R2.
 */
async function schedulePayloadJson<P>(
  handle: TaskHandle<P, unknown>,
  input: unknown,
  method: "create" | "update"
): Promise<string> {
  const payload = handle.def.schema ? await parseTaskPayload(handle.def.schema, input, handle.id) : input;
  const payloadJson = superjson.stringify(payload);
  if (!sdkConfig().payloadSpill) {
    const bytes = new TextEncoder().encode(payloadJson).byteLength;
    if (bytes > MAX_INLINE_BYTES) {
      throw new PayloadTooLargeError(
        `schedules.${method}("${handle.id}"): payload of ${bytes} bytes exceeds the ${MAX_INLINE_BYTES} byte ` +
          `limit for inline storage. Set payloads: { spillTo: "<R2 binding>" } to keep large values in R2`
      );
    }
  }
  return payloadJson;
}

async function setActive<P>(
  method: "pause" | "resume",
  handle: AnyTask,
  opts: ScheduleRef,
  active: boolean
): Promise<DynamicScheduleDetail<P> | undefined> {
  const taskId = taskIdOf(handle);
  const id = requireId(method, taskId, opts as { id?: unknown });
  const { envName, ns } = resolveTarget(opts.env, "schedules");
  try {
    const state = await retryDOCall(() => stubFor(ns, envName, taskId, id).setScheduleActive({ active }));
    return isLive(state, taskId) ? toDetail<P>(state) : undefined;
  } catch (err) {
    if (isUninitialized(err)) return undefined;
    throw err;
  }
}

/** A cursor is the last row's key, opaque to the caller. */
function encodeCursor(c: ScheduleDirCursor): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([c.taskId, c.id]))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeCursor(cursor: string): ScheduleDirCursor {
  try {
    const b64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const [taskId, id] = JSON.parse(new TextDecoder().decode(bytes)) as unknown[];
    if (typeof taskId === "string" && typeof id === "string") return { taskId, id };
  } catch {
    // Reported below.
  }
  throw new EngineError("schedules.list: cursor is not one this API returned");
}
