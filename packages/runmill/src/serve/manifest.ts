/**
 * What an app tells the engine about the tasks it serves. Built from the
 * same task handles the Worker would register, so a task moves between the
 * two by moving its import.
 */
import {
  EngineError,
  type AppManifest,
  type AppTaskManifest,
  type QueueConfig,
  type RetryOptions,
  parseDuration,
} from "@runmill/engine";
import { engineError, engineFetch, type AppConfig } from "../app";
import { resolveEnvInfo, type EnvInfo } from "../env";
import { sdkConfig } from "../config";
import { queueNameOf, queueSettingsOf, resolveQueueSettings, sameRateLimit } from "../queue";
import { ScheduleHandle } from "../schedule";
import { TaskHandle } from "../task";

/** Task handles from an array or a module namespace such as `import * as jobs`. */
export function collectTasks(input: unknown): Array<TaskHandle<any, any>> {
  const values = Array.isArray(input) ? input : Object.values(input as Record<string, unknown>);
  const handles: Array<TaskHandle<any, any>> = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!(value instanceof TaskHandle)) continue;
    if (seen.has(value.id)) throw new EngineError(`duplicate task id "${value.id}"`);
    seen.add(value.id);
    handles.push(value);
  }
  return handles;
}

/**
 * The budget of a task's retry options, for the engine: `onError` runs
 * in the app's pass, and a `retry` that held only it is none.
 */
function retryBudget(retry: RetryOptions | undefined): RetryOptions | undefined {
  if (retry === undefined) return undefined;
  const { onError: _onError, ...budget } = retry;
  return Object.keys(budget).length > 0 ? budget : undefined;
}

/**
 * Refuse a task that sets its own `retention`. An app's runs settle in the
 * engine Worker, whose registry does not hold the app's tasks, so the period
 * would be silently ignored. Called once where an app's tasks are collected
 * (`createServeHandler`, `connect`), so the module fails as it loads.
 */
export function refuseAppRetention(handles: Array<TaskHandle<any, any>>): void {
  for (const handle of handles) {
    if (handle.def.retention !== undefined) {
      throw new EngineError(
        `task "${handle.id}": retention is not supported on a task an app serves; ` +
          `its runs use the engine Worker's createRunmill({ retention })`
      );
    }
  }
}

/** Whether the manifest of these handles depends on the engine's environment. */
function hasGatedSchedule(handles: Array<TaskHandle<any, any>>): boolean {
  return handles.some((h) => h instanceof ScheduleHandle && h.scheduleDef.enabled !== undefined);
}

/**
 * The environment a schedule's `enabled` predicate sees in a manifest: the
 * engine's name, as `reconcileSchedules` would present it to code in the
 * Worker, with the app's own variables. Without `engineEnv` the app's own
 * environment stands in.
 */
export function manifestEnv(vars: Record<string, unknown>, engineEnv?: string): EnvInfo {
  return resolveEnvInfo(engineEnv === undefined ? vars : { ...vars, RUNMILL_ENV: engineEnv });
}

/**
 * The environment to build a registration's manifest for. The engine is
 * asked its name only when a schedule has an `enabled` predicate, so an app
 * without one registers with the same single request as before.
 */
export async function registrationEnv(app: AppConfig, handles: Array<TaskHandle<any, any>>): Promise<EnvInfo> {
  if (!hasGatedSchedule(handles)) return manifestEnv(app.vars);
  const res = await engineFetch(app, "/api/environment");
  if (!res.ok) throw await engineError(res, `reading the engine's environment for app "${app.app}"`);
  return manifestEnv(app.vars, ((await res.json()) as { name: string }).name);
}

export function buildManifest(
  handles: Array<TaskHandle<any, any>>,
  info: { app: string; url: string; deploymentId?: string; branch?: string; sdk?: string },
  env: EnvInfo
): AppManifest {
  const queues: Record<string, QueueConfig> = {};
  const tasks: AppTaskManifest[] = [];
  for (const handle of handles) {
    const queue = queueNameOf(handle.def.queue, handle.id);
    const declared = resolveQueueSettings(queue, queueSettingsOf(handle.def.queue));
    const existing = queues[queue];
    if (existing) {
      if (
        (declared.concurrency !== undefined &&
          existing.concurrency !== undefined &&
          declared.concurrency !== existing.concurrency) ||
        (declared.shards !== undefined && existing.shards !== undefined && declared.shards !== existing.shards) ||
        (declared.rateLimit !== undefined &&
          existing.rateLimit !== undefined &&
          !sameRateLimit(declared.rateLimit, existing.rateLimit))
      ) {
        throw new EngineError(`queue "${queue}" is declared with conflicting limits`);
      }
    }
    const merged: QueueConfig = { ...existing, ...declared };
    if (Object.keys(merged).length > 0) queues[queue] = merged;
    const task: AppTaskManifest = {
      id: handle.id,
      kind: handle instanceof ScheduleHandle ? "schedule" : "task",
      queue,
      queueConfig: Object.keys(declared).length > 0 ? declared : undefined,
      retry: retryBudget(handle.def.retry),
      hasSchema: handle.def.schema !== undefined,
    };
    // The task's own, or the app's `createRunmill` default; absent leaves the
    // engine's default to apply.
    const dataRole = handle.def.dataRole ?? sdkConfig().auth?.dataRole;
    if (dataRole !== undefined) task.dataRole = dataRole;
    if (handle instanceof ScheduleHandle) {
      const def = handle.scheduleDef;
      task.schedule = {
        cron: def.cron,
        everyMs: def.every === undefined ? undefined : parseDuration(def.every),
        timezone: def.timezone,
      };
      if (def.enabled) task.schedule.active = handle.isEnabledIn(env);
    }
    tasks.push(task);
  }
  return {
    version: 1,
    app: info.app,
    url: info.url,
    deploymentId: info.deploymentId,
    branch: info.branch,
    sdk: info.sdk,
    tasks,
    queues,
  };
}
