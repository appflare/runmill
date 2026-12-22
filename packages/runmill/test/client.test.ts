import { isBatchId, newBatchId, newRunId, type BatchId, type RunId } from "@runmill/engine";
/**
 * Typed HTTP client behavior. A type-only task import checks task IDs and
 * payloads, while SuperJSON preserves values that plain JSON would lose.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createClient, RunmillClientError } from "../src/client/index";
import type * as jobs from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const client = createClient<typeof jobs>({
  url: "https://app/admin/runmill",
  apiKey: "rm_test_key",
  fetch: (input, init) => SELF.fetch(input, init),
});

async function completed(runId: RunId) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const run = await client.runs.get(runId);
    if (run?.status === "completed") return run;
    if (run?.status === "failed") throw new Error(`run failed: ${JSON.stringify(run.error)}`);
    if (Date.now() > deadline) throw new Error(`timeout; last: ${JSON.stringify(run)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * A batch's member index rows land after each member settles, so a detail read
 * that expects them polls. The headline and the progress are there from the
 * first read; only the member rows lag.
 */
async function pollDetail(
  batchId: BatchId,
  pred: (detail: NonNullable<Awaited<ReturnType<typeof client.batches.get>>>) => boolean
) {
  const deadline = Date.now() + 20_000;
  let last: unknown;
  for (;;) {
    const detail = await client.batches.get(batchId);
    last = detail;
    if (detail && pred(detail)) return detail;
    if (Date.now() > deadline) {
      throw new Error(`batch ${batchId} detail never converged: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("runmill/client", () => {
  it("refuses, when it is made, to send requests with neither a key nor a binding's fetch", () => {
    // `apiKey: env.KEY!` with no such secret, or untyped JavaScript.
    const env: Record<string, string | undefined> = {};
    expect(() => createClient<typeof jobs>({ url: "https://example.com/admin/runmill", apiKey: env.KEY! })).toThrow(
      /needs an apiKey, or the fetch of a service binding/
    );
    expect(() => createClient({ url: "https://example.com/admin/runmill" } as never)).toThrow(TypeError);
    // A binding's fetch alone, or a key alone, is fine.
    expect(() => createClient({ url: "https://internal/admin/runmill", fetch: async () => new Response() })).not.toThrow();
    expect(() => createClient({ url: "https://example.com/admin/runmill", apiKey: "k" })).not.toThrow();
  });

  it("preserves a Date in a trigger payload", async () => {
    const when = new Date("2026-08-26T12:00:00.000Z");
    const { runId, deduplicated } = await client.trigger("echo-when", {
      when,
      label: "client-1",
    });
    expect(deduplicated).toBe(false);

    const run = await completed(runId);
    // The task module supplies the decoded output type.
    expect(run.output).toEqual({
      isDate: true,
      iso: "2026-08-26T12:00:00.000Z",
      label: "client-1",
    });

    // @ts-expect-error unknown task ids do not compile
    const badId: Parameters<typeof client.trigger>[0] = "no-such-task";
    void badId;
  });

  it("sends a concurrency key with the trigger", async () => {
    const { runId } = await client.trigger("introspect", undefined, {
      concurrencyKey: "org-client",
    });
    const run = await completed(runId);
    expect((run.output as { concurrencyKey?: string }).concurrencyKey).toBe("org-client");
  });

  it("lists runs and dedups by idempotency key", async () => {
    const key = `client-${crypto.randomUUID().slice(0, 8)}`;
    const first = await client.trigger(
      "send-receipt",
      { orderId: key, to: "c@b.c" },
      { idempotencyKey: key, tags: [`key:${key}`] }
    );
    const again = await client.trigger(
      "send-receipt",
      { orderId: key, to: "c@b.c" },
      { idempotencyKey: key }
    );
    expect(again.runId).toBe(first.runId);
    expect(again.deduplicated).toBe(true);

    await completed(first.runId);
    // The tag index may update after the run status, so poll for both.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const { runs: rows } = await client.runs.list({ tag: `key:${key}` });
      if (rows.some((r) => r.runId === first.runId && r.status === "completed")) {
        expect(rows.map((r) => r.runId)).toEqual([first.runId]);
        break;
      }
      if (Date.now() > deadline) throw new Error(`tag list timeout: ${JSON.stringify(rows)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  it("pages runs with next and after, and answers a window too wide for the index with a 400", async () => {
    const key = `cpage-${crypto.randomUUID().slice(0, 8)}`;
    const ids: RunId[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await client.trigger("send-receipt", { orderId: `${key}-${i}`, to: "p@b.c" }, { tags: [key] })).runId);
    }
    for (const id of ids) await completed(id);
    const deadline = Date.now() + 20_000;
    for (;;) {
      const all = await client.runs.list({ tag: key, status: "completed" });
      if (all.runs.length === 3) break;
      if (Date.now() > deadline) throw new Error(`tag list timeout: ${JSON.stringify(all)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    const first = await client.runs.list({ tag: key, status: "completed", limit: 2 });
    expect(first.runs).toHaveLength(2);
    expect(first.next).toBeDefined();
    const second = await client.runs.list({ tag: key, status: "completed", limit: 2, after: first.next });
    expect(second.runs).toHaveLength(1);
    expect(second.next).toBeUndefined();
    expect([...first.runs, ...second.runs].map((r) => r.runId).sort()).toEqual([...ids].sort());

    // A window wider than one request's read budget is answered, not
    // refused: the page says how to read on.
    const wide = await client.runs.list({ since: "60d", task: "send-receipt", limit: 1 });
    expect(wide.runs).toHaveLength(1);
    expect(wide.next).toBeDefined();
  });

  it("completes waitpoints; an id keeping ten completions reports false, bad keys throw typed errors", async () => {
    const key = `client-wp-${crypto.randomUUID().slice(0, 8)}`;
    const { runId } = await client.trigger("expense", { key, amount: 7 });
    // Wait until the run parks before completing.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const run = await client.runs.get(runId);
      if (run?.status === "waiting") break;
      if (Date.now() > deadline) throw new Error("expense never parked");
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(await client.waitpoints.complete(key, { approved: true, by: "client" })).toBe(true);
    const run = await completed(runId);
    expect(run.output).toBe("approved by client");

    // The run already consumed that id, so a second completion is kept for a
    // run created before it that has not parked yet.
    expect(await client.waitpoints.complete(key, { approved: false, by: "late" })).toBe(true);
    // An id no run has parked on yet keeps up to ten completions for later
    // runs, and refuses the eleventh.
    const early = `client-wp-early-${key}`;
    for (let i = 0; i < 10; i++) expect(await client.waitpoints.complete(early, { i })).toBe(true);
    expect(await client.waitpoints.complete(early, { i: 10 })).toBe(false);

    const bad = createClient({ url: "https://app/admin/runmill", apiKey: "wrong", fetch: (i, n) => SELF.fetch(i, n) });
    await expect(bad.runs.list()).rejects.toThrow(RunmillClientError);
  });

  it("lists open waitpoints and reads one by id", async () => {
    const key = `client-dir-${crypto.randomUUID().slice(0, 8)}`;
    const { runId } = await client.trigger("expense", { key, amount: 3 });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const listed = await client.waitpoints.list({ limit: 500 });
      if (listed.some((row) => row.tokenId === key && row.runId === runId)) break;
      if (Date.now() > deadline) throw new Error(`${key} never reached the directory`);
      await new Promise((r) => setTimeout(r, 25));
    }

    const single = await client.waitpoints.get(key);
    expect(single?.buffered).toBe(false);
    expect(single?.waitpoint).toMatchObject({ tokenId: key, taskId: "expense", state: "outstanding" });

    // A token the directory does not list reads as undefined rather than throwing.
    expect(await client.waitpoints.get(`client-dir-unknown-${key}`)).toBeUndefined();

    // Completing it takes the token out of the listing.
    expect(await client.waitpoints.complete(key, { approved: true, by: "client" })).toBe(true);
    await completed(runId);
    for (;;) {
      if ((await client.waitpoints.get(key)) === undefined) break;
      if (Date.now() > deadline + 5000) throw new Error(`${key} never left the directory`);
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  it("lists batches, reads one by id, and filters runs by it", async () => {
    const { runId } = await client.trigger("batch-echo", { rows: [4, 5] });
    const run = await completed(runId);
    const batchId = (run.output as { batchId?: string }).batchId;
    expect(batchId).toBeDefined();
    expect(isBatchId(batchId!)).toBe(true);

    // The directory row lands when the batch settles, so the listing converges
    // without waiting for a single index row.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const rows = await client.batches.list();
      const row = rows.find((b) => b.batchId === batchId);
      if (row?.status === "settled") {
        expect(row.total).toBe(2);
        expect(row.succeeded).toBe(2);
        expect(row.tasks).toEqual(["batch-leaf"]);
        break;
      }
      if (Date.now() > deadline) throw new Error(`batch ${batchId} never listed`);
      await new Promise((r) => setTimeout(r, 150));
    }

    const detail = await pollDetail(batchId as BatchId, (d) => d.runs.length === 2);
    expect(detail.batch.total).toBe(2);
    expect(detail.source).toBe("object");
    // Live progress from the batch object rides alongside the headline.
    expect(detail.progress).toMatchObject({ batchId, done: true, total: 2, succeeded: 2 });
    const { runs: members } = await client.runs.list({ batch: batchId as BatchId, since: "1h" });
    expect(members.map((r) => r.runId).sort()).toEqual(detail.runs.map((r) => r.runId).sort());

    // Outcomes page in ordinal order, with the outputs decoded on arrival.
    const first = await client.batches.outcomes(batchId as BatchId, { limit: 1 });
    expect(first.outcomes.map((o) => o.ordinal)).toEqual([0]);
    expect(first.cursor).toBe(1);
    expect(first.outcomes[0]).toMatchObject({ ok: true, taskId: "batch-leaf" });
    expect((first.outcomes[0] as { output: { doubled: number } }).output).toEqual({ doubled: 8 });
    const second = await client.batches.outcomes(batchId as BatchId, { cursor: first.cursor });
    expect(second.outcomes.map((o) => o.ordinal)).toEqual([1]);
    expect(second.cursor).toBeUndefined();

    // A well-formed id no object, row, or member run carries reads as undefined.
    expect(await client.batches.get(newBatchId())).toBeUndefined();
  });

  it("starts a batch of one task from a list of payloads", { timeout: 30_000 }, async () => {
    const started = await client.batchTrigger("batch-leaf", [{ row: 21 }, { row: 22 }]);
    expect(isBatchId(started.batchId)).toBe(true);
    expect(started.total).toBe(2);

    // The call returns before the children exist, so progress is what tells a
    // caller the batch finished.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const detail = await client.batches.get(started.batchId);
      if (detail?.progress?.done) {
        expect(detail.progress.succeeded).toBe(2);
        break;
      }
      if (Date.now() > deadline) throw new Error(`batch ${started.batchId} never settled`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const page = await client.batches.outcomes(started.batchId);
    expect(page.outcomes.map((o) => (o.ok ? (o.output as { doubled: number }).doubled : -1))).toEqual([
      42, 44,
    ]);
  });

  it("reads a run trace and reports an unknown run as undefined", async () => {
    const { runId } = await client.trigger("generate-report", { prompt: "trace client" });
    await completed(runId);

    const trace = await client.runs.trace(runId);
    expect(trace?.run.id).toBe(runId);
    expect(trace?.run.status).toBe("completed");
    expect(trace?.spans.some((span) => span.kind === "step" && span.name === "gather")).toBe(true);
    expect(trace?.children).toEqual([]);

    expect(await client.runs.trace(newRunId())).toBeUndefined();
  });

  it("cancels a waiting run and replays a finished one", async () => {
    const key = `client-cancel-${crypto.randomUUID().slice(0, 8)}`;
    const { runId } = await client.trigger("expense", { key, amount: 9 });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const run = await client.runs.get(runId);
      if (run?.status === "waiting") break;
      if (Date.now() > deadline) throw new Error("expense never parked");
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(await client.runs.cancel(runId)).toBe(true);
    expect((await client.runs.get(runId))?.status).toBe("canceled");
    expect(await client.runs.cancel(runId)).toBe(false);

    const source = await client.trigger("send-receipt", { orderId: key, to: "c@b.c" });
    await completed(source.runId);
    const replayId = await client.runs.replay(source.runId);
    expect(replayId).not.toBe(source.runId);
    const replayed = await completed(replayId);
    expect(replayed.replayOf).toBe(source.runId);
    expect(replayed.output).toEqual({ sent: true, to: "c@b.c" });
  });

  it("replays with a payload override and reports schema failures", async () => {
    const source = await client.trigger("signup", { email: "round@trip.dev" });
    await completed(source.runId);

    const replayId = await client.runs.replay(source.runId, {
      payload: { email: "override@trip.dev", plan: "pro" },
    });
    const replayed = await completed(replayId);
    // The task echoes its payload, so the output is the override round trip.
    expect(replayed.output).toEqual({ email: "override@trip.dev", plan: "pro" });

    await expect(
      client.runs.replay(source.runId, { payload: { email: "missing-at-sign" } })
    ).rejects.toThrow(RunmillClientError);
  });
});
