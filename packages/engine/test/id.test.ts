import { describe, expect, it } from "vitest";
import {
  deriveBatchId,
  deriveChildRunId,
  deriveTriggeredRunId,
  digest128,
  isBatchId,
  isBulkId,
  isRunId,
  isWaitpointId,
  newBatchId,
  newBulkId,
  newRunId,
  newSpillSuffix,
  newWaitpointId,
} from "../src/index";

const SUFFIX = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/**
 * A batch id derived from the run and the memo key of the spawn that creates
 * it. Every attempt of one retried spawn has to land on the same id, which is
 * what stops a lost seal response from leaving an orphan batch running.
 */
describe("derived batch ids", () => {
  it("is a well-formed batch id", async () => {
    const id = await deriveBatchId(newRunId(), "1a2b3c4d#0");
    expect(id.startsWith("batch_")).toBe(true);
    expect(id.slice("batch_".length)).toMatch(SUFFIX);
    // It has to pass the same narrowing a minted id does, or it could not name
    // a Durable Object or survive a round trip through a URL parameter.
    expect(isBatchId(id)).toBe(true);
  });

  it("is stable for the same run and step, which is the whole point", async () => {
    const runId = newRunId();
    expect(await deriveBatchId(runId, "1a2b3c4d#0")).toBe(
      await deriveBatchId(runId, "1a2b3c4d#0")
    );
  });

  it("separates the spawns of one run and the runs of one spawn", async () => {
    const runId = newRunId();
    // Two batch calls in one task body take successive memo keys.
    expect(await deriveBatchId(runId, "1a2b3c4d#0")).not.toBe(
      await deriveBatchId(runId, "1a2b3c4d#1")
    );
    // And a replay is a new run, so it correctly gets a batch of its own
    // rather than colliding with the run it replays.
    expect(await deriveBatchId(newRunId(), "1a2b3c4d#0")).not.toBe(
      await deriveBatchId(newRunId(), "1a2b3c4d#0")
    );
  });
});

describe("typeid generation", () => {
  it("mints run ids with the run prefix and a spec-shaped suffix", () => {
    const id = newRunId();
    expect(id.startsWith("run_")).toBe(true);
    expect(id.slice(4)).toMatch(SUFFIX);
  });

  it("mints waitpoint ids with the wpt prefix", () => {
    const id = newWaitpointId();
    expect(id.startsWith("wpt_")).toBe(true);
    expect(id.slice(4)).toMatch(SUFFIX);
  });

  it("mints batch ids with the batch prefix, spelled out rather than abbreviated", () => {
    const id = newBatchId();
    expect(id.startsWith("batch_")).toBe(true);
    expect(id.slice("batch_".length)).toMatch(SUFFIX);
  });

  it("mints bulk action ids with the bulk prefix", () => {
    const id = newBulkId();
    expect(id.startsWith("bulk_")).toBe(true);
    expect(id.slice("bulk_".length)).toMatch(SUFFIX);
  });

  it("mints bare spill suffixes without a prefix", () => {
    expect(newSpillSuffix()).toMatch(SUFFIX);
  });

  it("never repeats", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newRunId()));
    expect(ids.size).toBe(1000);
  });

  it("sorts by creation time across millisecond boundaries", async () => {
    const first = newRunId();
    // workerd advances Date.now() only at I/O boundaries, so wait until the
    // clock has actually moved rather than trusting one timer to move it.
    const minted = Date.now();
    while (Date.now() === minted) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const second = newRunId();
    expect(second > first).toBe(true);
  });
});

describe("id guards", () => {
  it("accepts generated ids and rejects other shapes", () => {
    expect(isRunId(newRunId())).toBe(true);
    expect(isWaitpointId(newWaitpointId())).toBe(true);
    expect(isRunId(newWaitpointId())).toBe(false);
    expect(isWaitpointId(newRunId())).toBe(false);
    expect(isRunId("run_short")).toBe(false);
    expect(isRunId("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
  });

  it("keeps batch ids apart from every other prefix", () => {
    const batchId = newBatchId();
    expect(isBatchId(batchId)).toBe(true);
    // A batch id round-trips through a URL segment unchanged, which is what
    // the dashboard and the runs list filter carry it in.
    expect(decodeURIComponent(encodeURIComponent(batchId))).toBe(batchId);
    expect(isBatchId(newRunId())).toBe(false);
    expect(isBatchId(newWaitpointId())).toBe(false);
    expect(isRunId(batchId)).toBe(false);
    expect(isWaitpointId(batchId)).toBe(false);
    // The abbreviation the plan rejected is not a batch id either.
    expect(isBatchId(`bat_${batchId.slice("batch_".length)}`)).toBe(false);
    expect(isBatchId("batch_short")).toBe(false);
    expect(isBatchId("batch_")).toBe(false);
  });

  it("keeps bulk ids apart from batch ids, which they sit beside everywhere", () => {
    const bulkId = newBulkId();
    expect(isBulkId(bulkId)).toBe(true);
    expect(decodeURIComponent(encodeURIComponent(bulkId))).toBe(bulkId);
    // The two entities appear side by side in routes, listings, and the DO
    // name grammar, and neither guard may accept the other's ids.
    expect(isBulkId(newBatchId())).toBe(false);
    expect(isBatchId(bulkId)).toBe(false);
    expect(isBulkId(newRunId())).toBe(false);
    expect(isRunId(bulkId)).toBe(false);
    expect(isBulkId("bulk_short")).toBe(false);
    expect(isBulkId("bulk_")).toBe(false);
  });
});

describe("digest128", () => {
  it("is the first 128 bits of SHA-256", async () => {
    // FIPS 180-2 vectors, plus lengths around the padding boundary and text
    // that is not ASCII, checked against the platform's own SHA-256.
    expect(digest128("abc")).toBe("ba7816bf8f01cfea414140de5dae2223");
    expect(digest128("")).toBe("e3b0c44298fc1c149afbf4c8996fb924");
    for (const text of ["a".repeat(55), "a".repeat(56), "a".repeat(64), "é漢字🙂".repeat(50)]) {
      const full = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      const hex = [...new Uint8Array(full)].map((b) => b.toString(16).padStart(2, "0")).join("");
      expect(digest128(text)).toBe(hex.slice(0, 32));
    }
  });
});

describe("derived child run ids", () => {
  it("differ by task, so two tasks never share one", async () => {
    const parent = newRunId();
    expect(await deriveTriggeredRunId(parent, "a", "body/k")).not.toBe(
      await deriveTriggeredRunId(parent, "b", "body/k")
    );
    expect(await deriveChildRunId(parent, "a", "k#0", 0)).not.toBe(
      await deriveChildRunId(parent, "b", "k#0", 0)
    );
    expect(isRunId(await deriveTriggeredRunId(parent, "a", "body/k"))).toBe(true);
  });
});
