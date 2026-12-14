/**
 * `batchTriggerAndWait` creates every child token before awaiting the first
 * child. This lets later children finish early without losing their results.
 * The test completes children in reverse order on a queue with concurrency 1.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { queueDOName, runDOName, tokenDOName, type QueueStats, type RunSnapshot, type RunId } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `batch${++uniq}`;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      last = v;
      if (pred(v)) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** Complete a user-keyed waitpoint through the directory, retrying until registered. */
async function completeViaDirectory(key: string, payload: unknown): Promise<void> {
  const dir = stub<TokenStub>(tokenDOName(testEnv, key));
  await waitFor(
    () => dir.completeTokenById({ env: testEnv, key, resultJson: superjson.stringify(payload) }),
    (ok) => ok === true
  );
}

describe("batchTriggerAndWait", () => {
  it("children completing in reverse order resolve in item order", { timeout: 20_000 }, async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "solo"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gather",
      payload: superjson.stringify({ tokens: ["ta", "tb", "tc"] }),
    });

    // The parent waits for child-a on the solo queue. Each child waits for a
    // user token on the per-task gate queue.
    const gateQ = stub<QueueStub>(queueDOName(testEnv, "gate"));
    await waitFor(
      () => q.stats(),
      (s) => s.parked === 1 && s.executing === 0
    );
    await waitFor(
      () => gateQ.stats(),
      (s) => s.parked === 3 && s.executing === 0
    );

    // Complete the children in reverse order while the parent waits for ta.
    await completeViaDirectory("tc", { via: "dir" });
    await completeViaDirectory("tb", { via: "dir" });
    await completeViaDirectory("ta", { via: "dir" });

    const parent = stub<RunStub>(runDOName(testEnv, runId));
    const snap = await waitFor(
      () => parent.getState(),
      (s) => s.status === "completed" || s.status === "failed"
    );
    expect(snap.status).toBe("completed");
    expect(superjson.parse(snap.output!)).toEqual(["gated:ta", "gated:tb", "gated:tc"]);
    // A run reports its terminal status just before the queue clears its
    // item, so poll.
    const empty = { pending: 0, executing: 0, parked: 0, duePending: 0, lanes: 0, paused: false };
    const drained = (s: QueueStats) => JSON.stringify(s) === JSON.stringify(empty);
    expect(await waitFor(() => q.stats(), drained)).toEqual(empty);
    expect(await waitFor(() => gateQ.stats(), drained)).toEqual(empty);
  });

  it("accepts completions with no waiter, up to the ten it keeps", async () => {
    const dir = stub<TokenStub>(tokenDOName(testEnv, "nobody-waits"));
    const args = { env: testEnv, key: "nobody-waits", resultJson: superjson.stringify({}) };
    // The token object keeps each completion for a run that parks later.
    for (let i = 0; i < 10; i++) expect(await dir.completeTokenById(args)).toBe(true);
    expect(await dir.completeTokenById(args)).toBe(false);
  });
});
