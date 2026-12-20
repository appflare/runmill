import {
  parseDuration,
  retryDOCall,
  scheduleDOName,
  validateRecurrence,
  type DurationInput,
  type RetryOptions,
  type ScheduleState,
  type TaskContext,
  workerCodeVersion,
} from "@runmill/engine";
import { ambientContext } from "./context";
import { missingNamespaceMessage, resolveEnvInfo, runmillNamespace, type EnvInfo } from "./env";
import { TaskHandle } from "./task";
import { queueNameOf } from "./queue";

/** What a scheduled run receives as its payload. */
export interface SchedulePayload {
  scheduledAt: Date;
}

export interface ScheduleDef<O> {
  id: string;
  cron?: string;
  /** Fixed interval used when `cron` is omitted. */
  every?: DurationInput;
  timezone?: string;
  queue?: string;
  retry?: RetryOptions;
  /**
   * Schedules recur in every environment by default. Use
   * `enabled: (env) => env.isProduction` to restrict recurrence.
   */
  enabled?: (env: EnvInfo) => boolean;
  run: (payload: SchedulePayload, ctx: TaskContext) => O | Promise<O>;
}

interface ScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    cron?: string;
    everyMs?: number;
    timezone?: string;
    active: boolean;
    version?: string;
  }): Promise<ScheduleState>;
}

/**
 * A task handle with a recurrence. It remains manually triggerable even when
 * its `enabled` predicate disables automatic recurrence.
 */
export class ScheduleHandle<O> extends TaskHandle<SchedulePayload, O> {
  constructor(readonly scheduleDef: ScheduleDef<O>) {
    super({
      id: scheduleDef.id,
      queue: scheduleDef.queue,
      retry: scheduleDef.retry,
      // `enabled` controls recurrence during reconciliation, not manual triggers.
      run: scheduleDef.run,
    });
    if (scheduleDef.cron === undefined && scheduleDef.every === undefined) {
      throw new Error(`schedule "${scheduleDef.id}" needs cron or every`);
    }
    // The schedule object checks the same on every deploy. Checked here too,
    // so a cron it would refuse fails where it is written, not at reconcile.
    validateRecurrence(
      {
        cron: scheduleDef.cron,
        everyMs: scheduleDef.every === undefined ? undefined : parseDuration(scheduleDef.every),
        timezone: scheduleDef.timezone,
      },
      { what: `schedule "${scheduleDef.id}"` }
    );
  }

  isEnabledIn(env: EnvInfo): boolean {
    return (this.scheduleDef.enabled ?? (() => true))(env);
  }

  /**
   * `version`, a Worker version id, makes the schedule object refuse the
   * specification unless it runs that version itself.
   */
  async reconcile(vars: Record<string, unknown>, infoOverride?: EnvInfo, version?: string): Promise<ScheduleState> {
    // Tests may present "test" to predicates while isolating Durable Object
    // names under a unique environment prefix.
    const envInfo = infoOverride ?? resolveEnvInfo(vars);
    const ns = runmillNamespace(vars);
    if (!ns) throw new Error(missingNamespaceMessage());
    const doEnv = resolveEnvInfo(vars).name; // Durable Object names always use the binding environment.
    // A broken stub stays broken, so each retry must get a fresh one.
    return retryDOCall(() => {
      const stub = ns.get(
        ns.idFromName(scheduleDOName(doEnv, this.id))
      ) as unknown as ScheduleStub;
      return stub.configureSchedule({
        env: doEnv,
        key: this.id,
        taskId: this.id,
        queue: queueNameOf(this.def.queue, this.id),
        cron: this.scheduleDef.cron,
        everyMs: this.scheduleDef.every !== undefined ? parseDuration(this.scheduleDef.every) : undefined,
        timezone: this.scheduleDef.timezone,
        active: this.isEnabledIn(envInfo),
        version,
      });
    });
  }
}

export function schedule<O = unknown>(def: ScheduleDef<O>): ScheduleHandle<O> {
  return new ScheduleHandle(def);
}

const registered: Array<ScheduleHandle<any>> = [];

/** Return all registered schedule handles. */
export function allRegisteredSchedules(): Array<ScheduleHandle<any>> {
  return [...registered];
}

/** Register schedules for reconciliation and the test engine. */
export function registerSchedules(handles: Array<ScheduleHandle<any>>): void {
  for (const h of handles) {
    if (!registered.some((r) => r.id === h.id)) registered.push(h);
  }
}

/**
 * Apply every registered schedule to the current environment. Enabled
 * schedules arm their recurrence, and disabled schedules deactivate.
 * Repeated calls update the same schedule state.
 */
export async function reconcileSchedules(env?: unknown): Promise<ScheduleState[]> {
  const vars = (env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  if (!vars) throw new Error("reconcileSchedules: no ambient context and no env argument");
  return Promise.all(registered.map((s) => s.reconcile(vars)));
}

/**
 * `reconcileSchedules` for code that runs it without being asked
 * (`runmill/alchemy`'s mount), not part of the public API. Each schedule
 * object takes its specification only if it runs the Worker version this
 * isolate runs, so during a gradual deployment an isolate on one version
 * cannot undo what the other version set. Without version metadata, every
 * object takes it, as from `reconcileSchedules`.
 */
export async function reconcileSchedulesOnOwnVersion(
  env: Record<string, unknown>,
  versionBinding?: string
): Promise<ScheduleState[]> {
  const version = workerCodeVersion(env, versionBinding)?.id;
  return Promise.all(registered.map((s) => s.reconcile(env, undefined, version)));
}
