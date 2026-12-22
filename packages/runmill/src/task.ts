import superjson from "superjson";
import { type RunId,
  assertCallerKey,
  childIdemKey,
  deriveTriggeredRunId,
  parseDuration,
  queueDOName,
  queueShardKey,
  retryDOCall,
  runDOName,
  isRunId,
  newRunId,
  shardIndexFor,
  type BatchMemberOptions,
  type DurationInput,
  type RetryOptions,
  type RunSnapshot,
  type TaskContext,
  type TaskRetention,
  type TriggeredChild,
  engineWorkOf,
  engineLinkOf,
  PayloadTooLargeError,
} from "@runmill/engine";
import { engineError, engineFetch, resolveAppConfig, type AppConfig } from "./app";
import { ambientContext, currentTaskContext } from "./context";
import { missingNamespaceMessage, resolveEnvInfo, runmillNamespace, type EnvInfo } from "./env";
import { sdkConfig } from "./config";
import { EngineError, isRole, type Role } from "@runmill/engine";
import { mintPublicToken, publicToken, signingSecretOrFallback } from "./public-tokens";
import { QueueHandle, queueNameOf, queueShardsOf, type QueueInput } from "./queue";
import { runs } from "./runs";
import type { StandardSchemaV1 } from "./types/standard-schema";

export class TaskDisabledError extends Error {
  override readonly name = "TaskDisabledError";
}

export class RunFailedError extends Error {
  override readonly name = "RunFailedError";
  constructor(
    readonly runId: RunId,
    readonly errorName: string,
    message: string
  ) {
    super(`run ${runId} failed (${errorName}): ${message}`);
  }
}

export interface TaskDef<P, O, Id extends string = string> {
  id: Id;
  /**
   * Queue used for dispatch. Accepts a `queue()` handle, a configured queue
   * name, or an inline definition. Defaults to a queue named after the task.
   */
  queue?: QueueInput;
  retry?: RetryOptions;
  /**
   * How long this task's finished runs are kept, overriding
   * `createRunmill({ retention })` for each period given. Canceled runs use
   * `completedRuns`. A run takes the period when it finishes, so a change
   * applies to runs that finish after its deploy. Each period is at least 10
   * minutes. Not supported on a task an app serves.
   */
  retention?: TaskRetention;
  /**
   * The lowest role that sees this task's run data: payload, output, step
   * results, errors, logs, metadata and streams. Below it, a principal sees
   * the run redacted. Each run is stamped with it when it is created.
   * Defaults to `createRunmill({ auth: { dataRole } })`, else `"operator"`.
   */
  dataRole?: Role;
  /**
   * Standard Schema v1 payload validator, such as Zod, Valibot, or ArkType.
   * Runmill validates every trigger and passes the parsed output to `run`.
   */
  schema?: StandardSchemaV1<any, P>;
  /**
   * Controls whether the task accepts triggers in an environment. Disabled
   * tasks remain registered but reject triggers unless `force` is true.
   */
  enabled?: (env: EnvInfo) => boolean;
  run: (payload: P, ctx: TaskContext) => O | Promise<O>;
}

export type { TaskRetention };

export class PayloadValidationError extends Error {
  override readonly name = "PayloadValidationError";
  constructor(
    taskId: string,
    readonly issues: ReadonlyArray<StandardSchemaV1.Issue>
  ) {
    super(
      `invalid payload for task "${taskId}": ` +
        issues
          .map((issue) => {
            const path = (issue.path ?? [])
              .map((seg) => String(typeof seg === "object" && seg !== null && "key" in seg ? seg.key : seg))
              .join(".");
            return path ? `${path}: ${issue.message}` : issue.message;
          })
          .join("; ")
    );
  }
}

/**
 * Validate a payload against a task's schema, the way `trigger` does. The
 * replay route reuses it so an overridden payload is rejected with the same
 * `PayloadValidationError` and the same issue list.
 */
export async function parseTaskPayload<P>(
  schema: StandardSchemaV1<any, P>,
  payload: unknown,
  taskId: string
): Promise<P> {
  return parsePayload(schema, payload, taskId);
}

async function parsePayload<P>(
  schema: StandardSchemaV1<any, P>,
  payload: unknown,
  taskId: string
): Promise<P> {
  let result = schema["~standard"].validate(payload);
  if (result instanceof Promise) result = await result;
  if (result.issues) throw new PayloadValidationError(taskId, result.issues);
  return result.value;
}

/**
 * Argument tuple shared by `trigger`, `triggerAndWait`, and `with`. Tasks
 * with a `void` payload may omit the payload argument.
 */
export type PayloadArgs<P, Rest extends unknown[] = []> = P extends void
  ? [payload?: P, ...rest: Rest]
  : [payload: P, ...rest: Rest];

export interface TriggerOptions {
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
  delay?: DurationInput;
  /**
   * Deduplicate within a task and environment, among triggers that reach the
   * same queue shard: on a sharded queue that means the same concurrency key,
   * or none. Reusing an active key returns the original run with
   * `deduplicated` set to true. Failed runs release their key. Inside a task
   * body the key is also what identifies the call, so a replay finds the same
   * child whatever the payload. Keys starting with an engine prefix
   * (`child:`, `sched:`, `task:`) are refused with
   * `ReservedIdempotencyKeyError`.
   */
  idempotencyKey?: string;
  /** Labels used for filtering and subscriptions. A run accepts at most 10. */
  tags?: string[];
  /**
   * Fairness lane on the queue. Runs that share a key share one concurrency
   * budget, and every distinct key gets the queue's full limit. Runs without a
   * key share one default lane. Up to 128 characters.
   */
  concurrencyKey?: string;
  /**
   * Override the task's queue. The queue must be registered in
   * `createRunmill`. Unknown names throw `EngineQueueUnknownError`.
   */
  queue?: string | QueueHandle;
  /**
   * Lifetime of the automatic `handle.publicAccessToken`. Defaults to
   * `"15m"`. Open-mode deployments also return a token but do not require it.
   */
  publicTokenExpiresIn?: DurationInput;
  /** Allow this trigger even when the task's `enabled` predicate returns false. */
  force?: boolean;
  /**
   * Run that is triggering this one, when the caller is not inside its task
   * body. The engine's HTTP route passes these through for an app pass, whose
   * body runs in another process; inside a Worker task body they come from
   * the ambient context and need not be given.
   */
  parentRunId?: string;
  rootRunId?: string;
}

export interface TriggerAndWaitOptions {
  /**
   * Names the call within the run body in place of its payload, so a replay
   * finds the same child whatever the payload is on that pass. The child
   * belongs to this run: unlike `trigger`'s key, this one does not reach the
   * queue, and another run that uses the same key waits on a child of its own.
   */
  idempotencyKey?: string;
}

/**
 * The engine's HTTP route's way to start a run (see `TaskHandle[routeStart]`).
 * Internal: the package does not export it.
 */
export const routeStart = Symbol("runmill.routeStart");

/**
 * A trigger a run records: the run whose memo records the call, which is the
 * child's parent and what its id derives from, that run's root, and the
 * call's child key (see `RecordTrigger`).
 */
interface DerivedChild {
  parentRunId: string;
  rootRunId?: string;
  key: string;
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    delay?: number;
    idempotencyKey?: string;
    derived?: boolean;
    tags?: string[];
    concurrencyKey?: string;
    parentRunId?: RunId;
    rootRunId?: RunId;
    recordOnParent?: boolean;
    chain?: number;
    initiator?: string;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  peekState(): Promise<RunSnapshot | undefined>;
}

/**
 * How a handle reads its run: a Durable Object stub inside the Worker, or the
 * engine's HTTP API from an app.
 */
export interface RunBackend {
  state(): Promise<RunSnapshot>;
  /** `state`, but `undefined` for a run that does not exist or has not started yet. */
  peek(): Promise<RunSnapshot | undefined>;
  token(expiresIn?: DurationInput): Promise<string>;
  cancel(): Promise<boolean>;
}

function doBackend(
  ns: DurableObjectNamespace,
  envName: string,
  runId: RunId,
  vars: Record<string, unknown>
): RunBackend {
  const stub = () => ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as RunStub;
  return {
    state: () => stub().getState(),
    peek: () => stub().peekState(),
    token: (expiresIn) => publicToken({ run: runId }, { expiresIn, env: vars }),
    cancel: async () => (await runs.cancel(runId, { env: vars })).canceled,
  };
}

function httpBackend(app: AppConfig, runId: RunId): RunBackend {
  return {
    state: async () => {
      const res = await engineFetch(app, `/api/runs/${encodeURIComponent(runId)}`);
      if (!res.ok) throw await engineError(res, `reading run ${runId}`);
      return ((await res.json()) as { run: RunSnapshot }).run;
    },
    peek: async () => {
      const res = await engineFetch(app, `/api/runs/${encodeURIComponent(runId)}`);
      if (!res.ok) {
        const err = await engineError(res, `reading run ${runId}`);
        if (res.status === 404 && err.message.endsWith(": run not found")) return undefined;
        throw err;
      }
      return ((await res.json()) as { run: RunSnapshot }).run;
    },
    token: async (expiresIn) => {
      const mint = async () => {
        const res = await engineFetch(app, "/api/tokens", {
          method: "POST",
          body: JSON.stringify({ scope: `run:${runId}`, expiresIn: durationString(expiresIn) }),
        });
        if (!res.ok) throw await engineError(res, `minting a token for run ${runId}`);
        return ((await res.json()) as { token: string }).token;
      };
      // In a run body the mint over HTTP is engine work, so it does not count
      // as work outside the engine (see `engineWorkOf`). A Worker's mint is
      // local signing, which the executor never sees as outside work, so it
      // is not wrapped: two of them side by side would count as concurrent.
      const ctx = currentTaskContext();
      const work = ctx ? engineWorkOf(ctx) : undefined;
      return work ? work(mint) : mint();
    },
    cancel: async () => {
      const cancel = async () => {
        const res = await engineFetch(app, `/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
        if (!res.ok) throw await engineError(res, `canceling run ${runId}`);
        return ((await res.json()) as { canceled: boolean }).canceled;
      };
      // Engine work in a run body, as a token mint over HTTP is.
      const ctx = currentTaskContext();
      const work = ctx ? engineWorkOf(ctx) : undefined;
      return work ? work(cancel) : cancel();
    },
  };
}

export class RunHandle<O = unknown> {
  readonly #backend: RunBackend;
  /** Lifetime `publicToken()` mints with when it is given none. */
  readonly #tokenExpiresIn: DurationInput | undefined;

  /**
   * JWT that grants read access to this run, minted with the trigger. In
   * keyless non-production deployments, Runmill still returns a token but
   * does not require it.
   *
   * It is a plain property of the handle, so it is kept when the handle is
   * spread, sent as JSON, or returned from a step or a task.
   *
   * A handle that `trigger` returns inside a task body has none. A replay
   * hands that handle back on every pass, and a token minted on every pass
   * for every recorded child would cost a signature each time, and in an
   * app a call to the engine. Reading it there throws: call
   * `await handle.publicToken()`, which mints one when it is needed. Such a
   * handle, spread, sent as JSON, or returned from a step or a task, has no
   * `publicAccessToken` key at all.
   */
  declare readonly publicAccessToken: string;

  constructor(
    backend: RunBackend,
    readonly runId: RunId,
    readonly taskId: string,
    /**
     * True when the trigger was answered with a run that already existed:
     * one holding the trigger's idempotency key, or, inside a task body, the
     * run an earlier attempt of the same call started. A handle a replay
     * reads back from the run's memo reports what the first call was told.
     */
    readonly deduplicated: boolean,
    token: string | undefined,
    tokenExpiresIn?: DurationInput
  ) {
    this.#backend = backend;
    this.#tokenExpiresIn = tokenExpiresIn;
    if (token !== undefined) {
      Object.defineProperty(this, "publicAccessToken", { value: token, enumerable: true });
    } else {
      Object.defineProperty(this, "publicAccessToken", {
        enumerable: false,
        get: () => {
          throw new Error(
            `run ${runId}: a handle that trigger() returned inside a task body carries no ` +
              `publicAccessToken. Call await handle.publicToken() to mint one, or ` +
              `publicToken({ run: handle.runId }) from "runmill" where only the run id is kept.`
          );
        },
      });
    }
  }

  /**
   * Mint a JWT that grants read access to this run. Return it with `runId`
   * when a browser needs to subscribe through `runmill/react`. Without
   * `expiresIn` it lasts as long as the trigger's `publicTokenExpiresIn`.
   */
  async publicToken(opts: { expiresIn?: DurationInput } = {}): Promise<string> {
    return this.#backend.token(opts.expiresIn ?? this.#tokenExpiresIn);
  }

  async state(): Promise<RunSnapshot> {
    return this.#backend.state();
  }

  /**
   * The run's state, or `undefined` while its object does not exist: a run
   * that is still delayed or queued, or one retention or `destroy()` removed.
   * Unlike `state()`, a run that has not started does not make the run object
   * throw, which workerd would report as an unhandled rejection where the
   * object runs, even though the caller catches it.
   */
  async peek(): Promise<RunSnapshot | undefined> {
    return this.#backend.peek();
  }

  /**
   * Stop the run before it finishes, as `runs.cancel` does: `false` when it
   * had already reached a terminal state, so repeated calls are safe. From an
   * app it goes through the engine's HTTP API, which takes the API key.
   */
  async cancel(): Promise<boolean> {
    return this.#backend.cancel();
  }

  /**
   * Poll every 25 milliseconds until the run completes, fails, or is canceled.
   * The default timeout is 30 seconds. Throws `RunFailedError` for a failed or
   * canceled run and `Error` on timeout.
   */
  async result(opts: { timeoutMs?: number } = {}): Promise<O> {
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    for (;;) {
      let snap: RunSnapshot | undefined;
      try {
        // A run that has not started reads as undefined, not as a throw.
        snap = await this.peek();
      } catch {
        // Keep polling through a failed read until the deadline.
      }
      if (snap?.status === "completed") {
        return superjson.parse(snap.output!) as O;
      }
      if (snap?.status === "failed" || snap?.status === "canceled") {
        throw new RunFailedError(this.runId, snap.error?.name ?? "Error", snap.error?.message ?? "unknown");
      }
      if (Date.now() > deadline) {
        throw new Error(`run ${this.runId} did not settle in time (status: ${snap?.status ?? "unknown"})`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

export type ChildOutcome<O> =
  | { ok: true; output: O }
  | { ok: false; error: { name: string; message: string } };

/** A task and payload bound by `task.with(payload)` for batch execution. */
export interface BoundInvocation<P, O> {
  taskId: string;
  payload: P;
  /** Per-member trigger options, when the binding set any. */
  options?: BatchMemberOptions;
  /** Type-only field used to infer batch output. */
  __output?: O;
}

export class TaskHandle<P, O, Id extends string = string> {
  constructor(readonly def: TaskDef<P, O, Id>) {
    // Typed, but plain JavaScript can pass anything: a misspelled role would
    // otherwise stamp nothing and read as admin-only.
    if (def.dataRole !== undefined && !isRole(def.dataRole)) {
      throw new EngineError(
        `task "${def.id}": dataRole must be "viewer", "operator" or "admin" (got ${JSON.stringify(def.dataRole)})`
      );
    }
  }

  get id(): Id {
    return this.def.id;
  }

  /**
   * Start this task as a child of the current run and wait for it to finish.
   * A failed child returns `{ ok: false }` instead of throwing. The parent
   * releases its queue slot while waiting, so parent and child may share a
   * queue with a low concurrency limit.
   *
   * The call is identified in the run body by its `idempotencyKey` when it
   * has one, then by its exact payload and its count among identical calls,
   * so a replay finds the same child however its branches are reached. A
   * payload that changed (a time made in the body, a field a deploy added)
   * keeps the child the call started while the body has run one call at a
   * time so far in the pass; in concurrent code it is a new child, and one
   * that changes on every pass there fails the run after a few children
   * rather than wait on new ones forever.
   */
  async triggerAndWait(...args: PayloadArgs<P, [opts?: TriggerAndWaitOptions]>): Promise<ChildOutcome<O>> {
    const [rawPayload, opts = {}] = args as [P, TriggerAndWaitOptions?];
    const ctx = currentTaskContext();
    if (!ctx) {
      throw new Error(
        `${this.id}.triggerAndWait() must be called from inside a running task; ` +
          `use trigger() from app code`
      );
    }
    const payload = this.def.schema
      ? await parsePayload(this.def.schema, rawPayload, this.id)
      : rawPayload;
    return (await ctx.triggerAndWait(this.id, payload, { idempotencyKey: opts.idempotencyKey })) as ChildOutcome<O>;
  }

  /**
   * Bind a payload for `batch.trigger([...])` and `batch.triggerAndWait`. The
   * optional second argument carries this member's own tags, delay, priority,
   * or concurrency key; without it the member takes the task's defaults.
   */
  with(...args: PayloadArgs<P, [opts?: BatchMemberOptions]>): BoundInvocation<P, O> {
    const [payload, opts] = args as [P, BatchMemberOptions?];
    return { taskId: this.id, payload, options: opts };
  }

  /**
   * Start this task without waiting for it.
   *
   * Inside a task body the call is recorded, so a replay of the body, or a
   * retry of the step the call is in, gets the run the first one started
   * rather than starting another. A call is identified within its step, or
   * within the run body, by its `idempotencyKey` when it has one, and
   * otherwise by its payload and its count among identical calls there. In
   * the run body, while it has run one call at a time so far in the pass, a
   * call whose payload changed keeps the child it started (matched by its
   * order); in a step, or in concurrent code, a payload that differs from
   * every recorded call starts a new child. The child's run id derives from
   * the same identity, so a call whose reply was lost asks for the run that
   * already exists. Outside a run every call starts a run, as it always has.
   */
  async trigger(...args: PayloadArgs<P, [opts?: TriggerOptions]>): Promise<RunHandle<O>> {
    const [rawPayload, opts = {}] = args as [P, TriggerOptions?];
    assertCallerKey(opts.idempotencyKey);
    const ctx = currentTaskContext();
    if (ctx?.recordTrigger) {
      // The call is named by the caller's key, or else by its payload as the
      // caller passed it (see `RecordTrigger`), and the name is taken before
      // anything here awaits, so it counts in the execution that made it.
      // Other options are not part of the name: a call that changes its delay
      // or tags between passes is still the same call.
      const identity =
        opts.idempotencyKey !== undefined
          ? { idempotencyKey: opts.idempotencyKey }
          : { payload: superjson.stringify(rawPayload) };
      // The child's id derives from the run whose memo records the call.
      const owner = { parentRunId: ctx.run.id, rootRunId: ctx.run.rootId };
      const fresh: { handle?: RunHandle<O> } = {};
      const child = await ctx.recordTrigger(this.id, identity, async (key) => {
        fresh.handle = await this.#start(rawPayload, opts, { ...owner, key }, true);
        return { runId: fresh.handle.runId, deduplicated: fresh.handle.deduplicated };
      });
      return fresh.handle ?? this.#recorded(child, opts);
    }
    return this.#start(rawPayload, opts);
  }

  /**
   * Start a run for the engine's HTTP route. Nothing is recorded, even when
   * the request is served inside a task body's async context (an app that
   * calls the engine in process): the route is the queue's front door, not a
   * call of that body. `child` is a trigger an app pass recorded, which only
   * the route, for an admin caller naming a valid parent, may pass: the
   * child's id derives from it, so the app's repeat of the call reaches the
   * same run. `mint: false` mints no `publicAccessToken`, for a caller who
   * won't be given one or a deployment with no signing secret, so the run
   * starts either way.
   */
  [routeStart](
    rawPayload: P,
    opts: TriggerOptions,
    child?: DerivedChild,
    route: { mint?: boolean; initiator?: string } = {}
  ): Promise<RunHandle<O>> {
    return this.#start(rawPayload, opts, child, false, route.mint !== false, route.initiator);
  }

  /**
   * Where a trigger goes: a Durable Object namespace in this Worker, or the
   * engine's HTTP API from an app.
   */
  #target(opts: TriggerOptions): { vars: Record<string, unknown>; ns?: DurableObjectNamespace; app?: AppConfig } {
    const ambient = ambientContext();
    let vars = (opts.env ?? ambient?.env) as Record<string, unknown> | undefined;
    // Outside a Worker there is no ambient context. An app configured with
    // RUNMILL_URL triggers through the engine's API instead.
    let app: AppConfig | undefined;
    if (!vars) {
      app = resolveAppConfig();
      if (!app) {
        throw new Error(
          `cannot trigger "${this.id}": no ambient runmill context and no { env } option. ` +
            `In a Worker, wrap your handler in withRunmill(env, ctx, ...) or pass { env }. ` +
            `In an app, set RUNMILL_URL and RUNMILL_API_KEY.`
        );
      }
      vars = app.vars;
    }
    const ns = runmillNamespace(vars);
    return { vars, ns, app };
  }

  #missingBinding(): Error {
    return new Error(
      `${missingNamespaceMessage()}. From an app, set RUNMILL_URL to trigger through the engine's API`
    );
  }

  /**
   * The handle for a run a trigger recorded on an earlier pass. Nothing is
   * enqueued and nothing is checked again: the task may since have been
   * disabled, or its schema changed, and neither unmakes the run that exists.
   * Nothing is minted either (see `RunHandle.publicAccessToken`), so a pass
   * pays nothing per recorded child until a token is asked for.
   */
  #recorded(child: TriggeredChild, opts: TriggerOptions): RunHandle<O> {
    const { vars, ns, app } = this.#target(opts);
    if (ns) {
      const envName = resolveEnvInfo(vars).name;
      return new RunHandle<O>(
        doBackend(ns, envName, child.runId, vars),
        child.runId,
        this.id,
        child.deduplicated,
        undefined,
        opts.publicTokenExpiresIn
      );
    }
    const engine = app ?? resolveAppConfig(vars);
    if (!engine) throw this.#missingBinding();
    return new RunHandle<O>(
      httpBackend(engine, child.runId),
      child.runId,
      this.id,
      child.deduplicated,
      undefined,
      opts.publicTokenExpiresIn
    );
  }

  /**
   * Start a run. `derived` names the run a trigger inside a task body records
   * it under: its id derives from that run, this task, and the call's key, and
   * that run is its parent. `inTask` is a call a task body made, whose
   * handle mints its token on demand (see `RunHandle.publicAccessToken`).
   */
  async #start(
    rawPayload: P,
    opts: TriggerOptions,
    derived?: DerivedChild,
    inTask = false,
    mint = true,
    initiator?: string
  ): Promise<RunHandle<O>> {
    assertCallerKey(opts.idempotencyKey);
    // A handle a task body gets mints its token on demand, and the route
    // asks for none when it won't return one.
    const mintToken = !inTask && mint;
    const ambient = ambientContext();
    // A trigger from inside a task body names its run as the parent, so the
    // run detail view can list children it never waits for. The engine records
    // the link; nothing about dispatch changes. The parent's own root travels
    // with it, because the child cannot read it back without a sub-request.
    const parentContext = currentTaskContext();
    const parentRunId = derived ? derived.parentRunId : (opts.parentRunId ?? parentContext?.run.id);
    const parentRootId = derived ? derived.rootRunId : (opts.rootRunId ?? parentContext?.run.rootId);
    const { vars, ns, app } = this.#target(opts);
    const payload = this.def.schema ? await parsePayload(this.def.schema, rawPayload, this.id) : rawPayload;
    const envInfo = resolveEnvInfo(vars);
    if (this.def.enabled && !this.def.enabled(envInfo) && !opts.force) {
      throw new TaskDisabledError(
        `task "${this.id}" is disabled in environment "${envInfo.name}" (pass { force: true } to override)`
      );
    }
    if (!ns) {
      const engine = app ?? resolveAppConfig(vars);
      if (!engine) throw this.#missingBinding();
      return this.#triggerThroughEngine(
        engine,
        payload,
        opts,
        { parentRunId, rootRunId: parentRootId, childKey: derived?.key },
        inTask
      );
    }
    const queue = resolveTriggerQueue(opts.queue, this.def, this.id);
    // A trigger a run records derives its run id from that run, this task,
    // and the call's key, so every attempt of the call names the same run.
    // Any other trigger mints one before enqueueing, so a retry after a
    // Durable Object reset cannot create a second run.
    const mintedRunId = derived
      ? await deriveTriggeredRunId(derived.parentRunId, this.id, derived.key)
      : newRunId();
    // Shard routing. The same concurrencyKey always lands on the same shard, so
    // a lane never spans shards and lane fairness stays global. Without a
    // concurrency key the same idempotencyKey always lands on the same shard,
    // so deduplication works against that shard's own key table; with one,
    // the key deduplicates only among triggers sharing the concurrency key
    // (documented, and pinned by a test). Runs with neither route by
    // run id, which spreads them evenly. A derived run id routes the same way
    // on every attempt, as do the keys, so a repeat reaches the shard the
    // first attempt did.
    const ownQueue = queueNameOf(this.def.queue, this.id);
    const shardKey = queueShardKey(
      queue,
      shardIndexFor(
        opts.concurrencyKey ?? opts.idempotencyKey ?? mintedRunId,
        queueShardsOf(queue, queue === ownQueue ? this.def.queue : undefined)
      )
    );
    // A derived run deduplicates on `child:<runId>`, the key the spawn path
    // uses, so a repeat is a read of the run that exists, whatever became of
    // it. A caller's own key is held beside it and keeps its meaning: a run
    // already holding it is the run this call returns, and a run that fails
    // releases it.
    const idempotencyKey =
      opts.idempotencyKey ?? (derived ? childIdemKey(mintedRunId) : undefined);
    // A body's trigger in a pass that runs inside the engine carries its
    // run's call chain, whatever env the body passed, and its run records the
    // child from the reply (see `EngineLink`).
    const link = inTask && parentContext ? engineLinkOf(parentContext) : undefined;
    const enqueued = retryDOCall(() => {
      const stub = ns.get(
        ns.idFromName(queueDOName(envInfo.name, shardKey))
      ) as unknown as QueueStub;
      return stub.enqueue({
        env: envInfo.name,
        queue: shardKey,
        taskId: this.id,
        payload: superjson.stringify(payload),
        runId: mintedRunId,
        delay: opts.delay !== undefined ? parseDuration(opts.delay) : undefined,
        idempotencyKey,
        derived: derived !== undefined,
        tags: opts.tags,
        concurrencyKey: opts.concurrencyKey,
        parentRunId: parentRunId !== undefined && isRunId(parentRunId) ? parentRunId : undefined,
        rootRunId: parentRootId !== undefined && isRunId(parentRootId) ? parentRootId : undefined,
        recordOnParent: link ? false : undefined,
        chain: link?.chain(),
        // Who started it through a request, which the run records (the
        // trigger route sets it; a trigger from code has none).
        ...(initiator === undefined ? {} : { initiator }),
      });
    });
    // Register enqueueing with waitUntil so an unawaited trigger may finish
    // after the request handler returns.
    ambient?.waitUntil?.(enqueued.catch(() => {}));
    // When triggering outside a task body without an idempotency key, the
    // minted runId is final, so mint the public token in parallel with enqueue.
    const speculativeToken =
      mintToken && idempotencyKey === undefined
        ? mintPublicToken(
            { run: mintedRunId },
            { secret: signingSecretOrFallback(vars), env: envInfo.name, expiresIn: opts.publicTokenExpiresIn }
          )
        : undefined;
    const reply = await enqueued;
    const runId = reply.runId;
    // The queue was told not to record this child on its parent, so the
    // parent's run object does, here in the same turn the reply arrived in.
    // A run that already existed is listed when it is this call's own: its
    // id derives from the call, so an earlier attempt whose reply was lost
    // made the same one. Under a caller's key the queue may instead answer
    // with a run another trigger made, which is not this run's child. The
    // list is for display, so failing to write it does not fail the trigger.
    if (link && (!reply.deduplicated || runId === mintedRunId)) {
      try {
        link.recordChild({ runId, taskId: this.id, createdAt: Date.now() });
      } catch (err) {
        console.warn(`[runmill] could not list ${runId} as a child of its parent`, err);
      }
    }
    // What the queue answered: true when the run already existed, whether
    // an earlier attempt of this same call made it (its reply was lost, or a
    // step that made it was retried) or another trigger did under the
    // caller's key.
    const deduplicated = reply.deduplicated;
    // Return a string token from every trigger outside a task body. Keyless
    // open mode uses a fallback value that the authenticated handler never
    // accepts.
    const publicAccessToken = !mintToken
      ? undefined
      : speculativeToken !== undefined && runId === mintedRunId
        ? await speculativeToken
        : await mintPublicToken(
            { run: runId },
            { secret: signingSecretOrFallback(vars), env: envInfo.name, expiresIn: opts.publicTokenExpiresIn }
          );
    return new RunHandle<O>(
      doBackend(ns, envInfo.name, runId, vars),
      runId,
      this.id,
      deduplicated,
      publicAccessToken,
      opts.publicTokenExpiresIn
    );
  }

  /**
   * Trigger over the engine's HTTP API. The app identifies itself on the
   * request, which is how a deployment the engine has not seen gets its
   * manifest fetched and registered without a step of its own.
   */
  async #triggerThroughEngine(
    app: AppConfig,
    payload: P,
    opts: TriggerOptions,
    parent: { parentRunId?: string; rootRunId?: string; childKey?: string },
    inTask: boolean
  ): Promise<RunHandle<O>> {
    const duration = durationString;
    const res = await engineFetch(app, `/api/tasks/${encodeURIComponent(this.id)}/trigger`, {
      method: "POST",
      body: JSON.stringify({
        payloadSuperjson: superjson.stringify(payload),
        idempotencyKey: opts.idempotencyKey,
        delay: duration(opts.delay),
        tags: opts.tags,
        concurrencyKey: opts.concurrencyKey,
        queue: opts.queue === undefined ? undefined : typeof opts.queue === "string" ? opts.queue : opts.queue.name,
        publicTokenExpiresIn: duration(opts.publicTokenExpiresIn),
        force: opts.force,
        parentRunId: parent.parentRunId,
        rootRunId: parent.rootRunId,
        childKey: parent.parentRunId !== undefined ? parent.childKey : undefined,
      }),
    });
    if (!res.ok) {
      let body: { error?: string; code?: string; issues?: ReadonlyArray<StandardSchemaV1.Issue> } = {};
      try {
        body = (await res.json()) as typeof body;
      } catch {
        // Not JSON.
      }
      if (res.status === 403) throw new TaskDisabledError(body.error ?? `task "${this.id}" is disabled`);
      if (res.status === 400 && body.issues) throw new PayloadValidationError(this.id, body.issues);
      if (res.status === 413) throw new PayloadTooLargeError(body.error ?? `the payload of "${this.id}" is too large`);
      if (res.status === 400 && body.code === "queue_unknown") {
        const queue = opts.queue === undefined ? undefined : typeof opts.queue === "string" ? opts.queue : opts.queue.name;
        throw new EngineQueueUnknownError(this.id, queue ?? queueNameOf(this.def.queue, this.id));
      }
      throw new Error(`trigger "${this.id}" failed (${res.status}): ${body.error ?? res.statusText}`);
    }
    const body = (await res.json()) as { runId: RunId; deduplicated: boolean; token: string };
    // A body running inside the engine that triggers over HTTP may be
    // reaching another deployment, whose queue cannot list the child on this
    // run, so the run lists it here as well. When the engine is this one its
    // queue lists the child too, which rewrites nothing. A run that already
    // existed under a caller's key may be another trigger's and is left out.
    const parentContext = inTask ? currentTaskContext() : undefined;
    const link = parentContext ? engineLinkOf(parentContext) : undefined;
    if (link && (!body.deduplicated || opts.idempotencyKey === undefined)) {
      try {
        link.recordChild({ runId: body.runId, taskId: this.id, createdAt: Date.now() });
      } catch (err) {
        console.warn(`[runmill] could not list ${body.runId} as a child of its parent`, err);
      }
    }
    // A task body's handle mints on demand on every pass, the first one too,
    // so what it offers does not depend on which pass made the call.
    return new RunHandle<O>(
      httpBackend(app, body.runId),
      body.runId,
      this.id,
      body.deduplicated,
      inTask ? undefined : body.token,
      opts.publicTokenExpiresIn
    );
  }
}

/** A duration as the engine's HTTP API takes it. */
function durationString(value: DurationInput | undefined): string | undefined {
  return value === undefined ? undefined : typeof value === "number" ? `${value}ms` : value;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Payload accepted by a task handle, as in `PayloadOf<typeof sendReceipt>`.
 * A schema task resolves to the schema's input type, matching what `trigger`
 * accepts before defaults and transforms apply.
 */
export type PayloadOf<T> = T extends TaskHandle<infer P, any> ? P : unknown;

/** Output returned by a task handle, as in `OutputOf<typeof sendReceipt>`. */
export type OutputOf<T> = T extends TaskHandle<any, infer O> ? O : unknown;
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * A trigger-time queue override must reference a queue the deploy configured
 * so a typo cannot route work through a new queue.
 */
function resolveTriggerQueue(
  override: string | QueueHandle | undefined,
  def: TaskDef<any, any, string>,
  taskId: string
): string {
  if (override === undefined) return queueNameOf(def.queue, taskId);
  const name = typeof override === "string" ? override : override.name;
  if (!sdkConfig().queues.includes(name)) {
    throw new EngineQueueUnknownError(taskId, name);
  }
  return name;
}

export class EngineQueueUnknownError extends Error {
  override readonly name = "EngineQueueUnknownError";
  constructor(taskId: string, queueName: string) {
    super(
      `cannot trigger "${taskId}" on queue "${queueName}": not a configured queue. ` +
        `Define it with queue({ name: "${queueName}" }) on a task, or in createRunmill({ queues }).`
    );
  }
}

// `const Id` preserves the literal task ID so `runmill/client` can check
// `client.trigger("send-receipt", ...)` from a type-only task import.
//
// With `schema`, triggers accept its input type and the task body receives
// its output type after defaults and transforms.
export function task<S extends StandardSchemaV1<any, any>, O = unknown, const Id extends string = string>(
  def: Omit<TaskDef<StandardSchemaV1.InferOutput<S>, O, Id>, "schema"> & { schema: S }
): TaskHandle<StandardSchemaV1.InferInput<S>, O, Id>;
export function task<P = void, O = unknown, const Id extends string = string>(
  def: TaskDef<P, O, Id>
): TaskHandle<P, O, Id>;
export function task(def: TaskDef<any, any, string>): TaskHandle<any, any, string> {
  return new TaskHandle(def);
}
