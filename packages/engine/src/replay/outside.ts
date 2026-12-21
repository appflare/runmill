/**
 * Seeing a task body start work outside the engine as the call is made: a
 * call through one of its bindings (`ctx.env`), or a `fetch`.
 *
 * The executor turns order matching off for the rest of a pass once the body
 * has awaited work outside the engine (see `opaque` in `executor.ts`). It
 * used to see that only as time passing: a macrotask going by while nothing
 * of the engine's was in flight. I/O that settles before that macrotask (a
 * Durable Object in the same isolate answering at once, sub-millisecond I/O
 * in a Node runner) went unseen, and a call after it could keep a child that
 * an earlier pass started for another call (issue #45). What is seen here is
 * the call itself, however fast it settles. The macrotask stays as the
 * fallback for I/O nothing here wraps: sockets, a client that holds a
 * binding it got from somewhere other than `ctx.env`, a module that keeps
 * its own reference to `fetch`.
 *
 * Bindings: the executor hands the body `watchEnv(env)`, a view of the
 * host's `env` in which every binding, and every object a binding's method
 * returns synchronously (a Durable Object stub, a D1 statement, an id), is
 * a proxy. A call through one that returns a promise (or any thenable) has
 * started I/O, and is reported. A call that returns anything else (an id, a
 * stub, a prepared statement, `writeDataPoint`) has not, and is not.
 * Primitives, plain objects, arrays and well-known data classes are handed
 * out as they are, so a JSON variable reads exactly as before. A view is
 * made per pass and reports to that pass only.
 *
 * `fetch`: `watchFetch` replaces the global `fetch` once per isolate with
 * one that asks its resolvers which pass, if any, the calling code belongs
 * to. The resolver reads the async context (the SDK's task context), so two
 * passes running at once in one isolate never report each other's calls,
 * and a request handler's `fetch` reports to none.
 *
 * Whether a reported call counts is the executor's decision (see
 * `outsideCall` there): not inside a step, not inside engine work, not after
 * the pass ended. Runmill's own calls to the engine never come here: the SDK
 * and engine reach the Runmill namespace unwrapped (`findRunmillNamespace`)
 * and the engine's HTTP API through `unwatchedFetch`.
 */

/** Told that the body started a call outside the engine; `what` names it for a message. */
export type OutsideCall = (what: string) => void;

/** Which pass, if any, the code running now belongs to: its `OutsideCall`, or undefined. */
export type OutsideResolver = () => OutsideCall | undefined;

interface Shared {
  /** Each watching proxy, to the object or function it stands for. */
  raw: WeakMap<object, object>;
}

/**
 * Shared through a registered symbol, so an app that ends up with two copies
 * of this module still unwraps what the other copy wrapped.
 */
const shared: Shared = (() => {
  const key = Symbol.for("runmill.outside");
  const g = globalThis as { [key: symbol]: Shared | undefined };
  return (g[key] ??= { raw: new WeakMap() });
})();

/** What `value` stands for, when it is one of the proxies `watchEnv` hands out; otherwise `value`. */
export function unwrapBinding<T>(value: T): T {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
  return (shared.raw.get(value as object) as T | undefined) ?? value;
}

/**
 * Classes whose instances are data, never a binding: handed out as they
 * are. Web platform objects among them would also break as proxies once
 * passed to a native API (`new Response(proxiedStream)`).
 */
let dataClasses: Function[] | undefined;
/** `isDataInstance` by prototype: every binding of a kind shares one, so it is decided once. */
const dataByProto = new WeakMap<object, boolean>();
function isDataInstance(v: object): boolean {
  const proto = Object.getPrototypeOf(v) as object | null;
  if (proto === null) return false;
  const known = dataByProto.get(proto);
  if (known !== undefined) return known;
  const data = checkDataInstance(v);
  dataByProto.set(proto, data);
  return data;
}
function checkDataInstance(v: object): boolean {
  if (dataClasses === undefined) {
    const g = globalThis as Record<string, unknown>;
    const names = [
      "Date", "RegExp", "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "Error", "Promise", "ArrayBuffer",
      "SharedArrayBuffer", "ReadableStream", "WritableStream", "TransformStream", "Request", "Response",
      "Headers", "Blob", "FormData", "URL", "URLSearchParams", "EventTarget", "AbortController",
      "TextEncoder", "TextDecoder",
    ];
    dataClasses = names.map((n) => g[n]).filter((c): c is Function => typeof c === "function");
  }
  for (const c of dataClasses) if (v instanceof c) return true;
  return false;
}

const isThenable = (v: unknown): boolean =>
  v !== null &&
  (typeof v === "object" || typeof v === "function") &&
  typeof (v as { then?: unknown }).then === "function";

/** Whether `v` is handed out behind a proxy: a binding, or something a binding made. */
function watchable(v: unknown): v is object {
  if (typeof v === "function") return !shared.raw.has(v);
  if (typeof v !== "object" || v === null) return false;
  if (shared.raw.has(v) || Array.isArray(v) || ArrayBuffer.isView(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) return false;
  if (isThenable(v)) return false;
  return !isDataInstance(v);
}

/**
 * The arguments of a call through a proxy, with every proxy in them (at the
 * top, or inside arrays and plain objects) replaced by what it stands for:
 * a native method rejects a proxy where it expects its own object (a
 * `DurableObjectId`, a D1 statement in a batch), and a proxy cannot be
 * serialized for RPC. Copies only what holds one.
 */
function unwrapArgs(args: unknown[]): unknown[] {
  let out: unknown[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const u = unwrapDeep(a, 8);
    if (u !== a) (out ??= args.slice())[i] = u;
  }
  return out ?? args;
}

function unwrapDeep(v: unknown, depth: number): unknown {
  if (v === null || (typeof v !== "object" && typeof v !== "function")) return v;
  const raw = shared.raw.get(v);
  if (raw !== undefined) return raw;
  if (depth === 0 || typeof v === "function") return v;
  if (Array.isArray(v)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < v.length; i++) {
      const u = unwrapDeep(v[i], depth - 1);
      if (u !== v[i]) (out ??= v.slice())[i] = u;
    }
    return out ?? v;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return v;
  let out: Record<string, unknown> | undefined;
  for (const k of Object.keys(v)) {
    const item = (v as Record<string, unknown>)[k];
    const u = unwrapDeep(item, depth - 1);
    if (u !== item) (out ??= { ...(v as Record<string, unknown>) })[k] = u;
  }
  return out ?? v;
}

/**
 * The proxies one parent handed out, by property, with the value each was
 * made for: a getter that returns another object gets another proxy.
 */
type Children = Map<PropertyKey, { raw: unknown; proxy: object }>;

/**
 * `v`, the value of property `p`, as the body is handed it: the proxy made
 * for it before when it is the same value, a new one when it is watchable,
 * and otherwise itself.
 */
function handOut(children: Children, p: PropertyKey, v: unknown, label: string, note: OutsideCall): unknown {
  const hit = children.get(p);
  if (hit !== undefined && hit.raw === v) return hit.proxy;
  if (!watchable(v)) return v;
  const proxy = watch(v, `${label}.${String(p)}`, note);
  children.set(p, { raw: v, proxy });
  return proxy;
}

/**
 * A proxy for a binding, or for something a binding made, named `label` in a
 * message. Reading a property hands out its value, behind a proxy of its own
 * when it is watchable. Calling it (when it is a function) calls what it
 * stands for, with `this` and the arguments unwrapped, and reports the call
 * when it returned a thenable.
 */
function watch(raw: object, label: string, note: OutsideCall): object {
  const children: Children = new Map();
  const handler: ProxyHandler<object> = {
    get(target, p) {
      // Getters run against the object itself: a native one checks `this`.
      const v = Reflect.get(target, p, target);
      if (p === "constructor" || v === null || (typeof v !== "object" && typeof v !== "function")) return v;
      const hit = children.get(p);
      if (hit !== undefined && hit.raw === v) return hit.proxy;
      if (!watchable(v)) return v;
      // A proxy must hand out a non-configurable, read-only property as it is.
      const own = Reflect.getOwnPropertyDescriptor(target, p);
      if (own !== undefined && own.configurable === false && own.writable === false) return v;
      return handOut(children, p, v, label, note);
    },
  };
  if (typeof raw === "function") {
    handler.apply = (target, thisArg, args: unknown[]) => {
      const result = Reflect.apply(target as (...a: unknown[]) => unknown, unwrapBinding(thisArg), unwrapArgs(args));
      if (isThenable(result)) {
        note(label);
        return result;
      }
      return watchable(result) ? watch(result, `${label}()`, note) : result;
    };
  }
  const proxy = new Proxy(raw, handler);
  shared.raw.set(proxy, raw);
  return proxy;
}

/**
 * The `env` a task body is handed for one pass: `env` itself for anything
 * that is not an object, and otherwise a view of it that hands out each
 * binding behind a proxy reporting to `note` (see the top of this file).
 * Writes, deletes and key listings go to `env` itself, as they did when the
 * body was handed `env`.
 *
 * The view is a proxy over an empty object rather than over `env`, so a
 * frozen or non-configurable `env` property can still be handed out behind
 * a proxy.
 */
export function watchEnv<E>(env: E, note: OutsideCall): E {
  if (env === null || typeof env !== "object" || shared.raw.has(env as object)) return env;
  const raw = env as object;
  const children: Children = new Map();
  const view = new Proxy(
    {},
    {
      get(_, p) {
        const v = Reflect.get(raw, p, raw);
        if (v === null || (typeof v !== "object" && typeof v !== "function")) return v;
        return handOut(children, p, v, "env", note);
      },
      has: (_, p) => Reflect.has(raw, p),
      ownKeys: () => Reflect.ownKeys(raw),
      getOwnPropertyDescriptor(_, p) {
        const d = Reflect.getOwnPropertyDescriptor(raw, p);
        if (d === undefined) return undefined;
        const value = "value" in d ? handOut(children, p, d.value, "env", note) : undefined;
        return "value" in d ? { ...d, value, configurable: true } : { ...d, configurable: true };
      },
      set: (_, p, v) => Reflect.set(raw, p, v),
      deleteProperty: (_, p) => Reflect.deleteProperty(raw, p),
      defineProperty: (_, p, d) => Reflect.defineProperty(raw, p, d),
      getPrototypeOf: () => Reflect.getPrototypeOf(raw),
      preventExtensions: () => false,
    }
  );
  shared.raw.set(view, raw);
  return view as E;
}

/** What the watched global `fetch` carries: the function it calls, and who to ask. */
interface FetchWatch {
  resolvers: Set<OutsideResolver>;
  /** Calls through `unwatchedFetch` running now, synchronously. */
  bypass: number;
}

const FETCH_WATCH = Symbol.for("runmill.fetchWatch");

function fetchWatchOf(f: unknown): FetchWatch | undefined {
  return typeof f === "function" ? (f as { [FETCH_WATCH]?: FetchWatch })[FETCH_WATCH] : undefined;
}

/** The origin a `fetch` was called for, for a message; never the path or query, which can hold a secret. */
function originOf(input: unknown): string {
  try {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url?: unknown })?.url;
    return typeof url === "string" ? new URL(url).origin : "a request";
  } catch {
    return "a request";
  }
}

/**
 * Watch the global `fetch`: from now on a call to it asks `resolve` which
 * pass the calling code belongs to, and reports itself to that pass. Once
 * per isolate; a second call (another copy of the SDK) adds its resolver to
 * the same watch. Something that wraps `fetch` after this wraps the watched
 * one, and something that captured `fetch` before this keeps the original,
 * which the engine then sees only as time passing.
 */
export function watchFetch(resolve: OutsideResolver): void {
  const g = globalThis as { fetch?: unknown };
  const original = g.fetch;
  if (typeof original !== "function") return;
  // Already watched, by this copy or another, possibly under a wrapper.
  const found = fetchWatchOf(original) ?? (g as { [FETCH_WATCH]?: FetchWatch })[FETCH_WATCH];
  if (found !== undefined) {
    found.resolvers.add(resolve);
    return;
  }
  const state: FetchWatch = { resolvers: new Set([resolve]), bypass: 0 };
  const raw = original as (...args: unknown[]) => unknown;
  const watched = function fetch(this: unknown, ...args: unknown[]): unknown {
    if (state.bypass === 0) {
      for (const r of state.resolvers) {
        let note: OutsideCall | undefined;
        try {
          note = r();
        } catch {
          note = undefined;
        }
        if (note !== undefined) {
          note(`fetch to ${originOf(args[0])}`);
          break;
        }
      }
    }
    return Reflect.apply(raw, this, args);
  };
  // What the runtime hangs on its `fetch` (Bun's `fetch.preconnect`) stays.
  for (const key of Reflect.ownKeys(original)) {
    if (key === "length" || key === "name" || key === "prototype" || Object.hasOwn(watched, key)) continue;
    const d = Reflect.getOwnPropertyDescriptor(original, key);
    if (d !== undefined) Object.defineProperty(watched, key, d);
  }
  Object.defineProperty(watched, FETCH_WATCH, { value: state });
  Object.defineProperty(globalThis, FETCH_WATCH, { value: state, configurable: true });
  g.fetch = watched;
}

/**
 * `fetch` for Runmill's own calls to the engine, which are never work
 * outside the engine: the global `fetch` (so whatever instruments it still
 * sees them), with the watch told to look away for the synchronous length
 * of the call.
 */
export function unwatchedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const state = (globalThis as { [FETCH_WATCH]?: FetchWatch })[FETCH_WATCH];
  if (state === undefined) return fetch(input, init);
  state.bypass += 1;
  try {
    return fetch(input, init);
  } finally {
    state.bypass -= 1;
  }
}
