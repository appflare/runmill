/**
 * Retire a whole Runmill environment.
 *
 * The walk this starts covers every object the environment owns, and it does
 * not fit in a request. Done inline it cleared roughly 450 runs before the
 * subrequest ceiling stopped it, and it reported an error rather than a summary
 * and a cursor, so a caller could not even tell how far it got. The walk now
 * lives on an object of its own, `${env}:destroyer:hub`, which does a bounded
 * slice per alarm tick and answers questions about its progress while it runs.
 *
 * So `destroyEnvironment` starts the walk and returns a handle. Reading the
 * handle back with `destroyEnvironmentStatus` is how you watch it, and
 * `awaitEnvironmentDestroy` is the same read in a loop for a caller that would
 * rather wait than poll.
 *
 * Every Durable Object name is built from the environment passed in, not from
 * the caller's own environment. Production may retire any environment that
 * shares its namespace binding; every other deployment may retire only its
 * own, as the HTTP route allows.
 */
import {
  destroyerDOName,
  queueDirDOName,
  DESTROY_DEFAULT_WINDOW,
  DEFAULT_INDEX_BUCKET_MS,
  EngineError,
  parseSince,
  queueShardKey,
  retryDOCall,
  type DestroyHandle,
  type DestroyProgress,
  type SinceInput,
} from "@runmill/engine";
import { sdkConfig } from "./config";
import { ambientContext } from "./context";
import { resolveEnvInfo, resolveTarget } from "./env";
import { queueShardsOf } from "./queue";
import { knownQueues } from "./queues";
import { allRegisteredSchedules } from "./schedule";

export interface DestroyEnvironmentOptions {
  /**
   * Must equal the environment name exactly. This echo is the only thing
   * between a mistyped argument and a deleted environment.
   */
  confirm: string;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
  /**
   * How far back to walk run index buckets: a duration window ending now, or
   * an absolute start as a `Date` or datetime string. Defaults to `"90d"`.
   * Runs listed (`listedAt`) before this point are not found.
   *
   * A wide window is no longer expensive to ask for. It used to decide whether
   * the call returned at all, because the walk had to reach the end of the
   * window inside one request; it now decides how many ticks the walk takes.
   */
  since?: SinceInput;
  /**
   * Visit every index object of the window, not only those the environment's
   * index directory lists and the ones it cannot vouch for. About 8,600
   * objects for 90 days, so slower, and certain.
   *
   * Use it when a destroy must not miss anything, and after any of these:
   * the environment ran on a Runmill from before December 9 2026; a deploy of
   * this release was rolled out gradually, or rolled back and upgraded again,
   * more than a day after the environment's first run on it. Index objects an
   * older Runmill created then never joined the directory, and a destroy
   * without `full` can miss them and the runs they list.
   */
  full?: boolean;
}

export interface AwaitDestroyOptions extends DestroyEnvironmentOptions {
  /** Give up waiting after this long. Defaults to five minutes. */
  timeoutMs?: number;
  /** How often to read the walk's progress. Defaults to 250 ms. */
  pollMs?: number;
}

interface DestroyerStub {
  startDestroy(args: {
    env: string;
    since: number;
    until: number;
    queueKeys: string[];
    scheduleKeys: string[];
    full?: boolean;
    keepAuth?: boolean;
  }): Promise<DestroyHandle>;
  destroyProgress(args: { env: string }): Promise<DestroyProgress | undefined>;
  kickDestroy(args: { env: string }): Promise<DestroyProgress | undefined>;
}

/**
 * The environment the handler serves, which `POST /api/environments/:name/destroy`
 * hands `destroyEnvironment` after checking the request: the handler read it
 * from the Worker's bindings. Not part of the public options.
 */
export const DESTROY_CALLER = Symbol("runmill.destroyCaller");

/**
 * The environment the caller serves: the handler's, when it passed one;
 * otherwise read from the Worker's own bindings (the ambient context's) in
 * preference to `{ env }`, which may hold only the namespace. `named` is
 * whether a binding named it; an unnamed one reads as production.
 */
function callerEnvironment(opts: DestroyEnvironmentOptions): { name: string; named: boolean } {
  const handed = (opts as { [DESTROY_CALLER]?: string })[DESTROY_CALLER];
  if (typeof handed === "string") return { name: handed, named: true };
  const vars = (ambientContext()?.env ?? opts.env ?? {}) as Record<string, unknown>;
  const named =
    (typeof vars.RUNMILL_ENV === "string" && vars.RUNMILL_ENV !== "") ||
    (typeof vars.WORKERS_CI_BRANCH === "string" && vars.WORKERS_CI_BRANCH !== "");
  return { name: resolveEnvInfo(vars).name, named };
}

function assertConfirmed(envName: string, confirm: string): void {
  if (typeof envName !== "string" || envName === "") {
    throw new EngineError("destroyEnvironment: an environment name is required");
  }
  if (confirm !== envName) {
    throw new EngineError(
      `destroyEnvironment("${envName}"): confirm must equal the environment name. ` +
        "Nothing was destroyed."
    );
  }
}

/**
 * Every queue shard this deployment can dispatch through, by shard key, and
 * every shard the environment's queue directory lists, which includes queues
 * an earlier deployment used and this one no longer names.
 *
 * Only the deployment's own registry and the directory know which queues
 * exist, so the caller hands the list to the walk rather than the walk
 * guessing at it.
 */
async function queueKeysOf(ns: DurableObjectNamespace, envName: string): Promise<string[]> {
  const keys = new Set<string>();
  for (const queue of knownQueues()) {
    for (let shard = 0; shard < queueShardsOf(queue); shard++) {
      keys.add(queueShardKey(queue, shard));
    }
  }
  const listed = await retryDOCall(() => {
    const dir = ns.get(ns.idFromName(queueDirDOName(envName))) as unknown as {
      queueDirList(args: { env: string }): Promise<string[]>;
    };
    return dir.queueDirList({ env: envName });
  });
  for (const key of listed) keys.add(key);
  return [...keys];
}

/**
 * Start retiring an environment: its queues, runs, waitpoint token objects,
 * tags, schedules, the run index, the alert hub, and its batches and bulk
 * actions with their directories.
 *
 * ```ts
 * const handle = await destroyEnvironment("feature-x", { confirm: "feature-x", env });
 * const progress = await destroyEnvironmentStatus("feature-x", { env });
 * ```
 *
 * `confirm` must equal `envName`; anything else throws before the first object
 * is touched. The call returns as soon as the work is written down.
 *
 * A second call while a walk is running returns that walk's handle with
 * `started: false` rather than starting a second one. Calling it again after a
 * walk finished starts a fresh one, which is safe: every step is idempotent, so
 * a walk over an environment that is already mostly empty costs only what is
 * left.
 *
 * Order matters and the walk keeps it. Queues pause first so nothing new
 * dispatches, runs go next so no queue re-dispatches a half-deleted run, and
 * the alert hub goes last because it holds the only enumeration of the
 * environment's schedules.
 *
 * Only the production deployment may destroy another environment: a branch
 * or preview deployment shares the namespace with production and may destroy
 * only its own, as `POST /api/environments/:name/destroy` allows. Anything
 * else throws before the first object is touched.
 *
 * Three things are worth stating plainly:
 *
 * - Runs whose index rows fall outside `since`, and the token directories of
 *   runs that retention already removed, are not found. They age out on their
 *   own retention periods. Without `full`, neither are runs listed only in an
 *   index object an older Runmill created where the index directory cannot
 *   see it (see `full`).
 * - "Destroy" means emptying stored state. Cloudflare has no API for deleting
 *   an object identity, and an object that is never addressed again is never
 *   billed, so an emptied object costs nothing.
 * - The sign-in hub (sessions) is wiped too, except when the deployment
 *   destroys its own environment, which it goes on serving.
 * - The destroyer itself is the one object left holding state, because it is
 *   the thing doing the destroying. What it holds is the receipt: which phase
 *   it reached and what it wiped, which is what makes the result readable
 *   afterwards rather than inferred.
 */
export async function destroyEnvironment(
  envName: string,
  opts: DestroyEnvironmentOptions
): Promise<DestroyHandle> {
  assertConfirmed(envName, opts.confirm);
  const { ns } = resolveTarget(opts.env, "destroyEnvironment");
  // The same rule as the HTTP route: a deployment that isn't production
  // shares the namespace with production, and destroying production from it
  // would wipe production's runs and its sign-in hub, the Cloudflare-login
  // closure included, which nothing outside production may reach.
  const caller = callerEnvironment(opts);
  if (envName !== caller.name && caller.name !== "production") {
    throw new EngineError(
      `destroyEnvironment("${envName}"): this deployment serves "${caller.name}" and may destroy only that environment. ` +
        `Destroy "${envName}" from the production deployment. Nothing was destroyed.`
    );
  }
  // An environment named by no binding reads as production, which a `{ env }`
  // holding only the namespace would be too: production is destroyed only
  // by a deployment that says it serves production.
  if (envName === "production" && !caller.named) {
    throw new EngineError(
      'destroyEnvironment("production"): this deployment\'s environment is not named, so it can\'t be told apart ' +
        "from one that left RUNMILL_ENV out of { env }. Call it inside withRunmill with the Worker's bindings, " +
        "and set RUNMILL_ENV=production on the production Worker. Nothing was destroyed."
    );
  }
  const own = caller.name;
  const now = Date.now();
  // Runs on a virtual clock write index rows ahead of real time.
  const until = now + (sdkConfig().index?.bucketMs ?? DEFAULT_INDEX_BUCKET_MS);
  const since = parseSince(opts.since ?? DESTROY_DEFAULT_WINDOW, now);
  const stub = ns.get(ns.idFromName(destroyerDOName(envName))) as unknown as DestroyerStub;
  const queueKeys = await queueKeysOf(ns, envName);
  return retryDOCall(() =>
    stub.startDestroy({
      env: envName,
      since,
      until,
      queueKeys,
      scheduleKeys: allRegisteredSchedules().map((handle) => handle.id),
      full: opts.full === true,
      // A deployment destroying its own environment goes on serving it, so
      // its sessions stay: wiping them would sign everyone out of it.
      keepAuth: own === envName,
    })
  );
}

/**
 * How far a destroy has got, or `undefined` when this environment was never
 * asked to destroy itself. Reading does not start one.
 */
export async function destroyEnvironmentStatus(
  envName: string,
  opts: { env?: unknown } = {}
): Promise<DestroyProgress | undefined> {
  const { ns } = resolveTarget(opts.env, "destroyEnvironmentStatus");
  const stub = ns.get(ns.idFromName(destroyerDOName(envName))) as unknown as DestroyerStub;
  return retryDOCall(() => stub.destroyProgress({ env: envName }));
}

/**
 * Start a destroy and wait for it to finish, returning the final progress.
 *
 * This is a loop over the two calls above and nothing more: the walk is driven
 * by its own alarm either way. Each poll nudges the object as well as reading
 * it, so an alarm lost to a platform hiccup costs a poll interval rather than
 * stalling the walk.
 */
export async function awaitEnvironmentDestroy(
  envName: string,
  opts: AwaitDestroyOptions
): Promise<DestroyProgress> {
  await destroyEnvironment(envName, opts);
  const { ns } = resolveTarget(opts.env, "awaitEnvironmentDestroy");
  const stub = ns.get(ns.idFromName(destroyerDOName(envName))) as unknown as DestroyerStub;
  const pollMs = opts.pollMs ?? 250;
  const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
  for (;;) {
    const progress = await retryDOCall(() => stub.kickDestroy({ env: envName }));
    if (progress === undefined) {
      throw new EngineError(`awaitEnvironmentDestroy("${envName}"): the walk vanished`);
    }
    if (progress.status !== "running") return progress;
    if (Date.now() > deadline) {
      throw new EngineError(
        `awaitEnvironmentDestroy("${envName}"): still ${progress.phase} after the timeout, ` +
          `having destroyed ${progress.destroyed.runs} runs. The walk keeps going; ` +
          "read destroyEnvironmentStatus to follow it."
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
