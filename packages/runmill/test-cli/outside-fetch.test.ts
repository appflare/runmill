/**
 * A `fetch` outside a step in a pass run by an app or a connected runner,
 * under Bun: the pass is `executeReplay` with the body run through
 * `runTaskBody`, as `runmill/node`'s `serve` and `connect` run it. The
 * server answers on loopback, well inside the millisecond a `setTimeout(0)`
 * takes here, which is the I/O issue #45 says the executor's timer missed.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import superjson from "superjson";
import {
  completeToken,
  deriveTriggeredRunId,
  executeReplay,
  MemoryMemoStore,
  type ReplayOutcome,
  type RunId,
  type TaskContext,
} from "@runmill/engine";
import { runTaskBody } from "../src/context";

let server: ReturnType<typeof Bun.serve>;
let url: string;

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ plan: "trial" }) });
  url = `http://127.0.0.1:${server.port}/plan`;
});
afterAll(() => {
  server.stop(true);
});

async function runToEnd(body: (ctx: TaskContext, pass: number, fire: (p: unknown) => Promise<unknown>) => Promise<unknown>) {
  const store = new MemoryMemoStore();
  const children = new Map<string, unknown>();
  let clock = 1_000_000;
  let runAttempts = 0;
  for (let pass = 1; pass <= 10; pass++) {
    const outcome: ReplayOutcome = await executeReplay<null, unknown>({
      run: (p, ctx) =>
        runTaskBody(ctx, p, (_p, scoped) =>
          body(scoped, pass, (payload) =>
            scoped.recordTrigger!("leaf", { payload: superjson.stringify(payload) }, async (childKey) => {
              const runId = (await deriveTriggeredRunId("run_bun", "leaf", childKey)) as RunId;
              if (!children.has(runId)) children.set(runId, payload);
              return { runId, deduplicated: false };
            })
          )
        ),
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      warn: () => {},
      runInfo: { id: "run_bun", taskId: "parent", queue: "parent", createdAt: 0, tags: [], env: "test" },
    });
    runAttempts = outcome.runAttempts;
    clock += 1_000;
    for (const id of children.keys()) completeToken(store, `$child:${id}`, superjson.stringify({ ok: true }));
    if (outcome.type !== "suspended") return { outcome, ran: [...children.values()] };
  }
  throw new Error("the run did not end");
}

const failure = (o: ReplayOutcome) => (o as { error?: { message: string } }).error?.message ?? "";

describe("a pass under Bun", () => {
  it("sees a loopback fetch outside a step, and refuses the changed call on replay", async () => {
    const { outcome, ran } = await runToEnd(async (ctx, pass, fire) => {
      await (await fetch(url)).json();
      await fire({ pass });
      await ctx.wait.for(100);
      return "done";
    });
    expect(outcome.type).toBe("failed");
    expect(failure(outcome)).toContain("it awaited fetch to http://127.0.0.1");
    expect(ran).toEqual([{ pass: 1 }]);
  });

  it("does not count a fetch the body never waits on", async () => {
    const { outcome, ran } = await runToEnd(async (ctx, pass, fire) => {
      void fetch(url);
      fetch(url).catch(() => {});
      await fire({ pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect(outcome.type).toBe("completed");
    expect(ran).toEqual([{ pass: 1 }]);
  });

  it("does not count the same fetch inside a step", async () => {
    const { outcome, ran } = await runToEnd(async (ctx, pass, fire) => {
      await ctx.step.do(`read-${pass}`, async () => (await fetch(url)).json());
      await fire({ pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect(failure(outcome)).toBe("");
    expect(outcome.type).toBe("completed");
    expect(ran).toEqual([{ pass: 1 }]);
  });
});
