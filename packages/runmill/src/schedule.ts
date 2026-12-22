import {
  alertDOName,
  appsDOName,
  parseDuration,
  retryDOCall,
  scheduleDOName,
  validateRecurrence,
  type AppRecord,
  type DurationInput,
  type RetryOptions,
  type ScheduleRefusal,
  type ScheduleState,
  type TaskContext,
  workerCodeVersion,
} from "@runmill/engine";
import { sdkConfig } from "./config";
import type { Role } from "@runmill/engine";
import { ambientContext } from "./context";
import { missingNamespaceMessage, resolveEnvInfo, runmillNamespace, type EnvInfo } from "./env";
import { TaskHandle, type TaskRetention } from "./task";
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
   * How long this schedule's runs are kept, overriding
   * `createRunmill({ retention })`, as on `task()`. Useful for a frequent
   * schedule whose ticks mostly find nothing to do.
   */
  retention?: TaskRetention;
  /** Who sees this schedule's run data, as on `task()`. */
  dataRole?: Role;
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
  }): Promise<ScheduleState | ScheduleRefusal>;
  retireSchedule(args: { env: string; key: string; version?: string }): Promise<boolean | ScheduleRefusal>;
}

interface AlertHubStub {
  listSchedules(args: {
    env: string;
    after?: string;
    codeDefined?: boolean;
  }): Promise<{ keys: string[]; next?: string }>;
}

interface AppsHubStub {
  listApps(args: { env: string }): Promise<AppRecord[]>;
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
      retention: scheduleDef.retention,
      dataRole: scheduleDef.dataRole,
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
        version,
      });
    });
  }
}

export function schedule<O = unknown>(def: ScheduleDef<O>): ScheduleHandle<O> {
  return new ScheduleHandle(def);
}

const registered: Array<ScheduleHandle<any>> = [];
/**
 * Set by the first `registerSchedules`, even with an empty list. Until then
 * the registry says nothing about what the code defines, and a reconcile
 * must not read it as "no schedules" and retire them all.
 */
let registryPopulated = false;

/** Return all registered schedule handles. */
export function allRegisteredSchedules(): Array<ScheduleHandle<any>> {
  return [...registered];
}

/** Register schedules for reconciliation and the test engine. */
export function registerSchedules(handles: Array<ScheduleHandle<any>>): void {
  registryPopulated = true;
  for (const h of handles) {
    if (!registered.some((r) => r.id === h.id)) registered.push(h);
  }
}

/** What {@link reconcileSchedules} did. */
export interface ReconcileResult {
  /** The state of each schedule that took its specification. */
  applied: ScheduleState[];
  /**
   * The schedules whose objects run another Worker version and changed
   * nothing: ones the code configures, and ones removed from the code that
   * it would have deactivated. Expected during a gradual deployment: code
   * on that version reconciles them.
   */
  refused: ScheduleRefusal[];
  /**
   * What the search for schedules removed from the code could not do: `key`
   * names a schedule that could not be deactivated, and is absent when the
   * search itself failed. Logged, and never a reason to reject: the
   * schedules the code defines were applied all the same.
   */
  failed: ReconcileFailure[];
}

/** See {@link ReconcileResult.failed}. */
export interface ReconcileFailure {
  key?: string;
  error: unknown;
}

/**
 * Apply every registered schedule to the current environment. Enabled
 * schedules arm their recurrence, and disabled schedules deactivate. Then a
 * code-defined schedule still active in the environment that the code no
 * longer registers is deactivated, keeping its specification (see
 * {@link reconcileScheduleSet}). Repeated calls update the same schedule
 * state.
 *
 * When the Worker has version metadata (`CF_VERSION_METADATA`, or the
 * binding `createRunmill`'s `versionBinding` names), each schedule object
 * takes the specification, or is deactivated, only by code on the Worker
 * version it runs itself, so during a gradual deployment code on one version
 * cannot undo what the other set. The rest are listed in `refused`, changed
 * in nothing. Without version metadata (local tests) every schedule takes it.
 */
export async function reconcileSchedules(env?: unknown): Promise<ReconcileResult> {
  const vars = (env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  if (!vars) throw new Error("reconcileSchedules: no ambient context and no env argument");
  const version = workerCodeVersion(vars, sdkConfig().versionBinding)?.id;
  const result = await reconcileScheduleSet(vars, { version });
  if (result.refused.length > 0) {
    // Expected while a gradual deployment is in progress, so not an error.
    console.info(
      `[runmill] ${result.refused.length} schedule(s) run on another Worker version than ${version} ` +
        `and were left as they are: ${result.refused.map((r) => `${r.key} (${r.runs})`).join(", ")}`
    );
  }
  return result;
}

/**
 * Configure `handles` (the registered schedules unless given), then
 * deactivate every code-defined schedule still active in the environment
 * that they do not include: one a deploy removed from the code, which would
 * otherwise enqueue a run on every tick that no deployed code can run.
 *
 * The alert hub's registry is where those are found: every active schedule
 * holds a lease there, including ones removed before this existed. Its
 * `codeDefined` listing returns the keys that equal their task id, which a
 * dynamic schedule's key (`<task id>::<id>`) never does; the schedule
 * object refuses to retire a dynamic schedule regardless. A schedule a
 * registered app's manifest declares (`kind: "schedule"`) is armed the same
 * way as one in the Worker's code, so it is kept. The app registry is read
 * after the schedule registry: an app stores its manifest before it arms its
 * schedules, so a schedule listed is one whose manifest that read sees.
 *
 * That phase is best-effort: a failure is logged and listed in `failed`,
 * and a refusal from an object on another Worker version in `refused`. It is
 * skipped, with a warning, while nothing has registered schedules
 * (`createRunmill` has not run yet), so a reconcile that runs too early does
 * not take every schedule for removed.
 */
export async function reconcileScheduleSet(
  vars: Record<string, unknown>,
  opts: { handles?: Array<ScheduleHandle<any>>; infoOverride?: EnvInfo; version?: string } = {}
): Promise<ReconcileResult> {
  const handles = opts.handles ?? registered;
  const result: ReconcileResult = { applied: [], refused: [], failed: [] };
  for (const outcome of await Promise.all(handles.map((s) => s.reconcile(vars, opts.infoOverride, opts.version)))) {
    if ("refused" in outcome) result.refused.push(outcome);
    else result.applied.push(outcome);
  }
  if (opts.handles === undefined && !registryPopulated) {
    console.warn(
      "[runmill] reconcileSchedules ran before createRunmill registered the schedules, " +
        "so it did not look for schedules removed from the code"
    );
    return result;
  }
  const retire = await retireRemoved(vars, new Set(handles.map((h) => h.id)), opts.version);
  result.refused.push(...retire.refused);
  result.failed.push(...retire.failed);
  return result;
}

/** How many schedule objects the retire phase asks at once. */
const RETIRE_CONCURRENCY = 8;

/** The second phase of {@link reconcileScheduleSet}. Never rejects. */
async function retireRemoved(
  vars: Record<string, unknown>,
  keep: Set<string>,
  version: string | undefined
): Promise<Pick<ReconcileResult, "refused" | "failed">> {
  const out: Pick<ReconcileResult, "refused" | "failed"> = { refused: [], failed: [] };
  const ns = runmillNamespace(vars);
  // With no schedules registered, the configure phase checked nothing.
  if (!ns) {
    out.failed.push({ error: new Error(missingNamespaceMessage()) });
    return out;
  }
  const envName = resolveEnvInfo(vars).name;
  let removed: string[] = [];
  try {
    let after: string | undefined;
    do {
      const page = await retryDOCall(() =>
        (ns.get(ns.idFromName(alertDOName(envName))) as unknown as AlertHubStub).listSchedules({
          env: envName,
          after,
          codeDefined: true,
        })
      );
      // A hub still on an engine from before `codeDefined` lists dynamic
      // schedules too (`<task>::<id>`); they are never retired, so asking
      // their objects would only spend requests.
      removed.push(...page.keys.filter((key) => !keep.has(key) && !key.includes("::")));
      after = page.next;
    } while (after !== undefined);
    if (removed.length === 0) return out;
    const apps = await retryDOCall(() =>
      (ns.get(ns.idFromName(appsDOName(envName))) as unknown as AppsHubStub).listApps({ env: envName })
    );
    const appSchedules = new Set(
      apps.flatMap((a) => a.tasks.filter((t) => t.kind === "schedule").map((t) => t.id))
    );
    removed = removed.filter((key) => !appSchedules.has(key));
  } catch (error) {
    console.error("[runmill] could not look for schedules removed from the code; the next reconcile tries again", error);
    out.failed.push({ error });
    return out;
  }
  // A few at a time, so a long list stays within the request's subrequests.
  const outcomes: PromiseSettledResult<boolean | ScheduleRefusal>[] = [];
  for (let i = 0; i < removed.length; i += RETIRE_CONCURRENCY) {
    outcomes.push(
      ...(await Promise.allSettled(
        removed.slice(i, i + RETIRE_CONCURRENCY).map((key) =>
          retryDOCall(() =>
            (ns.get(ns.idFromName(scheduleDOName(envName, key))) as unknown as ScheduleStub).retireSchedule({
              env: envName,
              key,
              version,
            })
          )
        )
      ))
    );
  }
  outcomes.forEach((o, i) => {
    const key = removed[i]!;
    if (o.status === "rejected") out.failed.push({ key, error: o.reason });
    else if (typeof o.value === "object") out.refused.push(o.value);
    else if (o.value) console.log(`[runmill] schedule "${key}" is no longer in the code; deactivated it`);
  });
  if (out.failed.length > 0) {
    console.error(
      `[runmill] could not deactivate ${out.failed.length} schedule(s) removed from the code: ` +
        `${out.failed.map((f) => f.key).join(", ")}; the next reconcile tries again`,
      out.failed[0]!.error
    );
  }
  return out;
}
