/**
 * A `fetch` a task body calls outside a step, as the SDK's watched global
 * `fetch` reports it (see `watchFetch` in `context.ts`): to the pass whose
 * body made the call, read from the async context, and to no other. A call
 * the executor's timer does not see is warned about, once per pass, and the
 * run goes on as before (see `outsideCalls` in the engine).
 *
 * The passes run in process, the way the engine's `sequential-identity`
 * suite drives the executor, with each body run through `runTaskBody` as
 * every host runs it. `fetchMock` answers the calls, at once.
 */
import { fetchMock } from "cloudflare:test";
import superjson from "superjson";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  completeToken,
  deriveTriggeredRunId,
  executeReplay,
  MemoryMemoStore,
  unwatchedFetch,
  type ReplayOutcome,
  type RunId,
  type TaskContext,
} from "@runmill/engine";
import { engineFetch, resolveAppConfig } from "../src/app";
import { runTaskBody } from "../src/context";

const URL_ = "https://api.example.test/plan";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock.get("https://api.example.test").intercept({ path: "/plan" }).reply(200, '{"plan":"trial"}').persist();
});
afterAll(() => {
  fetchMock.deactivate();
});

type Body = (ctx: TaskContext) => Promise<unknown>;

const PARENT = "run_outside_fetch";

/** One run's passes, against a memo in memory. A child completes as soon as the pass ends. */
function driver(body: Body) {
  const store = new MemoryMemoStore();
  let clock = 1_000_000;
  let runAttempts = 0;
  const children = new Map<string, unknown>();
  const warnings: string[] = [];

  const fire = (ctx: TaskContext, payload: unknown) =>
    ctx.recordTrigger!("leaf", { payload: superjson.stringify(payload) }, async (childKey) => {
      const runId = (await deriveTriggeredRunId(PARENT, "leaf", childKey)) as RunId;
      const deduplicated = children.has(runId);
      if (!deduplicated) children.set(runId, payload);
      return { runId, deduplicated };
    });

  async function pass(): Promise<ReplayOutcome> {
    const outcome = await executeReplay<null, unknown>({
      run: (p, ctx) => runTaskBody(ctx, p, (_p, scoped) => body(scoped)),
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      warn: (m) => warnings.push(m),
      runInfo: { id: PARENT, taskId: "parent", queue: "parent", createdAt: 0, tags: [], env: "test" },
    });
    runAttempts = outcome.runAttempts;
    for (const id of children.keys()) {
      completeToken(store, `$child:${id}`, superjson.stringify({ ok: true, output: null }));
    }
    clock += 1_000;
    return outcome;
  }

  async function finish(): Promise<ReplayOutcome> {
    for (let i = 0; i < 10; i++) {
      const outcome = await pass();
      if (outcome.type !== "suspended") return outcome;
    }
    throw new Error("the run did not end");
  }

  return { pass, finish, fire, ran: () => [...children.values()], warnings };
}

const failure = (o: ReplayOutcome) => (o as { error?: { message: string } }).error?.message ?? "";
/** Warnings that the body called something outside a step. */
const outside = (warnings: string[]) => warnings.filter((w) => w.startsWith("the task body called "));
const FETCH_WARNING = "the task body called fetch https://api.example.test outside a step";

describe("a fetch in a task body", () => {
  it("outside a step, answered at once, then a trigger whose payload changes: warned naming the fetch, and the run completes", async () => {
    let pass = 0;
    const d = driver(async (ctx) => {
      pass += 1;
      await (await fetch(URL_)).json();
      await d.fire(ctx, { pass });
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(end.type).toBe("completed");
    expect(d.ran()).toEqual([{ pass: 1 }]);
    expect(outside(d.warnings)).toHaveLength(2);
    expect(outside(d.warnings)[0]).toContain(`${FETCH_WARNING} (before any step)`);
  });

  it("outside a step, then a timer before the trigger: the run fails as it did, naming the fetch", async () => {
    let pass = 0;
    const d = driver(async (ctx) => {
      pass += 1;
      await (await fetch(URL_)).json();
      await new Promise((r) => setTimeout(r, 1));
      await d.fire(ctx, { pass });
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.ran()).toEqual([{ pass: 1 }]);
    expect(failure(end)).toContain("after it called fetch https://api.example.test)");
    expect(failure(end)).toContain("made it with a different payload");
    expect(outside(d.warnings)).toEqual([]);
  });

  it("in a step, and one a step leaves running after it returns: one child, and the run completes", async () => {
    let pass = 0;
    const d = driver(async (ctx) => {
      pass += 1;
      // A new id on every pass, so the step runs for real on the pass that
      // matches the trigger by order.
      await ctx.step.do(`read-${pass}`, async () => {
        const plan = await (await fetch(URL_)).text();
        // Called after the step returned, while the trigger below waits a
        // macrotask before it is matched by order. It is the step's, by its
        // async context, though no step is executing by then.
        setTimeout(() => void fetch(URL_).then((r) => r.arrayBuffer()), 0);
        return plan;
      });
      await d.fire(ctx, { pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(end.type).toBe("completed");
    expect(d.ran()).toEqual([{ pass: 1 }]);
    expect(outside(d.warnings)).toEqual([]);
  });

  it("Runmill's own call to the engine (unwatchedFetch) is not one", async () => {
    let pass = 0;
    const d = driver(async (ctx) => {
      pass += 1;
      await (await unwatchedFetch(URL_)).json();
      await d.fire(ctx, { pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(end.type).toBe("completed");
    expect(d.ran()).toEqual([{ pass: 1 }]);
    expect(outside(d.warnings)).toEqual([]);
  });
});

/** A body that does `before`, then triggers with a payload that changes on every pass. */
function changingTrigger(before: (ctx: TaskContext) => Promise<unknown>) {
  let pass = 0;
  const d = driver(async (ctx) => {
    pass += 1;
    await before(ctx);
    await d.fire(ctx, { pass });
    await ctx.wait.for(100);
    await ctx.wait.for(100);
    return "done";
  });
  return d;
}

describe("a fetch the body does not wait on", () => {
  // Fire-and-forget, as telemetry is: warned about, and the run completes.
  /** An app's wrapper of `fetch` that awaits the call inside. */
  const getJson = async (url: string) => (await fetch(url)).json();
  const shapes: Record<string, () => unknown> = {
    "void fetch(url)": () => void fetch(URL_),
    "fetch(url).catch(() => {})": () => fetch(URL_).catch(() => {}),
    "a wrapper that awaits the fetch inside, not waited on": () => void getJson(URL_),
  };
  for (const [what, call] of Object.entries(shapes)) {
    it(`${what}: one child, warned, and the run completes`, async () => {
      const d = changingTrigger(async () => {
        call();
      });
      const end = await d.finish();
      expect(failure(end)).toBe("");
      expect(end.type).toBe("completed");
      expect(d.ran()).toEqual([{ pass: 1 }]);
      expect(outside(d.warnings).length).toBeGreaterThan(0);
      expect(outside(d.warnings)[0]).toContain(FETCH_WARNING);
    });
  }
});

describe("Runmill's own calls to the engine", () => {
  it("through a RUNMILL_FETCH that calls the global fetch: not the body's", async () => {
    const app = resolveAppConfig({
      RUNMILL_URL: "https://api.example.test",
      RUNMILL_FETCH: (url: string, init: RequestInit) => fetch(url, init),
    })!;
    const d = changingTrigger(async () => (await engineFetch(app, "/plan")).json());
    const end = await d.finish();
    expect(failure(end)).toBe("");
    expect(end.type).toBe("completed");
    expect(outside(d.warnings)).toEqual([]);
  });

  it("through another wrapper of fetch that awaits before it calls Runmill's: not the body's", async () => {
    // Installed after Runmill's, as Next.js patches fetch: the watched fetch
    // is called after an await, past the synchronous part of the call. (A
    // microtask, not a timer: a macrotask going by with nothing in flight
    // is the executor's fallback, and would mark the pass by itself.)
    const watched = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      for (let i = 0; i < 3; i++) await null;
      return watched(input, init);
    };
    try {
      const d = changingTrigger(async () => {
        await (await unwatchedFetch(URL_)).json();
        await (await engineFetch(resolveAppConfig({ RUNMILL_URL: "https://api.example.test" })!, "/plan")).json();
      });
      const end = await d.finish();
      expect(failure(end)).toBe("");
      expect(end.type).toBe("completed");
      expect(outside(d.warnings)).toEqual([]);
      // The body's own fetch through that wrapper is still seen.
      const own = changingTrigger(async () => (await fetch(URL_)).json());
      const ownEnd = await own.finish();
      expect(ownEnd.type).toBe("completed");
      expect(outside(own.warnings)[0]).toContain(FETCH_WARNING);
    } finally {
      globalThis.fetch = watched;
    }
  });
});

describe("the SDK loaded again, as a dev server reloads it", () => {
  it("watches fetch once, and adds nothing per load", async () => {
    const registry = () =>
      (globalThis as { [k: symbol]: { scope?: unknown; fetchWatched?: boolean } })[Symbol.for("runmill.outside")]!;
    const fetchBefore = globalThis.fetch;
    const scopeBefore = registry().scope;
    expect(registry().fetchWatched).toBe(true);
    // A query makes each import a module of its own, evaluated afresh.
    for (let i = 0; i < 50; i++) await import(/* @vite-ignore */ `../src/context?reload=${i}`);
    expect(globalThis.fetch).toBe(fetchBefore);
    expect(registry().scope).toBe(scopeBefore);
    // Still one watch, still told to the pass that calls.
    const d = changingTrigger(async () => (await fetch(URL_)).json());
    const end = await d.finish();
    expect(end.type).toBe("completed");
    expect(outside(d.warnings)).toHaveLength(3);
    expect(outside(d.warnings)[0]).toContain(FETCH_WARNING);
  });
});

describe("two passes running at once in one isolate", () => {
  it("each sees only its own body's fetch, and a fetch outside any task is no one's", async () => {
    let openA!: () => void;
    const gateA = new Promise<void>((r) => (openA = r));
    let openHandler!: () => void;
    const gateHandler = new Promise<void>((r) => (openHandler = r));
    // A request handler's fetch: its continuation runs in this test's async
    // context, which belongs to no task.
    const handler = gateHandler.then(() => fetch(URL_)).then((r) => r.arrayBuffer());

    let passA = 0;
    const a = driver(async (ctx) => {
      passA += 1;
      if (passA === 2) {
        await gateA;
        await (await fetch(URL_)).json();
      }
      await a.fire(ctx, { pass: passA });
      await ctx.wait.for(100);
      return "done";
    });
    let passB = 0;
    const b = driver(async (ctx) => {
      passB += 1;
      if (passB === 2) {
        // Let A's body and the handler call fetch now, in microtasks, while
        // this pass runs and no macrotask goes by in it.
        openA();
        openHandler();
        for (let i = 0; i < 20; i++) await null;
      }
      await b.fire(ctx, { pass: passB });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });

    expect((await a.pass()).type).toBe("suspended");
    expect((await b.pass()).type).toBe("suspended");
    const [endA, secondB] = await Promise.all([a.pass(), b.pass()]);
    await handler;
    expect(secondB.type).toBe("suspended");
    const endB = await b.finish();

    expect(endA.type).toBe("completed");
    expect(outside(a.warnings)).toHaveLength(1);
    expect(outside(a.warnings)[0]).toContain(FETCH_WARNING);
    expect(a.ran()).toEqual([{ pass: 1 }]);
    expect(failure(endB)).toBe("");
    expect(endB.type).toBe("completed");
    expect(outside(b.warnings)).toEqual([]);
    expect(b.ran()).toEqual([{ pass: 1 }]);
  });
});
