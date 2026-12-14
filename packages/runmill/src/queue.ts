/**
 * Named queue configuration shared by tasks. A task may use a `QueueHandle`,
 * a queue name, or an inline queue definition. `createRunmill` registers
 * queue handles attached to tasks.
 */
import {
  EngineError,
  MAX_QUEUE_SHARDS,
  parseDuration,
  type DurationInput,
  type QueueConfig,
} from "@runmill/engine";
import { sdkConfig } from "./config";

export interface QueueRateLimit {
  /** Runs admitted per window. At least 1. */
  max: number;
  /** Window length, e.g. `"1m"` or `60_000`. */
  per: DurationInput;
}

/** Queue settings without a name, as used by `createRunmill({ queues })`. */
export interface QueueSettings {
  /** Maximum running tasks on this queue. Waiting runs release their slots. */
  concurrency?: number;
  /**
   * Ceiling on how fast the queue starts new runs. The window covers the whole
   * queue, so lanes share it.
   */
  rateLimit?: QueueRateLimit;
  /**
   * Spread the queue across this many Durable Objects. Defaults to 1. Each
   * shard enforces its share of `concurrency` and `rateLimit.max`, and a
   * concurrency key always lands on one shard.
   */
  shards?: number;
}

export interface QueueDef extends QueueSettings {
  name: string;
}

export class QueueHandle {
  constructor(readonly def: QueueDef) {
    if (!def.name) throw new EngineError("queue() requires a name");
  }

  get name(): string {
    return this.def.name;
  }
}

export function queue(def: QueueDef): QueueHandle {
  return new QueueHandle(def);
}

/** Values accepted by `TaskDef.queue`. */
export type QueueInput =
  | string // Configured queue name.
  | QueueHandle // Shared queue definition.
  | ({ name?: string } & QueueSettings); // Inline queue for this task.

/** Resolve the queue name. Tasks default to a queue named after their ID. */
export function queueNameOf(input: QueueInput | undefined, taskId: string): string {
  if (input === undefined) return taskId;
  if (typeof input === "string") return input;
  if (input instanceof QueueHandle) return input.name;
  return input.name ?? taskId;
}

/** Read the settings declared on a queue handle or inline queue. */
export function queueSettingsOf(input: QueueInput | undefined): QueueSettings {
  if (input === undefined || typeof input === "string") return {};
  if (input instanceof QueueHandle) return input.def;
  return input;
}

/**
 * Convert declared settings into the millisecond form the engine stores.
 * Nonsense limits fail at `createRunmill` rather than at dispatch time.
 */
export function resolveQueueSettings(name: string, settings: QueueSettings): QueueConfig {
  const config: QueueConfig = {};
  const concurrency = settings.concurrency;
  if (concurrency !== undefined) {
    // Each lane's limit is bound into the queue's reads as a row count, so
    // it has to be one: `Infinity` failed every trigger on the queue.
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new EngineError(
        `queue "${name}": concurrency must be a whole number of at least 1 (got ${concurrency})`
      );
    }
    config.concurrency = concurrency;
  }
  const shards = settings.shards;
  if (shards !== undefined) {
    if (!Number.isInteger(shards) || shards < 1 || shards > MAX_QUEUE_SHARDS) {
      throw new EngineError(
        `queue "${name}": shards must be a whole number from 1 to ${MAX_QUEUE_SHARDS} (got ${shards})`
      );
    }
    config.shards = shards;
  }
  const limit = settings.rateLimit;
  if (limit !== undefined) {
    if (!Number.isInteger(limit.max) || limit.max < 1) {
      throw new EngineError(
        `queue "${name}": rateLimit.max must be a whole number of at least 1 (got ${limit.max})`
      );
    }
    const per = parseDuration(limit.per);
    if (per <= 0) {
      throw new EngineError(`queue "${name}": rateLimit.per must be longer than 0ms`);
    }
    config.rateLimit = { max: limit.max, per };
  }
  return config;
}

/**
 * Shards registered for a queue. `input` lets callers read the count from a
 * task's own queue handle when the deployment config is not available.
 */
export function queueShardsOf(name: string, input?: QueueInput): number {
  return sdkConfig().queueConfigs[name]?.shards ?? queueSettingsOf(input).shards ?? 1;
}

/** True when two resolved queue configs state the same rate limit. */
export function sameRateLimit(a: QueueConfig["rateLimit"], b: QueueConfig["rateLimit"]): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.max === b.max && a.per === b.per;
}
