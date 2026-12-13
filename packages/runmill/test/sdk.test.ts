/**
 * Task triggers under explicit and ambient Worker context, environment
 * resolution, task gating, idempotency, and `RunHandle` behavior.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createRunmill,
  EngineError,
  queryRuns,
  resolveEnvInfo,
  TaskDisabledError,
  RunFailedError,
} from "../src/worker";
import { configureSdk, sdkConfig } from "../src/config";
import { resolvePayloadSettings } from "../src/payloads";
import { MAX_INLINE_BYTES, shardIndexFor } from "@runmill/engine";
import { receipts, sendReceipt, doomed, slowGreet, bulkNoop, batchLeaf, spreadNoop } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

const testVars = () => env as unknown as Record<string, unknown>;

describe("environment resolution", () => {
  it("prefers RUNMILL_ENV, then WORKERS_CI_BRANCH, then production", () => {
    expect(resolveEnvInfo({ RUNMILL_ENV: "staging" }).name).toBe("staging");
    expect(resolveEnvInfo({ WORKERS_CI_BRANCH: "feature/x" }).name).toBe("feature/x");
    expect(resolveEnvInfo({ RUNMILL_ENV: "a", WORKERS_CI_BRANCH: "b" }).name).toBe("a");
    const prod = resolveEnvInfo({});
    expect(prod.name).toBe("production");
    expect(prod.isProduction).toBe(true);
  });
});

describe("triggering", () => {
  it("triggers with explicit Worker bindings and returns typed output", async () => {
    const run = await slowGreet.trigger({ name: "mendy" }, { env: testVars() });
    expect(run.deduplicated).toBe(false);
    const output = await run.result();
    expect(output).toBe("HELLO MENDY");
    const snap = await run.state();
    expect(snap.steps.find((s) => s.id === "shout")?.status).toBe("completed");
  });

  it("uses ambient Worker bindings inside a route", async () => {
    const res = await SELF.fetch("https://app/checkout", {
      method: "POST",
      body: JSON.stringify({ orderId: "o-1", to: "a@b.c" }),
    });
    expect(res.status).toBe(200);
    const { runId } = (await res.json()) as { runId: string };
    expect(runId).toBeTruthy();

    // Confirm the run through the index used by list queries.
    const rows = await pollRuns((r) =>
      r.some((x) => x.runId === runId && x.status === "completed")
    );
    const row = rows.find((x) => x.runId === runId)!;
    expect(row.taskId).toBe("send-receipt");
    expect(row.queue).toBe("emails");
  });

  it("an un-awaited trigger is flushed via waitUntil", async () => {
    const before = receipts.length;
    const res = await SELF.fetch("https://app/checkout-fire-and-forget", {
      method: "POST",
      body: JSON.stringify({ orderId: "o-fire", to: "x@y.z" }),
    });
    expect(res.status).toBe(200);
    const deadline = Date.now() + 20_000;
    while (!receipts.includes("o-fire")) {
      if (Date.now() > deadline) throw new Error(`trigger dropped; receipts: ${receipts.slice(before)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  });

  it("enabled predicate gates non-production envs; force overrides", async () => {
    const res = await SELF.fetch("https://app/prod-only", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ disabled: true });

    await expect(
      (async () => {
        const { prodOnly } = await import("./fixtures/worker");
        return prodOnly.trigger(undefined as void, { env: testVars() });
      })()
    ).rejects.toThrow(TaskDisabledError);

    const { prodOnly } = await import("./fixtures/worker");
    const forced = await prodOnly.trigger(undefined as void, { env: testVars(), force: true });
    expect(await forced.result()).toBe("should not run in tests");
  });

  it("a failed run rejects result() with RunFailedError", async () => {
    const run = await doomed.trigger({ key: "k0" }, { env: testVars() });
    await expect(run.result()).rejects.toThrow(RunFailedError);
  });
});

describe("idempotency", () => {
  it("same fresh key returns the original run", async () => {
    const first = await sendReceipt.trigger(
      { orderId: "o-idem", to: "a@b.c" },
      { env: testVars(), idempotencyKey: "order-o-idem" }
    );
    await first.result();
    const again = await sendReceipt.trigger(
      { orderId: "o-idem-DIFFERENT", to: "a@b.c" },
      { env: testVars(), idempotencyKey: "order-o-idem" }
    );
    expect(again.runId).toBe(first.runId);
    expect(again.deduplicated).toBe(true);
    expect(receipts.filter((r) => r.startsWith("o-idem")).length).toBe(1);
  });

  it("scopes a key to its task: two tasks on one queue each get a run", async () => {
    const key = `order:${crypto.randomUUID()}`;
    // Both tasks share the `bulk` queue, which has one shard.
    const a = await bulkNoop.trigger(undefined as void, { env: testVars(), idempotencyKey: key });
    const b = await batchLeaf.trigger({ row: 1 }, { env: testVars(), idempotencyKey: key });
    expect(b.runId).not.toBe(a.runId);
    expect(b.deduplicated).toBe(false);
    expect(await b.result()).toEqual({ doubled: 2 });
    const again = await batchLeaf.trigger({ row: 2 }, { env: testVars(), idempotencyKey: key });
    expect(again.runId).toBe(b.runId);
    expect(again.deduplicated).toBe(true);
  });

  it("deduplicates on a sharded queue only among triggers that reach the same shard", async () => {
    // A trigger with a concurrency key routes by it, not by its idempotency
    // key, so one key sent with two concurrency keys on different shards is
    // two runs. This pins the documented rule; changing it is a decision.
    const key = `shard:${crypto.randomUUID()}`;
    let other = 0;
    while (shardIndexFor(`lane-${other}`, 2) === shardIndexFor("lane-a", 2)) other++;
    const first = await spreadNoop.trigger(
      { tag: "x" },
      { env: testVars(), idempotencyKey: key, concurrencyKey: "lane-a" }
    );
    const sameLane = await spreadNoop.trigger(
      { tag: "y" },
      { env: testVars(), idempotencyKey: key, concurrencyKey: "lane-a" }
    );
    expect(sameLane.runId).toBe(first.runId);
    const otherShard = await spreadNoop.trigger(
      { tag: "z" },
      { env: testVars(), idempotencyKey: key, concurrencyKey: `lane-${other}` }
    );
    expect(otherShard.runId).not.toBe(first.runId);
    expect(otherShard.deduplicated).toBe(false);
  });

  it("releases an idempotency key after failure", async () => {
    const first = await doomed.trigger({ key: "k1" }, { env: testVars(), idempotencyKey: "doom-1" });
    await expect(first.result()).rejects.toThrow(RunFailedError);
    // The queue clears the key on finish(failed); poll until a retrigger
    // yields a fresh run.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const retry = await doomed.trigger({ key: "k2" }, { env: testVars(), idempotencyKey: "doom-1" });
      if (retry.runId !== first.runId) {
        expect(retry.deduplicated).toBe(false);
        break;
      }
      if (Date.now() > deadline) throw new Error("idempotency key never cleared after failure");
      await new Promise((r) => setTimeout(r, 15));
    }
  });
});

describe("payloads config", () => {
  it("validates the payloads option and passes it to the engine class", () => {
    expect(resolvePayloadSettings({ spillTo: "R2_PAYLOADS" })).toEqual({ spillTo: "R2_PAYLOADS" });
    expect(resolvePayloadSettings({ spillTo: "R2_PAYLOADS", threshold: 4096 })).toEqual({
      spillTo: "R2_PAYLOADS",
      threshold: 4096,
    });
    expect(() => resolvePayloadSettings({ spillTo: "" })).toThrow(/payloads\.spillTo/);
    // Above the inline limit, a value under the threshold would stay in the
    // run's record, which cannot hold it.
    for (const threshold of [0, -1, 1.5, MAX_INLINE_BYTES + 1]) {
      expect(() => resolvePayloadSettings({ spillTo: "R2_PAYLOADS", threshold })).toThrow(
        /payloads\.threshold/
      );
    }

    // The same rejection happens before createRunmill registers anything.
    expect(() =>
      createRunmill({ tasks: [], payloads: { spillTo: "R2_PAYLOADS", threshold: 0 } })
    ).toThrow(EngineError);
    // So does an index layout no listing could read, one with more shards in
    // a bucket than a request reads, which would otherwise fail every
    // `runs.list` and `GET /api/runs` at runtime.
    const layoutBefore = sdkConfig().index;
    expect(() => createRunmill({ tasks: [], index: { shards: 801 } })).toThrow(
      /Lower index\.shards to at most 800, or on the Workers Paid plan raise index\.maxQueryTargets/
    );
    expect(sdkConfig().index).toEqual(layoutBefore);

    // A valid option builds the class. `createRunmill` replaces the SDK
    // config for the whole isolate, so the fixture Worker's config is put
    // back before the next test runs.
    const before = sdkConfig();
    try {
      const cls = createRunmill({
        tasks: [],
        payloads: { spillTo: "R2_PAYLOADS", threshold: 4096 },
      });
      expect(typeof cls).toBe("function");
    } finally {
      configureSdk(before);
    }
  });
});

async function pollRuns(
  pred: (rows: Awaited<ReturnType<typeof queryRuns>>) => boolean
): Promise<Awaited<ReturnType<typeof queryRuns>>> {
  const win = { since: Date.now() - 3_600_000, until: Date.now() + 3_600_000 };
  const deadline = Date.now() + 20_000;
  for (;;) {
    // The fixture's index layout is not the default, so a direct read says it.
    const rows = await queryRuns(env.RUNMILL, { env: "sdktest", ...win }, sdkConfig().index);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`runs never converged: ${JSON.stringify(rows)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
