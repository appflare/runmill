/**
 * The watched `env` a task body is handed (`watchEnv`), against the real
 * bindings of this workerd: which calls it reports as work outside the
 * engine the body waited on, to which pass, and that everything else reads
 * and behaves as the raw `env` does. What the executor does with a report
 * is `sequential-identity`'s subject.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { findRunmillNamespace, unwatched, unwrapBinding, watchEnv } from "../src/index";
import { runAsBody } from "../src/replay/outside";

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
  const body = <T>(fn: () => T): T => runAsBody((what) => calls.push(what), fn);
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
    await runAsBody((w) => calls.push(w), () => view.DB.session().first("q"));
    expect(calls).toEqual(["env.DB.session().first"]);
  });

  it("a spread copy keeps the bindings watched", async () => {
    const { view, calls, body } = watched();
    const copy = { ...view };
    await body(() => copy.DB.session().first("select 1"));
    expect(calls).toEqual(["env.DB.session().first"]);
  });

  it("Durable Objects: an id and a stub are not calls, an awaited fetch and RPC are", async () => {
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
      // not a native one, and is watched all the same.
      await (stub as unknown as { peekState(): Promise<unknown> }).peekState().then(
        () => undefined,
        () => undefined
      );
      expect(calls).toEqual(["env.RUNMILL.get().fetch", "env.RUNMILL.get().peekState"]);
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

describe("what counts: a call the body waits on", () => {
  it("a call nothing waits on, or only catches, is fire-and-forget", async () => {
    const { view, calls, body } = watched();
    await body(async () => {
      void view.DB.session().first("telemetry");
      view.DB.session().first("telemetry").catch(() => {});
      void view.DB.session().first("telemetry").finally(() => {});
      void (view.RUNMILL.get(view.RUNMILL.idFromName("outside-calls-probe")) as unknown as { peekState(): Promise<unknown> })
        .peekState()
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(calls).toEqual([]);
  });

  it("awaited, given a fulfilment handler, put in Promise.all, or awaited after a catch: each counts", async () => {
    for (const wait of [
      (p: Promise<string>) => p,
      (p: Promise<string>) => p.then((v) => v.length),
      (p: Promise<string>) => Promise.all([p]),
      (p: Promise<string>) => Promise.race([p]),
      (p: Promise<string>) => p.catch(() => "none"),
      (p: Promise<string>) => (async () => p)(),
    ]) {
      const { view, calls, body } = watched();
      await body(async () => {
        await wait(view.DB.session().first("q"));
      });
      expect(calls).toEqual(["env.DB.session().first"]);
    }
  });

  it("a watched promise is still a Promise", async () => {
    const { view, body } = watched();
    await body(async () => {
      const p = view.DB.session().first("q");
      expect(p instanceof Promise).toBe(true);
      expect(Object.prototype.toString.call(p)).toBe("[object Promise]");
      expect(await p).toBe("first of q");
    });
  });

  it("a thenable that does its work only once awaited counts when awaited, not when built", async () => {
    const { view, calls, body } = watched();
    await body(async () => {
      const q = view.DB.query("select 1");
      expect(calls).toEqual([]);
      expect(await q).toEqual(["select 1"]);
    });
    expect(calls).toEqual(["env.DB.query"]);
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
      runAsBody((w) => a.push(w), () => watchEnv(base).DB.session().first("a")),
      runAsBody((w) => b.push(w), () => watchEnv(base).R2_ARCHIVE.head("none")),
    ]);
    expect([a, b]).toEqual([["env.DB.session().first"], ["env.R2_ARCHIVE.head"]]);
  });

  it("a client cached on one pass reports to the pass that uses it", async () => {
    const base = raw();
    const first: string[] = [];
    const second: string[] = [];
    let session: Session | undefined;
    await runAsBody(
      (w) => first.push(w),
      async () => {
        session ??= watchEnv(base).DB.session();
      }
    );
    await runAsBody((w) => second.push(w), () => session!.first("q"));
    expect([first, second]).toEqual([[], ["env.DB.session().first"]]);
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
