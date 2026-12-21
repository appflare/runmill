/** Settings registered by `createRunmill`. */
import type { IndexConfig, QueueConfig } from "@runmill/engine";
import type { AuthOptions } from "./sessions";

export interface AlertChannelInfo {
  name: string;
  type: string;
}

export interface SdkConfig {
  /** Durable Object namespace binding name in the Wrangler config. */
  binding: string;
  /**
   * The name the Worker exports the Runmill class under, read from the
   * Worker's own exports when `env` has no `binding`. Undefined when
   * `createRunmill` was given a binding without a class name: then there is
   * no fallback.
   */
  className: string | undefined;
  /** Alert channel names and types shown in the dashboard. Contains no secrets. */
  alertChannels: AlertChannelInfo[];
  /** Handler mount path used when building waitpoint URLs. */
  basePath: string;
  /** Queue names allowed as trigger-time overrides. */
  queues: string[];
  /** Resolved limits by queue name, with durations already in milliseconds. */
  queueConfigs: Record<string, QueueConfig>;
  /**
   * The run index layout `createRunmill` was given. Run objects write their
   * rows by it, so every reader of the index (run listings, run metrics,
   * batch members, the test engine) must read by it too: a reader on the
   * default layout misses every row a non-default one put elsewhere.
   */
  index?: IndexConfig;
  /**
   * How the Worker reaches apps that serve task code: for fetching a manifest
   * from an app's route. Defaults to the global fetch; tests route it in
   * process.
   */
  appsFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Shortest `every` that `schedules.create` accepts, in milliseconds. */
  scheduleMinIntervalMs: number;
  /**
   * Whether `createRunmill` was given an R2 binding for large payloads.
   * Without one a stored payload is capped at `MAX_INLINE_BYTES`.
   */
  payloadSpill?: boolean;
  /**
   * The version metadata binding `createRunmill` was told to read, if not
   * the default. `reconcileSchedules` reads the Worker's version from it.
   */
  versionBinding?: string;
  /** Session and cross-site settings; a handler's own `auth` wins field by field. */
  auth?: AuthOptions;
}

/** Default floor on a dynamic schedule's interval: one minute. */
export const DEFAULT_SCHEDULE_MIN_INTERVAL_MS = 60_000;
/** Lowest floor an instance may configure: one second. */
export const SCHEDULE_MIN_INTERVAL_FLOOR_MS = 1_000;

let config: SdkConfig = {
  binding: "RUNMILL",
  className: "Runmill",
  alertChannels: [],
  basePath: "/admin/runmill",
  queues: [],
  queueConfigs: {},
  scheduleMinIntervalMs: DEFAULT_SCHEDULE_MIN_INTERVAL_MS,
};

export function configureSdk(next: Partial<SdkConfig>): void {
  config = { ...config, ...next };
}

export function sdkConfig(): SdkConfig {
  return config;
}
