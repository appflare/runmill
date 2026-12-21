/**
 * A `fetch` a task body calls outside a step, as the SDK's watched global
 * `fetch` reports it (see `watchFetch` in `context.ts`): to the pass whose
 * body made the call, read from the async context, and to no other.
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

describe("a fetch in a task body", () => {
  it("outside a step, then a trigger whose payload changes: no second child, and the run fails naming the fetch", async () => {
    let pass = 0;
    const d = driver(async (ctx) => {
      pass += 1;
      await (await fetch(URL_)).json();
      await d.fire(ctx, { pass });
      await ctx.wait.for(100);
      return "done";
    });
    const end = await d.finish();
    expect(end.type).toBe("failed");
    expect(d.ran()).toEqual([{ pass: 1 }]);
    expect(failure(end)).toContain("it called fetch to https://api.example.test outside a step");
    expect(failure(end)).toContain("made it with a different payload");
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

    expect(endA.type).toBe("failed");
    expect(failure(endA)).toContain("it called fetch to https://api.example.test outside a step");
    expect(a.ran()).toEqual([{ pass: 1 }]);
    expect(failure(endB)).toBe("");
    expect(endB.type).toBe("completed");
    expect(b.ran()).toEqual([{ pass: 1 }]);
  });
});
