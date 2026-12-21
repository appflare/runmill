/**
 * The watched `env` a task body is handed (`watchEnv`), against the real
 * bindings of this workerd: which calls it reports as work outside the
 * engine the body started, to which pass, and that everything else, the
 * promises its calls return among it, reads and behaves as the raw `env`
 * does. What the executor does with a report is `sequential-identity`'s
 * subject.
 */
import { env } from "cloudflare:test";
import { types } from "node:util";
import { describe, expect, it } from "vitest";
import { findRunmillNamespace, unwatched, unwrapBinding, watchEnv } from "../src/index";
import { runAsBody, watchFetch, type BodyScope } from "../src/replay/outside";

/** A scope that reports to `calls`, as a pass's does. */
const scopeOf = (calls: string[]): BodyScope => ({ note: (what) => void calls.push(what) });

/** A promise of a class of its own, as a library's is. */
class Deferred<T> extends Promise<T> {}

/** A thenable that does its work only once something calls its `then`, as a query builder does. */
class LazyQuery {
  constructor(private readonly sql: string) {}
  then<A>(onFulfilled: (rows: string[]) => A): Promise<A> {
    return Promise.resolve([this.sql]).then(onFulfilled);
  }
}

/** A binding written in JavaScript, like D1's: a session made synchronously, read asynchronously. */
class Db {
  readonly name = "db";
  session(): Session {
    return new Session();
  }
  self(): Db {
    return this;
  }
  query(sql: string): LazyQuery {
    return new LazyQuery(sql);
  }
  stream(): ReadableStream<Uint8Array> {
    return new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("row")), c.close()) });
  }
  log(_line: string): void {}
  /** The same promise every time, as a client's cached answer is. */
  readonly cached = Promise.resolve("cached");
  cachedAnswer(): Promise<string> {
    return this.cached;
  }
  subclassed(): Deferred<string> {
    return Deferred.resolve("subclassed") as Deferred<string>;
  }
  async failing(): Promise<string> {
    throw new Error("refused");
  }
}
class Session {
  async first(sql: string): Promise<string> {
    return `first of ${sql}`;
  }
}

const raw = () => ({
  RUNMILL: env.RUNMILL,
  R2_ARCHIVE: (env as unknown as { R2_ARCHIVE: R2Bucket }).R2_ARCHIVE,
  DB: new Db(),
  CONFIG: { plans: ["trial", "paid"] },
  LIST: [1, 2, 3],
  NAME: "runmill",
  helper: (x: number) => x + 1,
});

/** A view of a fresh `env`, and a body that reports to `calls`: `body(fn)` runs `fn` as that pass's body. */
function watched() {
  const calls: string[] = [];
  const base = raw();
  const view = watchEnv(base);
  const body = <T>(fn: () => T): T => runAsBody(scopeOf(calls), fn);
  return { base, view, calls, body };
}

describe("a body's env", () => {
  it("reads as the raw env: keys, variables, one stable proxy per binding", () => {
    const { base, view, calls } = watched();
    expect(Object.keys(view)).toEqual(Object.keys(base));
    expect("RUNMILL" in view).toBe(true);
    expect(view.NAME).toBe("runmill");
    // Plain data is handed out as it is.
    expect(view.CONFIG).toBe(base.CONFIG);
    expect(view.LIST).toBe(base.LIST);
    expect(JSON.stringify(view.CONFIG)).toBe('{"plans":["trial","paid"]}');
    // A binding is one proxy, standing for the binding.
    expect(view.RUNMILL).toBe(view.RUNMILL);
    expect(view.RUNMILL).not.toBe(base.RUNMILL);
    expect(unwrapBinding(view.RUNMILL)).toBe(base.RUNMILL);
    expect(unwrapBinding(view)).toBe(base);
    expect(view.DB instanceof Db).toBe(true);
    expect(view.DB.name).toBe("db");
    // The same object, however it is reached, and the same function.
    expect(view.DB.self()).toBe(view.DB);
    expect(view.DB.session).toBe(view.DB.session);
    expect(view.helper).toBe(view.helper);
    expect(view.helper(1)).toBe(2);
    // One view per env: what a pass caches by `ctx.env` the next pass finds.
    expect(watchEnv(base)).toBe(view);
    const cache = new WeakMap<object, string>([[view, "cached"]]);
    expect(cache.get(watchEnv(base))).toBe("cached");
    // A watched env is not watched again, and anything else is left alone.
    expect(watchEnv(view)).toBe(view);
    expect(watchEnv(undefined)).toBe(undefined);
    expect(calls).toEqual([]);
  });

  it("writes go to the raw env, and what is written reads back as itself", () => {
    const { base, view } = watched();
    const v = view as Record<string, unknown>;
    v.ADDED = 1;
    expect((base as Record<string, unknown>).ADDED).toBe(1);
    delete v.ADDED;
    expect("ADDED" in base).toBe(false);
    const client = new Session();
    v.client = client;
    expect(v.client).toBe(client);
    Object.defineProperty(view, "other", { value: client, configurable: true, writable: true });
    expect(v.other).toBe(client);
  });

  it("can be frozen, as the raw env could, and still watches its bindings", async () => {
    const { base, view, calls, body } = watched();
    expect(Object.freeze(view)).toBe(view);
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(base)).toBe(true);
    expect(() => {
      (view as Record<string, unknown>).NAME = "other";
    }).toThrow(TypeError);
    expect(view.NAME).toBe("runmill");
    expect(Object.keys(view)).toEqual(Object.keys(base));
    expect(Object.getOwnPropertyDescriptor(view, "DB")?.value).toBe(view.DB);
    await body(() => view.DB.session().first("q"));
    expect(calls).toEqual(["env.DB.session().first"]);
  });

  it("a view of an env that is already frozen", async () => {
    const base = Object.freeze(raw());
    const view = watchEnv(base);
    const calls: string[] = [];
    expect(Object.isFrozen(view)).toBe(true);
    expect(view.DB).not.toBe(base.DB);
    expect(view.DB).toBe(view.DB);
    await runAsBody(scopeOf(calls), () => view.DB.session().first("q"));
    expect(calls).toEqual(["env.DB.session().first"]);
  });

  it("a spread copy keeps the bindings watched", async () => {
    const { view, calls, body } = watched();
    const copy = { ...view };
    await body(() => copy.DB.session().first("select 1"));
    expect(calls).toEqual(["env.DB.session().first"]);
  });

  it("Durable Objects: an id and a stub are not calls, a fetch and an RPC are", async () => {
    const { view, calls, body } = watched();
    await body(async () => {
      const id = view.RUNMILL.idFromName("outside-calls-probe");
      const stub = view.RUNMILL.get(id);
      expect(stub.id.equals(view.RUNMILL.idFromName("outside-calls-probe"))).toBe(true);
      expect(String(stub.id)).toBe(id.toString());
      expect(calls).toEqual([]);
      const res = await stub.fetch("https://probe/");
      await res.arrayBuffer();
      expect(calls).toEqual(["env.RUNMILL.get().fetch"]);
      // An RPC method, which the stub answers for any name: its promise is
      // not a native one, is seen as it is made, and is the stub's own.
      const rpc = (stub as unknown as { peekState(): Promise<unknown> }).peekState();
      expect(calls).toEqual(["env.RUNMILL.get().fetch", "env.RUNMILL.get().peekState"]);
      expect(unwrapBinding(rpc)).toBe(rpc);
      await rpc.then(
        () => undefined,
        () => undefined
      );
    });
  });

  it("R2: each call that returns a promise is one, and native arguments still work", async () => {
    const { view, calls, body } = watched();
    const key = `outside-calls/${crypto.randomUUID()}`;
    await body(async () => {
      await view.R2_ARCHIVE.put(key, new Blob(["hello"]).stream());
      const got = await view.R2_ARCHIVE.get(key);
      expect(await got!.text()).toBe("hello");
      await view.R2_ARCHIVE.delete(key);
    });
    expect(calls).toEqual(["env.R2_ARCHIVE.put", "env.R2_ARCHIVE.get", "env.R2_ARCHIVE.delete"]);
  });

  it("a JavaScript binding: a call that returns nothing or a stream is not one", async () => {
    const { view, calls, body } = watched();
    await body(async () => {
      view.DB.log("line");
      const stream = view.DB.stream();
      // Handed out as it is, so a native API takes it.
      expect(await new Response(stream).text()).toBe("row");
      expect(calls).toEqual([]);
      const { first } = view.DB.session();
      expect(await first.call(view.DB.session(), "q")).toBe("first of q");
    });
    expect(calls).toEqual(["env.DB.session().first.call"]);
  });
});

describe("what counts: a call the body starts", () => {
  it("as it starts, however it is waited on or not: each counts once", async () => {
    for (const shape of [
      (p: Promise<string>) => p,
      (p: Promise<string>) => p.then((v) => v.length),
      (p: Promise<string>) => Promise.all([p]),
      (p: Promise<string>) => p.catch(() => "none"),
      (p: Promise<string>) => void p,
      (p: Promise<string>) => void p.finally(() => {}),
      (p: Promise<string>) => void Promise.allSettled([p]),
    ]) {
      const { view, calls, body } = watched();
      await body(async () => {
        const p = view.DB.session().first("q");
        expect(calls).toEqual(["env.DB.session().first"]);
        await shape(p);
      });
      expect(calls).toEqual(["env.DB.session().first"]);
    }
  });

  it("a thenable that does its work only once awaited counts when it is made", async () => {
    const { view, calls, body } = watched();
    await body(async () => {
      const q = view.DB.query("select 1");
      expect(calls).toEqual(["env.DB.query"]);
      expect(await q).toEqual(["select 1"]);
    });
    expect(calls).toEqual(["env.DB.query"]);
  });
});

describe("what a call returns is the binding's own", () => {
  it("the same promise, with its own prototype and constructor", async () => {
    const { base, view, body } = watched();
    await body(async () => {
      const p = view.DB.cachedAnswer();
      expect(p).toBe(base.DB.cached);
      expect(Object.getPrototypeOf(p)).toBe(Promise.prototype);
      expect(p.constructor).toBe(Promise);
      expect(types.isPromise(p)).toBe(true);
      expect(await Promise.prototype.then.call(p, (v) => v)).toBe("cached");
    });
  });

  it("a promise subclass stays itself", async () => {
    const { view, body } = watched();
    await body(async () => {
      const p = view.DB.subclassed();
      expect(p).toBeInstanceOf(Deferred);
      expect(Object.getPrototypeOf(p)).toBe(Deferred.prototype);
      expect(types.isPromise(p)).toBe(true);
      expect(p.then((v) => v)).toBeInstanceOf(Deferred);
      expect(await Promise.prototype.then.call(p, (v) => v)).toBe("subclassed");
    });
  });

  it("a fetch's response promise is fetch's own", async () => {
    watchFetch();
    const calls: string[] = [];
    let p!: Promise<Response>;
    await runAsBody(scopeOf(calls), async () => {
      p = fetch("https://outside-calls.invalid/").catch(() => new Response(null, { status: 599 }));
    });
    expect(calls).toEqual(["fetch https://outside-calls.invalid"]);
    expect(Object.getPrototypeOf(p)).toBe(Promise.prototype);
    expect((await p).status).toBe(599);
    expect(fetch.name).toBe("fetch");
    expect(fetch.length).toBe(1);
  });

  it("an awaited, caught call that rejected at once leaves no unhandled rejection", async () => {
    const { view, calls, body } = watched();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: Event) => unhandled.push((e as PromiseRejectionEvent).reason);
    addEventListener("unhandledrejection", onUnhandled);
    try {
      await body(async () => {
        // Already rejected when it is returned, as a refused call is, and
        // awaited in the same turn.
        await expect(view.DB.failing()).rejects.toThrow("refused");
        await view.DB.failing().catch(() => undefined);
        try {
          await view.DB.failing();
        } catch {
          // handled
        }
      });
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      removeEventListener("unhandledrejection", onUnhandled);
    }
    expect(calls).toEqual(["env.DB.failing", "env.DB.failing", "env.DB.failing"]);
    expect(unhandled).toEqual([]);
  });
});

describe("whose call it is: the async context", () => {
  it("no body's context: nothing is told", async () => {
    const { view, calls } = watched();
    await view.DB.session().first("q");
    expect(calls).toEqual([]);
  });

  it("a step's or engine work's call, also one it leaves running, is not the body's", async () => {
    const { view, calls, body } = watched();
    await body(async () => {
      await unwatched(async () => {
        await view.DB.session().first("in step");
        setTimeout(() => void view.DB.session().first("left running").then((v) => v.length), 0);
        queueMicrotask(() => void view.DB.session().first("left running"));
      });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(calls).toEqual([]);
  });

  it("two passes report to their own pass, through one env", async () => {
    const base = raw();
    const a: string[] = [];
    const b: string[] = [];
    await Promise.all([
      runAsBody(scopeOf(a), async () => {
        await new Promise((r) => setTimeout(r, 2));
        await watchEnv(base).DB.session().first("a");
      }),
      runAsBody(scopeOf(b), async () => {
        await watchEnv(base).R2_ARCHIVE.head("none");
        await new Promise((r) => setTimeout(r, 4));
      }),
    ]);
    expect([a, b]).toEqual([["env.DB.session().first"], ["env.R2_ARCHIVE.head"]]);
  });

  it("a client cached on one pass reports to the pass that uses it", async () => {
    const base = raw();
    const first: string[] = [];
    const second: string[] = [];
    let session: Session | undefined;
    await runAsBody(scopeOf(first), async () => {
      session ??= watchEnv(base).DB.session();
    });
    await runAsBody(scopeOf(second), () => session!.first("q"));
    expect([first, second]).toEqual([[], ["env.DB.session().first"]]);
  });

  it("a timer an ended pass's body left keeps only its emptied scope, and reports to no one", async () => {
    const { view, calls } = watched();
    const scope = scopeOf(calls);
    let fired!: () => void;
    const done = new Promise<void>((r) => (fired = r));
    await runAsBody(scope, async () => {
      setTimeout(() => {
        void view.DB.session().first("late");
        fired();
      }, 1);
    });
    // What the executor does when the pass ends.
    scope.note = undefined;
    await done;
    expect(calls).toEqual([]);
  });

  it("Runmill finds its own namespace unwatched, so its calls to the engine are never reported", () => {
    const { base, view } = watched();
    const ns = findRunmillNamespace(view as Record<string, unknown>, undefined, {
      binding: "RUNMILL",
      className: undefined,
    });
    expect(ns).toBe(base.RUNMILL);
  });
});
