import { defineRunmill, type RunmillClass } from "@runmill/engine/do";
import { checkAuditOptions as resolveAuditOptions } from "./audit";
import {
  EngineError,
  isRole,
  parseDuration,
  validateAlertRules,
  type DurationInput,
  validateIndexConfig,
  type IndexConfig,
  type QueueConfig,
  type RunmillOptions,
  type TaskRegistry,
} from "@runmill/engine";
import { checkJwtSettings } from "./jwt";
import {
  configureSdk,
  DEFAULT_SCHEDULE_MIN_INTERVAL_MS,
  SCHEDULE_MIN_INTERVAL_FLOOR_MS,
  sdkConfig,
} from "./config";
import { runTaskBody } from "./context";
import {
  QueueHandle,
  queueNameOf,
  queueSettingsOf,
  resolveQueueSettings,
  sameRateLimit,
  type QueueSettings,
} from "./queue";
import { resolvePayloadSettings, type PayloadSettings } from "./payloads";
import { registerTasks } from "./registry";
import { ScheduleHandle, registerSchedules } from "./schedule";
import type { AuthOptions } from "./sessions";
import type { TaskHandle } from "./task";

export type { RunmillClass };

export interface RunmillConfig {
  /**
   * Every task and schedule available in this Worker. The engine and HTTP
   * handler resolve task IDs from this list.
   */
  tasks: Array<TaskHandle<any, any>>;
  /**
   * Durable Object namespace binding name. Defaults to `"RUNMILL"`. Without
   * such a binding in `env`, Runmill uses the class this Worker exports under
   * `className` (`ctx.exports`), which is how a `cf` project runs it.
   */
  binding?: string;
  /**
   * The name the Worker's entry module exports this class under. Defaults to
   * `"Runmill"` when `binding` is not given either. With `binding` alone
   * there is no fallback, since `Runmill` may be another class: a second
   * Runmill in a `cf` Worker passes its own `className`. Read only when `env`
   * has no `binding`; `ctx.exports` needs a compatibility date of 2025-11-17
   * or later.
   */
  className?: string;
  /**
   * Queues not attached to a task. Pass `queue()` handles or a map from queue
   * name to config. Task queue handles register automatically.
   */
  queues?: Record<string, QueueSettings> | QueueHandle[];
  index?: IndexConfig;
  /**
   * Dynamic schedules. `minInterval` is the shortest `every` that
   * `schedules.create` accepts: one minute by default, and no lower than one
   * second. Schedules defined in code are not held to it.
   */
  schedules?: { minInterval?: DurationInput };
  /**
   * Sign-in settings for every mount: how long sessions last, and origins
   * besides the mount's own whose pages may send cookie-authenticated writes.
   * A handler's own `auth` wins field by field. `auth.internal` is read from
   * here only: calls through `RunmillInternal` reach no handler.
   */
  auth?: AuthOptions;
  /** Time before Runmill resumes a run with a stale execution lease. Defaults to 60 seconds. */
  leaseTimeoutMs?: number;
  /**
   * Name of the Worker's version metadata binding, which each pass reads to
   * record the deployed version it ran on. Defaults to `"CF_VERSION_METADATA"`.
   * Set it when your Wrangler config already binds version metadata under
   * another name; a Worker can have only one such binding.
   */
  versionBinding?: string;
  /**
   * Retention rules. By default, completed runs remain for 14 days and failed
   * runs for 60 days. `archiveTo` names an R2 binding that receives a summary
   * before deletion.
   */
  retention?: RunmillOptions["retention"];
  /**
   * Named channels and rules for `run.failed`, `schedule.missed`,
   * `queue.depth`, `run.drifted`, `task.missing`, and `engine.fault` events.
   * Runmill emits `run.failed` only after the final attempt, `run.drifted`
   * once per new drift finding on a run, `task.missing` when a queue shard
   * first parks runs of a task nothing deployed serves, and `engine.fault`
   * when the engine finds and corrects an inconsistency in its own state,
   * which is a bug to report. A throttled rule combines repeated events into
   * a digest.
   */
  alerts?: RunmillOptions["alerts"];
  /**
   * R2 storage for payloads, outputs, and step results larger than
   * `threshold` serialized bytes. Without it, a value above the inline limit
   * fails at trigger or persist time.
   */
  payloads?: PayloadSettings;
  /**
   * Number of newest log lines each run keeps. Defaults to 2,000. Older lines
   * drop as new ones arrive; live delivery is never capped.
   */
  logs?: RunmillOptions["logs"];
  /**
   * Number of chunks each stream keeps, counted from the first. Defaults to
   * 10,000. Live delivery is never capped.
   */
  streams?: RunmillOptions["streams"];
  /**
   * Number of newest span rows each run keeps. Defaults to 20,000. Older rows
   * drop as new ones arrive and the trace reports `truncated`.
   */
  trace?: RunmillOptions["trace"];
  /**
   * Batch pacing: members per append call (1,000) and members created per
   * drain tick (100). Neither caps how large a batch may be; both decide how
   * the work is spread out.
   */
  batch?: RunmillOptions["batch"];
  /**
   * Bulk action pacing: index targets scanned per resolve tick
   * (`resolveSlice`, 8), targets canceled or replayed per drain tick
   * (`actChunk`, 100), and how many of those are in flight at once
   * (`actConcurrency`, 16). None caps how many runs an action may cover;
   * they decide how the work is spread out. `actChunk` is at most 166;
   * `actConcurrency` above `actChunk` acts like `actChunk`.
   */
  bulk?: RunmillOptions["bulk"];
  /**
   * Apps that serve task code over HTTP need no configuration here: they
   * register themselves through the handler. This option only tunes how the
   * engine reaches them, and it exists so tests can run an app in process.
   */
  apps?: RunmillOptions["apps"];
  /**
   * How often a queue shard holding `pending-version` runs checks whether
   * their task is back: a minute after a task's first run parks there,
   * doubling to once an hour, and hourly for as long as such runs remain. A
   * deploy the queue sees and an app registration that serves the task wake
   * them sooner, whatever this says.
   */
  pendingVersion?: RunmillOptions["pendingVersion"];
}

/**
 * Build the Durable Object class registered under the Runmill binding.
 *
 *   export const Runmill = createRunmill({ tasks: [sendReceipt, importCsv] });
 */
export function createRunmill<Env = unknown>(config: RunmillConfig): RunmillClass<Env> {
  const binding = config.binding ?? "RUNMILL";
  // A binding named without a class gets no fallback to ctx.exports: the
  // default export may be another Runmill class in the same Worker.
  const className = config.className ?? (config.binding === undefined ? "Runmill" : undefined);
  // Validate before anything registers, so a rejected config leaves no
  // partially registered deployment behind.
  const payloads =
    config.payloads === undefined ? undefined : resolvePayloadSettings(config.payloads);
  validateAlertRules(config.alerts?.rules ?? []);
  validateIndexConfig(config.index);
  const scheduleMinIntervalMs = resolveScheduleMinInterval(config.schedules?.minInterval);
  const internal = config.auth?.internal;
  if (
    internal !== undefined &&
    internal !== false &&
    (typeof internal !== "object" || internal === null || !isRole((internal as { role?: unknown }).role))
  ) {
    throw new EngineError(
      `auth.internal must be { role: "viewer" | "operator" | "admin" } or false (got ${JSON.stringify(internal)}); ` +
        "there is no default role"
    );
  }
  registerTasks(config.tasks);
  registerSchedules(config.tasks.filter((t): t is ScheduleHandle<any> => t instanceof ScheduleHandle));

  // Merge queue declarations from tasks with explicit config. Reject two
  // declarations that assign different limits to the same name.
  const queues: Record<string, QueueConfig> = Array.isArray(config.queues)
    ? Object.fromEntries(config.queues.map((h) => [h.name, resolveQueueSettings(h.name, h.def)]))
    : Object.fromEntries(
        Object.entries(config.queues ?? {}).map(([name, settings]) => [
          name,
          resolveQueueSettings(name, settings),
        ])
      );
  const queueNames = new Set<string>(Object.keys(queues));
  for (const handle of config.tasks) {
    const input = handle.def.queue;
    if (input === undefined) continue;
    const name = queueNameOf(input, handle.id);
    queueNames.add(name);
    const declared = resolveQueueSettings(name, queueSettingsOf(input));
    const existing = queues[name];
    if (declared.concurrency !== undefined) {
      if (existing?.concurrency !== undefined && existing.concurrency !== declared.concurrency) {
        throw new EngineError(
          `queue "${name}" configured with conflicting concurrency (${existing.concurrency} vs ${declared.concurrency})`
        );
      }
      queues[name] = { ...queues[name], concurrency: declared.concurrency };
    }
    if (declared.shards !== undefined) {
      if (existing?.shards !== undefined && existing.shards !== declared.shards) {
        throw new EngineError(
          `queue "${name}" configured with conflicting shards (${existing.shards} vs ${declared.shards})`
        );
      }
      queues[name] = { ...queues[name], shards: declared.shards };
    }
    if (declared.rateLimit !== undefined) {
      if (existing?.rateLimit !== undefined && !sameRateLimit(existing.rateLimit, declared.rateLimit)) {
        throw new EngineError(`queue "${name}" configured with conflicting rate limits`);
      }
      queues[name] = { ...queues[name], rateLimit: declared.rateLimit };
    }
  }

  if (config.auth?.dataRole !== undefined && !isRole(config.auth.dataRole)) {
    throw new EngineError(
      `auth.dataRole must be "viewer", "operator" or "admin" (got ${JSON.stringify(config.auth.dataRole)})`
    );
  }
  if (config.auth?.envKey !== undefined && typeof config.auth.envKey !== "boolean") {
    throw new EngineError(`auth.envKey must be true or false (got ${JSON.stringify(config.auth.envKey)})`);
  }
  // A jwt configuration that breaks a rule is refused here, when the Worker
  // loads, with a message that names the rule. A function is called, and
  // checked, on the first request, with the Worker's env.
  checkJwtSettings(config.auth?.jwt);
  // A bad audit setting is refused now, with a message that names it.
  if (config.auth?.audit !== undefined && config.auth.audit !== false) resolveAuditOptions(config.auth.audit);
  configureSdk({
    binding,
    className,
    queues: [...queueNames],
    queueConfigs: queues,
    index: config.index,
    scheduleMinIntervalMs,
    payloadSpill: payloads !== undefined,
    versionBinding: config.versionBinding,
    appsFetch: config.apps?.fetch,
    auth: config.auth,
    alertChannels: Object.entries(config.alerts?.channels ?? {}).map(([name, channel]) => ({
      name,
      type: channel.type,
    })),
  });

  const registry: TaskRegistry = {};
  for (const handle of config.tasks) {
    if (registry[handle.id]) {
      throw new EngineError(`duplicate task id "${handle.id}"`);
    }
    const run = handle.def.run;
    registry[handle.id] = {
      id: handle.id,
      queue: handle.def.queue !== undefined ? queueNameOf(handle.def.queue, handle.id) : undefined,
      retry: handle.def.retry,
      retention: handle.def.retention,
      dataRole: handle.def.dataRole,
      // Task handles read this context when `triggerAndWait` omits a context argument.
      run: (payload, ctx) => runTaskBody(ctx, payload, run),
    };
  }
  return defineRunmill<Env>(registry, {
    dataRole: config.auth?.dataRole,
    envKey: config.auth?.envKey,
    binding,
    className,
    queues,
    index: config.index,
    leaseTimeoutMs: config.leaseTimeoutMs,
    versionBinding: config.versionBinding,
    retention: config.retention,
    alerts: config.alerts,
    payloads,
    logs: config.logs,
    streams: config.streams,
    trace: config.trace,
    batch: config.batch,
    bulk: config.bulk,
    apps: config.apps,
    pendingVersion: config.pendingVersion,
    // The schedule object holds dynamic schedules to the same floor the SDK
    // checks, read live so the two can never disagree.
    schedules: {
      get minIntervalMs() {
        return sdkConfig().scheduleMinIntervalMs;
      },
    },
  });
}

/** The interval floor for dynamic schedules, checked before anything registers. */
function resolveScheduleMinInterval(input: DurationInput | undefined): number {
  if (input === undefined) return DEFAULT_SCHEDULE_MIN_INTERVAL_MS;
  let ms: number;
  try {
    ms = parseDuration(input);
  } catch (err) {
    throw new EngineError(
      `schedules.minInterval: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!Number.isFinite(ms) || ms < SCHEDULE_MIN_INTERVAL_FLOOR_MS) {
    throw new EngineError(
      `schedules.minInterval must be at least ${SCHEDULE_MIN_INTERVAL_FLOOR_MS} ms (got ${ms} ms)`
    );
  }
  return ms;
}
