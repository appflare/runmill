/**
 * A `fetch` outside a step in a pass run by an app or a connected runner,
 * under Bun: the pass is `executeReplay` with the body run through
 * `runTaskBody`, as `runmill/node`'s `serve` and `connect` run it. The
 * server answers on loopback, often inside the millisecond a `setTimeout(0)`
 * takes here, which is the I/O issue #45 says the executor's timer missed.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import { types } from "node:util";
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

async function runToEnd(
  body: (ctx: TaskContext, pass: number, fire: (p: unknown) => Promise<unknown>) => Promise<unknown>,
  env?: unknown
) {
  const warnings: string[] = [];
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
      env,
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      warn: (m) => warnings.push(m),
      runInfo: { id: "run_bun", taskId: "parent", queue: "parent", createdAt: 0, tags: [], env: "test" },
    });
    runAttempts = outcome.runAttempts;
    clock += 1_000;
    for (const id of children.keys()) completeToken(store, `$child:${id}`, superjson.stringify({ ok: true }));
    if (outcome.type !== "suspended") return { outcome, ran: [...children.values()], warnings };
  }
  throw new Error("the run did not end");
}

const failure = (o: ReplayOutcome) => (o as { error?: { message: string } }).error?.message ?? "";
const outside = (warnings: string[]) => warnings.filter((w) => w.startsWith("the task body called "));

describe("a pass under Bun", () => {
  it("sees a loopback fetch outside a step: failed when the timer sees it, warned when not, never silent", async () => {
    const { outcome, ran, warnings } = await runToEnd(async (ctx, pass, fire) => {
      await (await fetch(url)).json();
      await fire({ pass });
      await ctx.wait.for(100);
      return "done";
    });
    expect(ran).toEqual([{ pass: 1 }]);
    if (outcome.type === "failed") expect(failure(outcome)).toContain("after it called fetch http://127.0.0.1");
    else expect(outside(warnings)[0]).toContain("the task body called fetch http://127.0.0.1");
  });

  it("warns about a fetch the body never waits on, and the run completes", async () => {
    const { outcome, ran, warnings } = await runToEnd(async (ctx, pass, fire) => {
      void fetch(url);
      fetch(url).catch(() => {});
      await fire({ pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect(outcome.type).toBe("completed");
    expect(ran).toEqual([{ pass: 1 }]);
    expect(outside(warnings)).toHaveLength(3);
    expect(outside(warnings)[0]).toContain("the task body called fetch http://127.0.0.1");
  });

  it("hands back a binding's promise from another realm untouched", async () => {
    const foreign = runInNewContext("Promise.resolve('elsewhere')") as Promise<string>;
    const seen: unknown[] = [];
    const { outcome, warnings } = await runToEnd(
      async (ctx) => {
        const p = (ctx.env as { SRC: { read(): Promise<string> } }).SRC.read();
        seen.push(p === foreign, p instanceof Promise, types.isPromise(p), await p);
        return "done";
      },
      { SRC: { read: () => foreign } }
    );
    expect(outcome.type).toBe("completed");
    expect(seen).toEqual([true, false, true, "elsewhere"]);
    expect(warnings).toEqual([]);
  });

  it("does not count the same fetch inside a step", async () => {
    const { outcome, ran, warnings } = await runToEnd(async (ctx, pass, fire) => {
      await ctx.step.do(`read-${pass}`, async () => (await fetch(url)).json());
      await fire({ pass });
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return "done";
    });
    expect(failure(outcome)).toBe("");
    expect(outcome.type).toBe("completed");
    expect(ran).toEqual([{ pass: 1 }]);
    expect(outside(warnings)).toEqual([]);
  });
});
