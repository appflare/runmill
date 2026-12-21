/**
 * Seeing a task body wait on work outside the engine as it does so: a call
 * through one of its bindings (`ctx.env`), or a `fetch`.
 *
 * The executor turns order matching off for the rest of a pass once the body
 * has waited on work outside the engine (see `opaque` in `executor.ts`). It
 * used to see that only as time passing: a macrotask going by while nothing
 * of the engine's was in flight. I/O that settles before that macrotask (a
 * Durable Object in the same isolate answering at once, sub-millisecond I/O
 * in a Node runner) went unseen, and a call after it could keep a child that
 * an earlier pass started for another call (issue #45). What is seen here is
 * the wait itself, however fast the I/O settles. The macrotask stays as the
 * fallback for I/O nothing here wraps: sockets, a client that holds a
 * binding it got from somewhere other than `ctx.env`, a module that keeps
 * its own reference to `fetch`.
 *
 * **Who made the call.** One async context (an `AsyncLocalStorage`, shared
 * by every copy of this module through a registered symbol) says, for the
 * code running now, which pass's body it belongs to, if any. The executor
 * runs the body with its pass's `OutsideCall` there (`runAsBody`), and each
 * step, each piece of engine work and each of Runmill's own requests with
 * none (`unwatched`). Everything a piece of code starts inherits its
 * context, so a call a step leaves running (a timer it set) stays the
 * step's, a branch of the body stays the body's, and two passes running at
 * once in one isolate never see each other's calls. Bindings and `fetch`
 * read the same context: there is no other attribution.
 *
 * **What counts.** A call made in a body's context that returns a promise
 * (or any thenable) has started I/O. It counts once code *waits* on it:
 * attaches a fulfilment handler to it, or to a promise made from it by
 * `then`, `catch` or `finally`. `await`, `.then(f)`, `Promise.all` (and
 * `race`, `any`, `allSettled`), and returning it from an async function or a
 * `then` callback all do. A call nothing waits on (`void fetch(url)`,
 * `env.QUEUE.send(m).catch(() => {})`) is fire-and-forget: the body's calls
 * after it reach the engine in the same order whatever it does, so it does
 * not count. A rejection handler alone (`catch`) or a `finally` is not a
 * wait; the promise either returns is watched the same way. The pass that
 * counts it is the one whose body made the call, and only while that pass
 * is still running.
 *
 * **Bindings.** `watchEnv(env)` is a view of the host's `env`, made once per
 * `env` object, so `ctx.env` is the same object on every pass, and a client
 * a body caches from it (`db ??= drizzle(ctx.env.DB)`) reports to whichever
 * pass is calling it. Every binding, and every object a binding's method
 * returns synchronously (a Durable Object stub, a D1 statement, an id), is a
 * proxy: one per object, so `env.DB.self() === env.DB`. Primitives, plain
 * objects, arrays, well-known data classes, and anything the body wrote
 * through the view are handed out as they are.
 *
 * **`fetch`.** `watchFetch` replaces the global `fetch` once per isolate,
 * with one that watches the promise of a call made in a body's context and
 * returns any other call's untouched.
 *
 * Runmill's own calls to the engine never count: the SDK and engine reach
 * the Runmill namespace unwrapped (`findRunmillNamespace`), and the engine's
 * HTTP API inside `unwatched`, which also covers whatever another wrapper of
 * `fetch` awaits before it calls the watched one.
 */

/** Told that the body waited on a call outside the engine; `what` names it for a message. */
export type OutsideCall = (what: string) => void;

/** The part of `AsyncLocalStorage` used here: the engine does not import `node:async_hooks` itself. */
interface AsyncStorage<T> {
  run<R>(store: T, fn: () => R): R;
  getStore(): T | undefined;
}
type AsyncStorageClass = new () => AsyncStorage<unknown>;

interface Shared {
  /** Each watching proxy, to the object or function it stands for. */
  raw: WeakMap<object, object>;
  /** Each `env` object, to its view. */
  views: WeakMap<object, object>;
  /** Each binding object (not a function) handed out watched, to its proxy. */
  objects: WeakMap<object, object>;
  /** Objects and functions the body wrote through a view, read back as themselves. */
  asIs: WeakSet<object>;
  /**
   * The context that names the pass whose body the running code belongs to;
   * `null` once it was looked for and this runtime has none.
   */
  scope?: AsyncStorage<OutsideCall | undefined> | null;
  /** Set once the global `fetch` is watched. */
  fetchWatched?: boolean;
}

/**
 * Shared through a registered symbol, so a module evaluated again (a dev
 * server's reload, a test runner's module reset) or a second copy of the
 * SDK uses the same context and the same watched `fetch`, and wraps
 * nothing twice.
 */
const shared: Shared = (() => {
  const key = Symbol.for("runmill.outside");
  const g = globalThis as { [key: symbol]: Shared | undefined };
  const s = (g[key] ??= {} as Shared);
  s.raw ??= new WeakMap();
  s.views ??= new WeakMap();
  s.objects ??= new WeakMap();
  s.asIs ??= new WeakSet();
  return s;
})();

/**
 * The async context, made on first use. The SDK hands over the class it
 * imports (`provideAsyncLocalStorage`); without it, Node, Bun and workerd
 * (with `nodejs_compat`) give it through `process.getBuiltinModule`. A
 * runtime with neither sees outside work only as time passing.
 */
function scopeStorage(): AsyncStorage<OutsideCall | undefined> | undefined {
  if (shared.scope !== undefined) return shared.scope ?? undefined;
  let Als: unknown;
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    Als = (proc?.getBuiltinModule?.("node:async_hooks") as { AsyncLocalStorage?: unknown } | undefined)
      ?.AsyncLocalStorage;
  } catch {
    Als = undefined;
  }
  shared.scope = typeof Als === "function" ? (new (Als as AsyncStorageClass)() as AsyncStorage<OutsideCall | undefined>) : null;
  return shared.scope ?? undefined;
}

/** Give the engine `AsyncLocalStorage`, for a runtime where `process.getBuiltinModule` does not. Once is enough. */
export function provideAsyncLocalStorage(Als: AsyncStorageClass): void {
  if (shared.scope) return;
  shared.scope = new Als() as AsyncStorage<OutsideCall | undefined>;
}

/** The `OutsideCall` of the pass whose body the running code belongs to, if any. */
function currentOutsideCall(): OutsideCall | undefined {
  const s = shared.scope === undefined ? scopeStorage() : shared.scope;
  return s?.getStore();
}

/** Run `fn` as a pass's body: a call it makes outside the engine and waits on is told to `note`. */
export function runAsBody<T>(note: OutsideCall, fn: () => T): T {
  const s = scopeStorage();
  return s ? s.run(note, fn) : fn();
}

/**
 * Run `fn` as work that is not a body's: a step, engine work, Runmill's own
 * request to the engine. Nothing it starts, or that what it starts starts
 * later, counts against a body.
 */
export function unwatched<T>(fn: () => T): T {
  const s = shared.scope === undefined ? scopeStorage() : shared.scope;
  return s && s.getStore() !== undefined ? s.run(undefined, fn) : fn();
}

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
  if (typeof v === "function") return !shared.raw.has(v) && !shared.asIs.has(v);
  if (typeof v !== "object" || v === null) return false;
  if (shared.raw.has(v) || shared.asIs.has(v) || Array.isArray(v) || ArrayBuffer.isView(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) return false;
  if (isThenable(v)) return false;
  return !isDataInstance(v);
}

/** Read back as itself: a value the body wrote through a view or a binding. */
function keepAsIs(v: unknown): void {
  if (v !== null && (typeof v === "object" || typeof v === "function") && !shared.raw.has(v)) shared.asIs.add(v);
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
 * A call a body made outside the engine, waiting to be waited on. Shared by
 * every promise made from the call's, so it is told once.
 */
interface Wait {
  readonly what: string;
  readonly note: OutsideCall;
  waited?: boolean;
}

/** `w` was waited on: tell its pass, the first time. */
function waitedOn(w: Wait): void {
  if (w.waited) return;
  w.waited = true;
  w.note(w.what);
}

/** `{ what, note }` for the body the running code belongs to, or undefined outside one. */
function waitHere(what: string): Wait | undefined {
  const note = currentOutsideCall();
  return note === undefined ? undefined : { what, note };
}

/** The call each watched promise stands for (see `Pending`). */
const waits = new WeakMap<object, Wait>();

/**
 * The prototype a native promise of a body's outside call is given: still a
 * `Promise` in every way (`instanceof`, `Promise.all`), but no
 * longer one whose `constructor` is `Promise`, so `await` asks its `then`
 * like any thenable's rather than reading its state directly. A `then` with
 * a fulfilment handler is a wait, and counts; what `then`, `catch` and
 * `finally` return is watched the same way, so `await p.catch(f)` counts and
 * `void p.catch(f)` does not. Never constructed: `pending` reparents the
 * promise the call returned.
 */
class Pending<T> extends Promise<T> {
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }
  override then<A = T, B = never>(
    onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): Promise<A | B> {
    const w = waits.get(this);
    if (w !== undefined && typeof onFulfilled === "function") waitedOn(w);
    return pending(super.then(onFulfilled, onRejected), w);
  }
  override catch<B = never>(onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<T | B> {
    return pending(super.then(undefined, onRejected), waits.get(this));
  }
  override finally(onFinally?: (() => void) | null): Promise<T> {
    // `Promise.prototype.finally` calls `this.then` with two handlers, which
    // would count as a wait: the same steps, through the native `then`.
    const f = onFinally;
    const derived =
      typeof f !== "function"
        ? super.then(f, f)
        : super.then(
            (v) => Promise.resolve(f()).then(() => v),
            (e) =>
              Promise.resolve(f()).then(() => {
                throw e;
              })
          );
    return pending(derived, waits.get(this)) as Promise<T>;
  }
}

/**
 * `result`, what a call `w` names returned, watched: a native promise is
 * given `Pending`'s prototype, any other thenable (a Durable Object RPC's
 * promise, which also pipelines calls) is handed out behind a proxy that
 * watches its `then`. Anything else, or with no `w`, is `result` itself.
 */
function pending<T>(result: T, w: Wait | undefined): T {
  // Once its pass was told, nothing made from the call needs watching.
  if (w === undefined || w.waited || result === null || (typeof result !== "object" && typeof result !== "function")) {
    return result;
  }
  const proto = Object.getPrototypeOf(result);
  if (proto === Promise.prototype || proto === Pending.prototype) {
    if (proto === Promise.prototype) Object.setPrototypeOf(result, Pending.prototype);
    waits.set(result as object, w);
    return result;
  }
  return isThenable(result) ? (watch(result as object, w.what, w) as T) : result;
}

/**
 * The proxies one parent handed out, by property, with the value each was
 * made for: a getter that returns another object gets another proxy.
 */
type Children = Map<PropertyKey, { raw: unknown; proxy: object }>;

/** The proxy for `v`, a binding object: the same one wherever it is reached. */
function objectProxy(v: object, label: string): object {
  const known = shared.objects.get(v);
  if (known !== undefined) return known;
  const proxy = watch(v, label);
  shared.objects.set(v, proxy);
  return proxy;
}

/**
 * `v`, the value of property `p` of the parent named `label`, as the body
 * is handed it: the proxy made for it before when it is the same value, a
 * new one when it is watchable, and otherwise itself. A function gets a
 * proxy per parent and property, so a message names the binding it was
 * reached through; an object gets one wherever it is reached.
 */
function handOut(children: Children, p: PropertyKey, v: unknown, label: string): unknown {
  const hit = children.get(p);
  if (hit !== undefined && hit.raw === v) return hit.proxy;
  if (!watchable(v)) return v;
  const name = `${label}.${String(p)}`;
  const proxy = typeof v === "function" ? watch(v, name) : objectProxy(v, name);
  children.set(p, { raw: v, proxy });
  return proxy;
}

/**
 * A proxy for a binding, for something a binding made, or (with `wait`) for
 * the thenable a call returned, named `label` in a message.
 *
 * Reading a property hands out its value, behind a proxy of its own when it
 * is watchable. Calling it (when it is a function) calls what it stands
 * for, with `this` and the arguments unwrapped; a thenable it returns in a
 * body's context is watched (see `pending`). On a thenable, `then`, `catch`
 * and `finally` are watched as `Pending`'s are: for `wait`, or else for the
 * body reading them (`await stub.someProperty` on a Durable Object stub).
 */
function watch(raw: object, label: string, wait?: Wait): object {
  const children: Children = new Map();
  const handler: ProxyHandler<object> = {
    get(target, p) {
      // Getters run against the object itself: a native one checks `this`.
      const v = Reflect.get(target, p, target);
      if (p === "constructor" || v === null || (typeof v !== "object" && typeof v !== "function")) return v;
      if ((p === "then" || p === "catch" || p === "finally") && typeof v === "function" && isThenable(target)) {
        const w = wait ?? waitHere(label);
        if (w !== undefined) {
          return (...args: unknown[]) => {
            if (p === "then" && typeof args[0] === "function") waitedOn(w);
            return pending(Reflect.apply(v as (...a: unknown[]) => unknown, target, args), w);
          };
        }
      }
      const hit = children.get(p);
      if (hit !== undefined && hit.raw === v) return hit.proxy;
      if (!watchable(v)) return v;
      // A proxy must hand out a non-configurable, read-only property as it is.
      const own = Reflect.getOwnPropertyDescriptor(target, p);
      if (own !== undefined && own.configurable === false && own.writable === false) return v;
      return handOut(children, p, v, label);
    },
    set(target, p, v) {
      keepAsIs(v);
      return Reflect.set(target, p, v, target);
    },
  };
  if (typeof raw === "function") {
    handler.apply = (target, thisArg, args: unknown[]) => {
      const result = Reflect.apply(target as (...a: unknown[]) => unknown, unwrapBinding(thisArg), unwrapArgs(args));
      if (isThenable(result)) return pending(result, waitHere(label));
      return watchable(result) ? objectProxy(result, `${label}()`) : result;
    };
  }
  const proxy = new Proxy(raw, handler);
  shared.raw.set(proxy, raw);
  return proxy;
}

/**
 * The `env` a task body is handed: `env` itself for anything that is not an
 * object, and otherwise its view (see the top of this file), the same one
 * on every pass. Writes, deletes, key listings and `Object.freeze` go to
 * `env` itself, as they did when the body was handed `env`; what the body
 * writes reads back as itself.
 *
 * The view is a proxy over an object of its own rather than over `env`, so
 * a frozen or non-configurable `env` property can still be handed out
 * behind a proxy. A proxy's invariants are checked against that object, so
 * it mirrors each property of `env` that cannot change any more, and all of
 * them once `env` stops being extensible.
 */
export function watchEnv<E>(env: E): E {
  if (env === null || typeof env !== "object" || shared.raw.has(env as object)) return env;
  const raw = env as object;
  const known = shared.views.get(raw);
  if (known !== undefined) return known as E;
  const children: Children = new Map();
  const target: object = {};
  const out = (p: PropertyKey, v: unknown): unknown =>
    v === null || (typeof v !== "object" && typeof v !== "function") ? v : handOut(children, p, v, "env");
  const mirror = (p: PropertyKey): void => {
    const d = Reflect.getOwnPropertyDescriptor(raw, p);
    if (d === undefined) Reflect.deleteProperty(target, p);
    else Reflect.defineProperty(target, p, "value" in d ? { ...d, value: out(p, d.value) } : d);
  };
  const isMirrored = (p: PropertyKey): boolean =>
    !Reflect.isExtensible(target) || Reflect.getOwnPropertyDescriptor(target, p) !== undefined;
  const view = new Proxy(target, {
    get: (_, p) => out(p, Reflect.get(raw, p, raw)),
    has: (_, p) => Reflect.has(raw, p),
    ownKeys: () => Reflect.ownKeys(raw),
    getOwnPropertyDescriptor(_, p) {
      const d = Reflect.getOwnPropertyDescriptor(raw, p);
      if (d === undefined) return undefined;
      if (d.configurable && !isMirrored(p)) return "value" in d ? { ...d, value: out(p, d.value) } : d;
      mirror(p);
      return Reflect.getOwnPropertyDescriptor(target, p);
    },
    set(_, p, v) {
      if (!Reflect.set(raw, p, v)) return false;
      keepAsIs(v);
      if (isMirrored(p)) mirror(p);
      return true;
    },
    defineProperty(_, p, d) {
      if (!Reflect.defineProperty(raw, p, d)) return false;
      if ("value" in d) keepAsIs(d.value);
      if (Reflect.getOwnPropertyDescriptor(raw, p)?.configurable === false || isMirrored(p)) mirror(p);
      return true;
    },
    deleteProperty(_, p) {
      if (!Reflect.deleteProperty(raw, p)) return false;
      Reflect.deleteProperty(target, p);
      return true;
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(raw),
    isExtensible: () => Reflect.isExtensible(target),
    preventExtensions() {
      if (!Reflect.preventExtensions(raw)) return false;
      for (const k of Reflect.ownKeys(raw)) mirror(k);
      return Reflect.preventExtensions(target);
    },
  });
  shared.raw.set(view, raw);
  shared.views.set(raw, view);
  // An `env` that is already frozen or sealed: its view is too.
  if (!Reflect.isExtensible(raw)) Reflect.preventExtensions(view);
  else for (const k of Reflect.ownKeys(raw)) if (Reflect.getOwnPropertyDescriptor(raw, k)?.configurable === false) mirror(k);
  return view as E;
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
 * Watch the global `fetch`: from now on the promise of a call made in a
 * body's context is watched (see `pending`), and any other call is passed
 * through untouched. Once per isolate, however many times this module is
 * evaluated or copied. Something that wraps `fetch` after this wraps the
 * watched one, and something that captured `fetch` before this keeps the
 * original, which the engine then sees only as time passing. A runtime
 * whose `fetch` cannot be replaced (frozen) is left as it is.
 */
export function watchFetch(): void {
  if (shared.fetchWatched) return;
  const g = globalThis as { fetch?: unknown };
  const original = g.fetch;
  if (typeof original !== "function") return;
  const raw = original as (...args: unknown[]) => unknown;
  // A method, so like the native one it has no `prototype` and is no constructor.
  const watched = {
    fetch(this: unknown, ...args: unknown[]): unknown {
      const note = currentOutsideCall();
      const result = Reflect.apply(raw, this, args);
      return note === undefined ? result : pending(result, { what: `fetch to ${originOf(args[0])}`, note });
    },
  }.fetch;
  Object.defineProperty(watched, "name", { value: "fetch", configurable: true });
  Object.defineProperty(watched, "length", { value: 1, configurable: true });
  // What the runtime hangs on its `fetch` (Bun's `fetch.preconnect`) stays.
  for (const key of Reflect.ownKeys(original)) {
    if (key === "length" || key === "name" || key === "prototype" || Object.hasOwn(watched, key)) continue;
    const d = Reflect.getOwnPropertyDescriptor(original, key);
    if (d !== undefined) Object.defineProperty(watched, key, d);
  }
  try {
    g.fetch = watched;
  } catch {
    return;
  }
  if (g.fetch === watched) shared.fetchWatched = true;
}

/**
 * `fetch` for Runmill's own calls to the engine, which are never work
 * outside the engine: the global `fetch` (so whatever instruments it still
 * sees them), called in no body's context, which also holds for what a
 * wrapper around it does after an `await`.
 */
export function unwatchedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return unwatched(() => fetch(input, init));
}
