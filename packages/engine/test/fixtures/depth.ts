/**
 * Subrequest depth, as Cloudflare may count it, for an engine class in a test
 * worker. Local workerd counts nothing, so without this a call chain of any
 * length runs here, and a test of the engine's own count proves only that the
 * count agrees with itself.
 *
 * What every rule shares:
 * - A call from outside the namespace (the test, standing in for a Worker
 *   request at depth 0) arrives at depth 1, and an alarm at depth 0.
 * - An object's outgoing call is one deeper than the incoming request the
 *   object is charged with at that moment, its current request.
 * - A call deeper than `DEPTH_LIMIT` is refused with the platform's message,
 *   before it reaches the callee. The figure is the one Cloudflare documents
 *   for Workers calling Workers ("A Worker cannot call itself or another
 *   Worker more than 16 times"); none is documented for Durable Objects.
 *
 * Which request is current is the part nobody outside Cloudflare can see:
 * workerd's `IoContext::getCurrentIncomingRequest` answers it, and the depth
 * counter itself is not in the public source. `depth.rule` picks one of three
 * readings of that source:
 * - `newest`: the request whose handler started last, kept after it returns.
 * - `revert`: the same, except that when a handler returns, the newest
 *   request still running becomes current again (what the
 *   `IO_CHANNELS_FROM_RUNNING_REQUEST` autogate answers). The last request to
 *   finish stays current while no other runs.
 * - `arrival`: a request is current from the moment it is delivered, before
 *   its handler passes the input gate, and stays current until another is
 *   delivered; its handler starting changes nothing. A handler that waited
 *   at the gate then runs charged with whatever arrived after it. The most
 *   mixing of chains any reading allows, so an upper bound rather than a
 *   guess.
 *
 * The depth rides as one extra trailing argument on every stub call an object
 * makes, and the wrapped methods take it off before the engine sees the call.
 * The object making a call is the one whose code is running, told by the
 * async context, so an env captured anywhere (`moduleEnv`) is charged the same
 * way as the env the object was built with. A call an object makes on itself
 * is not a request.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const DEPTH_LIMIT = 16;

export type DepthRule = "newest" | "revert" | "arrival";

export interface DepthCall {
  method: string;
  /** Durable Object id of the callee. */
  obj: string;
  /** The callee's name, when the engine or the test named it. */
  name?: string;
  depth: number;
  /** The engine's own count on the call, where it carries one. */
  chain?: number;
  /** The call's first argument when it is a string, such as `finish`'s run id. */
  key?: string;
}

/** Every call made between objects of a depth-limited class, and every refusal. */
export const depth = {
  rule: "newest" as DepthRule,
  calls: [] as DepthCall[],
  /** Terminal runs recorded on index shards (supports both single and batched index writes). */
  settled: [] as Array<{ env: string; runId: string; queue?: string }>,
  refused: [] as Array<{ method: string; depth: number; from?: string }>,
  reset(): void {
    this.calls.length = 0;
    this.settled.length = 0;
    this.refused.length = 0;
  },
  /** Name of the object whose code is running, when the engine named it. */
  runningIn(): string | undefined {
    const s = als.getStore();
    return s && names.get(s.id);
  },
};

/**
 * A last argument for a call from the test that makes it arrive at `d`
 * rather than 1: a chain whose head sits behind calls the engine does not
 * count, such as a schedule's tick kicked by the alert hub.
 */
export function at(d: number): object {
  return { __depth: d } satisfies Hop;
}

interface ObjectState {
  id: string;
  /** Depth of the request this object is charged with now. */
  current: number;
  /** Requests whose handlers are running, oldest first. */
  running: Array<{ depth: number }>;
}

interface Hop {
  __depth: number;
  /** Made current where it was sent (`arrival`), so not again where it lands. */
  stamped?: boolean;
}

const als = new AsyncLocalStorage<ObjectState>();
const states = new WeakMap<object, ObjectState>();
const byId = new Map<string, ObjectState>();
/** Object names by id, as the engine asked for them. */
const names = new Map<string, string>();

function stateFor(id: string): ObjectState {
  let s = byId.get(id);
  if (!s) byId.set(id, (s = { id, current: 0, running: [] }));
  return s;
}

function isHop(value: unknown): value is Hop {
  return value !== null && typeof value === "object" && typeof (value as Hop).__depth === "number";
}

/** The engine's count, read from where each counted method carries it. */
function chainOf(method: string, args: unknown[]): number | undefined {
  const at = (i: number) => args[i] as { chain?: number } | undefined;
  switch (method) {
    case "start":
    case "resume":
    case "enqueue":
    case "enqueueMany":
    case "settleBatchMember":
      return at(0)?.chain;
    case "finish":
      return args[2] as number | undefined;
    case "release":
      return args[5] as number | undefined;
    case "requeuePendingVersion":
      return args[1] as number | undefined;
    case "completeWaitpoint":
      return at(2)?.chain;
    default:
      return undefined;
  }
}

function limitStub(stub: object, calleeId: string, owner: ObjectState | undefined): object {
  return new Proxy(stub, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof prop !== "string" || typeof value !== "function") return value;
      if (prop === "then" || prop === "catch" || prop === "finally") return value;
      // Plain HTTP into an object is not an engine call this models.
      if (prop === "fetch" || prop === "connect") return value.bind(target);
      return (...args: unknown[]) => {
        // A test that names the depth its call arrives at (`at`) sends it.
        const named = args[args.length - 1];
        if (isHop(named)) {
          if (depth.rule === "arrival") {
            stateFor(calleeId).current = named.__depth;
            named.stamped = true;
          }
          return (target as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args);
        }
        const from = als.getStore() ?? owner;
        const d = (from?.current ?? 0) + 1;
        if (d > DEPTH_LIMIT) {
          depth.refused.push({ method: prop, depth: d, from: from && names.get(from.id) });
          return Promise.reject(
            new Error(
              "Subrequest depth limit exceeded. This request recursed through Workers too many times."
            )
          );
        }
        const stamped = depth.rule === "arrival" && from?.id !== calleeId;
        if (stamped) stateFor(calleeId).current = d;
        const hop: Hop = { __depth: d, stamped };
        return (target as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args, hop);
      };
    },
  });
}

function limitNamespace(ns: object, owner: ObjectState | undefined): object {
  return new Proxy(ns, {
    get(nsTarget, nsProp) {
      const f = Reflect.get(nsTarget, nsProp);
      if (typeof f !== "function") return f;
      const call = f as (...x: unknown[]) => unknown;
      if (nsProp === "idFromName") {
        return (name: string) => {
          const id = call.call(nsTarget, name) as DurableObjectId;
          names.set(id.toString(), name);
          return id;
        };
      }
      if (nsProp === "get") {
        return (id: DurableObjectId, ...rest: unknown[]) =>
          limitStub(call.call(nsTarget, id, ...rest) as object, id.toString(), owner);
      }
      if (nsProp === "getByName") {
        return (name: string, ...rest: unknown[]) => {
          const id = (nsTarget as DurableObjectNamespace).idFromName(name).toString();
          names.set(id, name);
          return limitStub(call.call(nsTarget, name, ...rest) as object, id, owner);
        };
      }
      return call.bind(nsTarget);
    },
  });
}

function limitEnv(env: unknown, owner: ObjectState | undefined, alias: Record<string, string>): unknown {
  return new Proxy(env as object, {
    get(target, prop) {
      const key = typeof prop === "string" && alias[prop] !== undefined ? alias[prop]! : prop;
      const value = Reflect.get(target, key);
      if (!value || typeof value !== "object" || typeof (value as { idFromName?: unknown }).idFromName !== "function") {
        return value;
      }
      return limitNamespace(value as object, owner);
    },
  });
}

function settle(s: ObjectState, entry: { depth: number }): void {
  const i = s.running.indexOf(entry);
  if (i >= 0) s.running.splice(i, 1);
  if (depth.rule === "revert" && s.running.length > 0) s.current = s.running[s.running.length - 1]!.depth;
}

function limitMethod(name: string, orig: (...a: unknown[]) => unknown) {
  return function (this: object, ...args: unknown[]) {
    const s = states.get(this);
    if (!s || als.getStore() === s) return orig.apply(this, args);
    let d = name === "alarm" ? 0 : 1;
    let stamped = false;
    if (isHop(args[args.length - 1])) {
      const hop = args.pop() as Hop;
      d = hop.__depth;
      stamped = hop.stamped === true;
    }
    const entry = { depth: d };
    s.running.push(entry);
    if (!stamped) s.current = d;
    depth.calls.push({
      method: name,
      obj: s.id,
      name: names.get(s.id),
      depth: d,
      chain: chainOf(name, args),
      key: typeof args[0] === "string" ? args[0] : undefined,
    });
    if (name === "upsertIndexRun" || name === "upsertIndexRuns") {
      const a = args[0] as { env?: string; row?: { runId: string; status: string; queue?: string }; rows?: Array<{ runId: string; status: string; queue?: string }> } | undefined;
      const rows = a?.rows ?? (a?.row ? [a.row] : []);
      for (const r of rows) {
        if (r.status === "completed" || r.status === "failed" || r.status === "canceled") {
          depth.settled.push({ env: a?.env ?? "", runId: r.runId, queue: r.queue });
        }
      }
    }
    let result: unknown;
    try {
      result = als.run(s, () => orig.apply(this, args));
    } catch (err) {
      settle(s, entry);
      throw err;
    }
    if (result && typeof (result as Promise<unknown>).then === "function") {
      (result as Promise<unknown>).then(
        () => settle(s, entry),
        () => settle(s, entry)
      );
    } else {
      settle(s, entry);
    }
    return result;
  };
}

/**
 * `ns` for the test's own calls: they arrive at depth 1, or where `at` says,
 * and the objects they name are known by name.
 */
export function testNamespace(ns: DurableObjectNamespace): DurableObjectNamespace {
  return limitNamespace(ns, undefined) as DurableObjectNamespace;
}

let lastEnv: { env: unknown; alias: Record<string, string> } | undefined;

/**
 * The env the last depth-limited object was built with, as a task body would
 * hold it from module scope or `cloudflare:workers` rather than from its
 * context. Its calls are charged to whichever object's code makes them.
 */
export function moduleEnv<E = Record<string, unknown>>(): E {
  if (!lastEnv) throw new Error("no depth-limited object has been built yet");
  return limitEnv(lastEnv.env, undefined, lastEnv.alias) as E;
}

/**
 * Wrap an engine class so its objects call each other under the depth limit.
 * `alias` reads one binding under another's name, so a class can serve the
 * name the SDK resolves (`RUNMILL`) from a namespace of its own.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function depthLimited<T extends new (...a: any[]) => object>(
  Base: T,
  opts: { alias?: Record<string, string> } = {}
): T {
  const alias = opts.alias ?? {};
  const Limited = class extends (Base as new (ctx: DurableObjectState, env: unknown) => object) {
    constructor(ctx: DurableObjectState, env: unknown) {
      const s = stateFor(ctx.id.toString());
      // A new instance runs none of the requests an earlier one was serving.
      s.running.length = 0;
      lastEnv = { env, alias };
      super(ctx, limitEnv(env, s, alias));
      states.set(this, s);
    }
  };
  const seen = new Set<string>();
  for (let proto = Base.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    if (proto.constructor?.name === "DurableObject") break;
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === "constructor" || seen.has(name)) continue;
      seen.add(name);
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (!desc || typeof desc.value !== "function") continue;
      Object.defineProperty(Limited.prototype, name, {
        configurable: true,
        writable: true,
        value: limitMethod(name, desc.value as (...a: unknown[]) => unknown),
      });
    }
  }
  return Limited as unknown as T;
}
