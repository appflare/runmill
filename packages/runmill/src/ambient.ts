/**
 * Task APIs backed by the current `TaskContext` in AsyncLocalStorage.
 * Import `logger`, `metadata`, `wait`, `stream`, and `batch` once, then call
 * them from task bodies or their helper functions.
 */
import {
  parseDuration,
  retryDOCall,
  newWaitpointId,
  tokenDirDOName,
  tokenDOName,
  type BatchRunResult,
  type BatchTriggerResult,
  type DurationInput,
  type RunId,
  type LoggerApi,
  type MetadataApi,
  type StreamSource,
  type WaitApi,
  type TaskContext,
  assertTokenId,
  engineWorkOf,
} from "@runmill/engine";
import superjson from "superjson";
import { engineError, engineFetch, resolveAppConfig } from "./app";
import { ambientContext, currentTaskContext } from "./context";
import { sdkConfig } from "./config";
import { startBatch } from "./batches";
import { resolveEnvInfo } from "./env";
import { mintPublicToken, signingSecretOrFallback } from "./public-tokens";
import type { BoundInvocation } from "./task";

const logAt =
  (level: "debug" | "info" | "warn" | "error") =>
  (message: string, data?: Record<string, unknown>): void => {
    const ctx = currentTaskContext();
    if (ctx) ctx.logger[level](message, data);
    // Outside a run, send log messages to the console.
    // eslint-disable-next-line no-console
    else console[level === "debug" ? "log" : level](`[runmill] ${message}`, data ?? "");
  };

export const logger: LoggerApi = {
  debug: logAt("debug"),
  info: logAt("info"),
  warn: logAt("warn"),
  error: logAt("error"),
};

function requireCtx(what: string): TaskContext {
  const ctx = currentTaskContext();
  if (!ctx) throw new Error(`${what} can only be used inside a running task`);
  return ctx;
}

export const metadata: MetadataApi = {
  set: (key, value) => requireCtx("metadata.set").metadata.set(key, value),
  append: (key, value) => requireCtx("metadata.append").metadata.append(key, value),
  get: (key) => requireCtx("metadata.get").metadata.get(key),
  current: () => requireCtx("metadata.current").metadata.current(),
};

export interface CreateTokenOptions {
  /** Stable external ID. Runmill generates and memoizes a `wpt_` TypeID when omitted. */
  id?: string;
  /** Maximum time a run may wait on this token. Omit it to wait indefinitely. */
  timeout?: DurationInput;
  /**
   * Lifetime of `publicAccessToken` and `url`. Defaults to `timeout`, or
   * `"24h"` when no timeout is set.
   */
  expiresIn?: DurationInput;
  /**
   * Worker bindings, for a call outside a task and outside `withRunmill`.
   */
  env?: unknown;
}

/**
 * A waitpoint a run can park on. The object is plain JSON, so a trigger
 * payload can carry it to the task that waits on it. Carrying the whole token
 * stores its JWT in the run payload; `{ id, timeout }` is enough for
 * `wait.forToken`.
 */
export interface WaitToken {
  id: string;
  /**
   * JWT that may complete only this waitpoint. In keyless non-production
   * deployments, Runmill still returns a token but does not require it.
   */
  publicAccessToken: string;
  /**
   * POST a JSON body to this endpoint to complete the waitpoint. The URL is
   * absolute when `RUNMILL_PUBLIC_URL` is set and otherwise uses the handler
   * path. It includes the completion token in its query string, so treat the
   * URL as a credential.
   */
  url: string;
  timeout?: DurationInput;
}

export interface AmbientWait extends WaitApi {
  /**
   * Create a waitpoint that a browser or webhook can complete. Pass the
   * returned token to `wait.forToken` to suspend a run on it. Outside a task,
   * the environment comes from `withRunmill` or `opts.env`, and the token is
   * JSON data that a trigger payload can carry to the task that waits on it.
   */
  createToken(opts?: CreateTokenOptions): Promise<WaitToken>;
  /**
   * Complete a waitpoint by its stable ID. Every run waiting on it resumes.
   * A completion no waiting run takes is stored, up to ten per ID: for the
   * first run to park on an ID no run has waited on, and on an ID runs have
   * used, for a run created before the completion arrived. Returns `true`
   * when the completion was accepted (taken or stored) and `false` when it
   * was refused: ten completions of the ID are stored already, or a different
   * one is being delivered to the runs waiting on it.
   */
  complete(tokenId: string, payload: unknown, opts?: { env?: unknown }): Promise<boolean>;
}

/**
 * List a freshly minted token in the environment's waitpoint directory. This
 * is the mint half of the two registration points, the other being the run
 * object as it parks. Nothing waits on the result: a directory that refuses
 * the write costs a row in a listing, and `wait.createToken` still returns a
 * token that works.
 */
async function registerWaitpoint(
  vars: Record<string, unknown>,
  args: { tokenId: string; runId?: RunId; taskId?: string; timeout?: DurationInput }
): Promise<void> {
  try {
    const ns = vars[sdkConfig().binding] as DurableObjectNamespace | undefined;
    if (!ns) return;
    const envName = resolveEnvInfo(vars).name;
    const createdAt = Date.now();
    await retryDOCall(() => {
      const dir = ns.get(ns.idFromName(tokenDirDOName(envName))) as unknown as {
        registerWaitpoint(a: {
          env: string;
          tokenId: string;
          runId?: RunId;
          taskId?: string;
          createdAt: number;
          timeoutAt?: number;
        }): Promise<void>;
      };
      return dir.registerWaitpoint({
        env: envName,
        tokenId: args.tokenId,
        runId: args.runId,
        taskId: args.taskId,
        createdAt,
        // The run that parks on this token records the authoritative timeout.
        // Until one does, the token's own timeout is the best estimate of when
        // it stops mattering.
        timeoutAt: args.timeout === undefined ? undefined : createdAt + parseDuration(args.timeout),
      });
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[runmill] waitpoint directory write "${args.tokenId}" failed`, err);
  }
}

export const wait: AmbientWait = {
  for: async (duration) => requireCtx("wait.for").wait.for(duration),
  until: async (date) => requireCtx("wait.until").wait.until(date),
  forToken: async (opts) => requireCtx("wait.forToken").wait.forToken(opts),
  createToken: async (opts = {}) => {
    if (opts.id !== undefined) assertTokenId(opts.id, "wait.createToken");
    const ctx = currentTaskContext();
    const vars = (ctx
      ? ctx.env
      : (opts.env ?? ambientContext()?.env ?? resolveAppConfig()?.vars)) as
      | Record<string, unknown>
      | undefined;
    if (!vars) {
      throw new Error(
        "wait.createToken: call it inside a running task, inside withRunmill(env, ctx, ...), " +
          "pass { env }, or set RUNMILL_URL in an app"
      );
    }
    // Inside a run, memoize the ID so replay uses the same waitpoint. Outside
    // one there is no replay and the caller holds the token it created. Mint
    // the JWT on each pass so replay cannot restore an expired token.
    const id =
      opts.id ??
      (ctx
        ? ((await ctx.step.do("$createToken", () => newWaitpointId())) as string)
        : newWaitpointId());
    // Signing the token and listing it in the directory happen on every
    // pass, and are engine work: run them as such inside a run, so awaiting
    // them is not awaiting something outside the engine, and a call after
    // them in a body that does one thing at a time is still matched by its
    // order (a payload carrying `url` differs on every pass).
    const finish = async () => {
      const publicAccessToken = await mintPublicToken(
        { waitpoint: id },
        {
          secret: signingSecretOrFallback(vars),
          env: resolveEnvInfo(vars).name,
          expiresIn: opts.expiresIn ?? opts.timeout ?? "24h",
        }
      );
      // In a Worker the URL is the handler's own mount, made absolute by
      // RUNMILL_PUBLIC_URL. In an app it is the engine the app talks to.
      const app = vars[sdkConfig().binding] === undefined ? resolveAppConfig(vars) : undefined;
      const base =
        typeof vars.RUNMILL_PUBLIC_URL === "string" ? vars.RUNMILL_PUBLIC_URL.replace(/\/+$/, "") : "";
      const path = app
        ? `${app.url}/api/waitpoints/${encodeURIComponent(id)}/complete`
        : `${base}${sdkConfig().basePath}/api/waitpoints/${encodeURIComponent(id)}/complete`;
      const url = `${path}?token=${publicAccessToken}`;
      await registerWaitpoint(vars, {
        tokenId: id,
        runId: ctx?.run.id as RunId | undefined,
        taskId: ctx?.run.taskId,
        timeout: opts.timeout,
      });
      return { id, publicAccessToken, url, timeout: opts.timeout };
    };
    const work = ctx ? engineWorkOf(ctx) : undefined;
    return work ? work(finish) : finish();
  },
  complete: async (tokenId, payload, opts = {}) => {
    assertTokenId(tokenId, "wait.complete");
    const vars = (opts.env ?? ambientContext()?.env ?? resolveAppConfig()?.vars) as
      | Record<string, unknown>
      | undefined;
    if (!vars) {
      throw new Error(
        "wait.complete: no ambient runmill context, no { env } option, and no RUNMILL_URL"
      );
    }
    const envInfo = resolveEnvInfo(vars);
    const binding = sdkConfig().binding;
    const ns = vars[binding] as DurableObjectNamespace | undefined;
    if (!ns) {
      const app = resolveAppConfig(vars);
      if (!app) throw new Error(`missing DO namespace binding "${binding}"`);
      const res = await engineFetch(app, `/api/waitpoints/${encodeURIComponent(tokenId)}/complete`, {
        method: "POST",
        headers: { "x-runmill-superjson": "1" },
        body: superjson.stringify(payload),
      });
      if (res.status === 404) return false;
      if (!res.ok) throw await engineError(res, `completing waitpoint ${tokenId}`);
      return true;
    }
    return retryDOCall(() => {
      const dir = ns.get(ns.idFromName(tokenDOName(envInfo.name, tokenId))) as unknown as {
        completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
      };
      return dir.completeTokenById({
        env: envInfo.name,
        key: tokenId,
        resultJson: superjson.stringify(payload),
      });
    });
  },
};

/**
 * Persist a named stream on the current run. Subscribers receive chunks as
 * they arrive, and later subscribers first receive the stored chunks. The
 * promise resolves with the chunk count. Calling this outside a task rejects.
 */
export const stream = async (name: string, source: StreamSource): Promise<number> =>
  requireCtx("stream").stream(name, source);

/**
 * What `batch.triggerAndWait` returns: the batch's totals plus a paged
 * accessor for the member outcomes. A batch has no size limit, so the outcomes
 * are never all in memory at once; a settled batch is immutable, so paging it
 * is safe on every replay pass without memoizing anything.
 */
export type BatchResult<O> = BatchRunResult<O>;

export interface BatchTriggerOptions {
  /** Worker bindings to use when called outside a task and outside `withRunmill`. */
  env?: unknown;
  /**
   * Members per append call to the batch object. Defaults to 1,000, which is
   * the only enforced number on this path and normally invisible: a caller
   * passes the whole list and the SDK splits it.
   */
  chunk?: number;
}

const boundMembers = (items: Array<BoundInvocation<any, any>>) =>
  items.map((item) => ({ taskId: item.taskId, payload: item.payload, options: item.options }));

export const batch = {
  /**
   * Start every bound invocation as one batch and wait for all of it. The run
   * parks on the batch rather than on its members, so it wakes exactly once
   * however many members there are.
   *
   * The result carries the totals; call `outcomes()` for the member results in
   * item order, a page at a time.
   */
  async triggerAndWait<O>(items: Array<BoundInvocation<any, O>>): Promise<BatchResult<O>> {
    const ctx = requireCtx("batch.triggerAndWait");
    return (await ctx.batchTriggerAndWait(boundMembers(items))) as BatchResult<O>;
  },

  /**
   * Start every bound invocation as one batch and return as soon as the batch
   * is sealed. The batch object creates the child runs in the background, so
   * this returns at the same speed for ten members and ten million.
   *
   * Inside a run the call is memoized, so replay reports the same batch and
   * creates nothing twice. Outside one the environment comes from
   * `withRunmill` or `opts.env`, like `wait.createToken`.
   */
  async trigger(
    items: Array<BoundInvocation<any, any>>,
    opts: BatchTriggerOptions = {}
  ): Promise<BatchTriggerResult> {
    const ctx = currentTaskContext();
    if (ctx) return ctx.batchTrigger(boundMembers(items));
    return startBatch(
      boundMembers(items).map((member) => ({
        taskId: member.taskId,
        payload: superjson.stringify(member.payload),
        options: member.options,
      })),
      opts
    );
  },
};
