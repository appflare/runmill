/**
 * The watched `env` a task body is handed (`watchEnv`), against the real
 * bindings of this workerd: which calls it reports as work outside the
 * engine, and that everything else reads and behaves as the raw `env` does.
 * What the executor does with a report is `sequential-identity`'s subject.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { findRunmillNamespace, unwrapBinding, watchEnv } from "../src/index";

/** A binding written in JavaScript, like D1's: a session made synchronously, read asynchronously. */
class Db {
  readonly name = "db";
  session(): Session {
    return new Session();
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
});

function watched() {
  const calls: string[] = [];
  const base = raw();
  const view = watchEnv(base, (what) => calls.push(what));
  return { base, view, calls };
}

describe("a body's env", () => {
  it("reads as the raw env: keys, variables, identity of each binding", () => {
    const { base, view, calls } = watched();
    expect(Object.keys(view)).toEqual(Object.keys(base));
    expect("RUNMILL" in view).toBe(true);
    expect(view.NAME).toBe("runmill");
    // Plain data is handed out as it is.
    expect(view.CONFIG).toBe(base.CONFIG);
    expect(view.LIST).toBe(base.LIST);
    expect(JSON.stringify(view.CONFIG)).toBe('{"plans":["trial","paid"]}');
    // A binding is one proxy for the pass, standing for the binding.
    expect(view.RUNMILL).toBe(view.RUNMILL);
    expect(view.RUNMILL).not.toBe(base.RUNMILL);
    expect(unwrapBinding(view.RUNMILL)).toBe(base.RUNMILL);
    expect(unwrapBinding(view)).toBe(base);
    expect(view.DB instanceof Db).toBe(true);
    expect(view.DB.name).toBe("db");
    // A watched env is not watched again, and anything else is left alone.
    expect(watchEnv(view, () => {})).toBe(view);
    expect(watchEnv(undefined, () => {})).toBe(undefined);
    expect(calls).toEqual([]);
  });

  it("writes go to the raw env", () => {
    const { base, view } = watched();
    (view as Record<string, unknown>).ADDED = 1;
    expect((base as Record<string, unknown>).ADDED).toBe(1);
    delete (view as Record<string, unknown>).ADDED;
    expect("ADDED" in base).toBe(false);
  });

  it("a spread copy keeps the bindings watched", async () => {
    const { view, calls } = watched();
    const copy = { ...view };
    await copy.DB.session().first("select 1");
    expect(calls).toEqual(["env.DB.session().first"]);
  });

  it("Durable Objects: an id and a stub are not calls, a fetch and an RPC are", async () => {
    const { view, calls } = watched();
    const id = view.RUNMILL.idFromName("outside-calls-probe");
    const stub = view.RUNMILL.get(id);
    expect(stub.id.equals(view.RUNMILL.idFromName("outside-calls-probe"))).toBe(true);
    expect(String(stub.id)).toBe(id.toString());
    expect(calls).toEqual([]);
    const res = await stub.fetch("https://probe/");
    await res.arrayBuffer();
    expect(calls).toEqual(["env.RUNMILL.get().fetch"]);
    // An RPC method, which the stub answers for any name.
    await (stub as unknown as { peekState(): Promise<unknown> }).peekState().catch(() => undefined);
    expect(calls).toEqual(["env.RUNMILL.get().fetch", "env.RUNMILL.get().peekState"]);
  });

  it("R2: each call that returns a promise is one, and native arguments still work", async () => {
    const { view, calls } = watched();
    const key = `outside-calls/${crypto.randomUUID()}`;
    await view.R2_ARCHIVE.put(key, new Blob(["hello"]).stream());
    const got = await view.R2_ARCHIVE.get(key);
    expect(await got!.text()).toBe("hello");
    await view.R2_ARCHIVE.delete(key);
    expect(calls).toEqual(["env.R2_ARCHIVE.put", "env.R2_ARCHIVE.get", "env.R2_ARCHIVE.delete"]);
  });

  it("a JavaScript binding: a call that returns nothing or a stream is not one", async () => {
    const { view, calls } = watched();
    view.DB.log("line");
    const stream = view.DB.stream();
    // Handed out as it is, so a native API takes it.
    expect(await new Response(stream).text()).toBe("row");
    expect(calls).toEqual([]);
    const { first } = view.DB.session();
    expect(await first.call(view.DB.session(), "q")).toBe("first of q");
    expect(calls).toEqual(["env.DB.session().first.call"]);
  });

  it("two passes' views of one env report to their own pass", async () => {
    const base = raw();
    const a: string[] = [];
    const b: string[] = [];
    const viewA = watchEnv(base, (w) => a.push(w));
    const viewB = watchEnv(base, (w) => b.push(w));
    await viewA.DB.session().first("q");
    expect([a, b]).toEqual([["env.DB.session().first"], []]);
    void viewB;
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
