import {
  alertDOName,
  appsDOName,
  parseDuration,
  retryDOCall,
  scheduleDOName,
  validateRecurrence,
  workerVersionUploadedAt,
  type DurationInput,
  type RetryOptions,
  type ScheduleRefusal,
  type ScheduleState,
  type TaskContext,
  workerCodeVersion,
} from "@runmill/engine";
import { sdkConfig } from "./config";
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
    versionAt?: number;
    version?: string;
  }): Promise<ScheduleState | ScheduleRefusal>;
  retireSchedule(args: { versionAt?: number }): Promise<boolean>;
}

interface AlertHubStub {
  listSchedules(args: {
    env: string;
    after?: string;
    codeDefined?: boolean;
  }): Promise<{ keys: string[]; next?: string }>;
}

interface AppsHubStub {
  appTasksServed(args: { env: string; taskIds: string[] }): Promise<string[]>;
}

/** Upload time of the Worker version `vars` belong to, which orders reconciles; see `retireSchedule`. */
const versionAtOf = (vars: Record<string, unknown>) =>
  workerVersionUploadedAt(vars, sdkConfig().versionBinding);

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
   * specification, answering a {@link ScheduleRefusal}, unless it runs that
   * version itself. Without `version` it is always applied.
   */
  async reconcile(
    vars: Record<string, unknown>,
    infoOverride?: EnvInfo,
    version?: string
  ): Promise<ScheduleState | ScheduleRefusal> {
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
        versionAt: versionAtOf(vars),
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

/** Forget registered schedules, as a deploy that removed them would. For tests. */
export function unregisterSchedules(ids: string[]): void {
  for (const id of ids) {
    const at = registered.findIndex((r) => r.id === id);
    if (at >= 0) registered.splice(at, 1);
  }
}

/** What {@link reconcileSchedules} did. */
export interface ReconcileResult {
  /** The state of each schedule that took its specification. */
  applied: ScheduleState[];
  /**
   * The schedules whose objects run another Worker version and kept their
   * specification. Expected during a gradual deployment: code on that version
   * configures them.
   */
  refused: ScheduleRefusal[];
}

/**
 * Apply every registered schedule to the current environment. Enabled
 * schedules arm their recurrence, and disabled schedules deactivate. A
 * code-defined schedule still active in the environment that the code no
 * longer registers is deactivated too (see `reconcileScheduleSet`).
 * Repeated calls update the same schedule state.
 *
 * When the Worker has version metadata (`CF_VERSION_METADATA`, or the
 * binding `createRunmill`'s `versionBinding` names), each schedule object
 * takes the specification only if it runs that same Worker version, so
 * during a gradual deployment code on one version cannot undo what the other
 * set. The rest are listed in `refused`, changed in nothing. Without version
 * metadata (local tests) every schedule takes it.
 */
export async function reconcileSchedules(env?: unknown): Promise<ReconcileResult> {
  const vars = (env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  if (!vars) throw new Error("reconcileSchedules: no ambient context and no env argument");
  const version = workerCodeVersion(vars, sdkConfig().versionBinding)?.id;
  const result = await reconcileScheduleSet(vars, registered, undefined, version);
  if (result.refused.length > 0) {
    // Expected while a gradual deployment is in progress, so not an error.
    console.info(
      `[runmill] ${result.refused.length} schedule(s) run on another Worker version than ${version} ` +
        `and kept their specification: ${result.refused.map((r) => `${r.key} (${r.runs})`).join(", ")}`
    );
  }
  return result;
}

/**
 * Configure `handles`, then retire every code-defined schedule still active
 * in the environment that `handles` does not include: one a deploy removed
 * from the code, which would otherwise enqueue a run on every tick that no
 * deployed code can run.
 *
 * The alert hub's registry is where they are found: every active schedule
 * holds a lease there, including ones removed before this existed. A dynamic
 * schedule's key is `<task id>::<id>`, so keys with `::` are skipped (and the
 * schedule object refuses to retire a dynamic schedule regardless). A
 * code-defined schedule whose own id contains `::` is therefore never
 * retired automatically. A schedule an app's manifest declares is armed the
 * same way as one in the Worker's code, so a key some registered app serves
 * is kept. The app registry is read after the schedule registry: an app
 * stores its manifest before it arms its schedules, so a schedule listed is
 * one whose manifest that read sees. Whether an older Worker version may
 * retire a schedule is the schedule object's call: see `retireSchedule`.
 */
export async function reconcileScheduleSet(
  vars: Record<string, unknown>,
  handles: Array<ScheduleHandle<any>>,
  infoOverride?: EnvInfo,
  version?: string
): Promise<ReconcileResult> {
  const states: ReconcileResult = { applied: [], refused: [] };
  for (const outcome of await Promise.all(handles.map((s) => s.reconcile(vars, infoOverride, version)))) {
    if ("refused" in outcome) states.refused.push(outcome);
    else states.applied.push(outcome);
  }
  const ns = runmillNamespace(vars);
  if (!ns) throw new Error(missingNamespaceMessage());
  const envName = resolveEnvInfo(vars).name;
  const keep = new Set(handles.map((h) => h.id));
  const removed: string[] = [];
  let after: string | undefined;
  do {
    const page = await retryDOCall(() =>
      (ns.get(ns.idFromName(alertDOName(envName))) as unknown as AlertHubStub).listSchedules({
        env: envName,
        after,
        codeDefined: true,
      })
    );
    removed.push(...page.keys.filter((key) => !keep.has(key)));
    after = page.next;
  } while (after !== undefined);
  if (removed.length === 0) return states;
  const served = new Set(
    await retryDOCall(() =>
      (ns.get(ns.idFromName(appsDOName(envName))) as unknown as AppsHubStub).appTasksServed({
        env: envName,
        taskIds: removed,
      })
    )
  );
  const versionAt = versionAtOf(vars);
  await Promise.all(
    removed.filter((key) => !served.has(key)).map(async (key) => {
      const retired = await retryDOCall(() =>
        (ns.get(ns.idFromName(scheduleDOName(envName, key))) as unknown as ScheduleStub).retireSchedule({
          versionAt,
        })
      );
      if (retired) console.log(`[runmill] schedule "${key}" is no longer in the code; deactivated it`);
    })
  );
  return states;
}
