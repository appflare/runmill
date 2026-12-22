/**
 * Stream chunks are delivered to current subscribers and stored for later
 * subscribers. Replay writes chunks at stable indices, so a later pass
 * replaces the earlier pass instead of appending duplicate output.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { type RunId,
  executeReplay,
  MemoryMemoStore,
  runDOName,
  type RunSnapshot,
  type TaskContext,
} from "../src/index";
import { counters } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

const runStub = (runId: RunId) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(runDOName("production", runId))) as unknown as RunStub;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timeout; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("stream encoding in the replay core", () => {
  it("passes strings through, decodes bytes incrementally, JSONs the rest", async () => {
    const chunks: Array<[string, number, string]> = [];
    const ends: Array<[string, number]> = [];
    const eAcute = new TextEncoder().encode("é"); // Split this two-byte character across chunks.
    const outcome = await executeReplay({
      run: async (_p: null, ctx: TaskContext) => {
        const n = await ctx.stream("mixed", [
          "plain",
          eAcute.subarray(0, 1), // The decoder must retain this incomplete UTF-8 sequence.
          eAcute.subarray(1, 2), // completes "é"
          { role: "assistant" },
        ]);
        return n;
      },
      payload: superjson.stringify(null),
      store: new MemoryMemoStore(),
      now: () => Date.now(),
      emitStreamChunk: (stream, index, data) => chunks.push([stream, index, data]),
      emitStreamEnd: (stream, count) => ends.push([stream, count]),
    });
    expect(outcome.type).toBe("completed");
    // An incomplete byte sequence produces no chunk until the next byte arrives.
    expect(chunks).toEqual([
      ["mixed", 0, "plain"],
      ["mixed", 1, "é"],
      ["mixed", 2, '{"role":"assistant"}'],
    ]);
    expect(ends).toEqual([["mixed", 3]]);
    if (outcome.type === "completed") expect(superjson.parse(outcome.output)).toBe(3);
  });
});

describe("streams persisted by the run object", () => {
  it("persists ReadableStream chunks into the snapshot", async () => {
    const stub = runStub("run_streams-1");
    const snap = await stub.start({
      env: "production",
      runId: "run_streams-1",
      taskId: "streamer",
      payload: superjson.stringify({ chunks: ["The ", "mill ", "turns."] }),
    });
    expect(snap.status).toBe("completed");
    expect(snap.streams.out).toEqual(["The ", "mill ", "turns."]);
    expect(superjson.parse(snap.output!)).toEqual({ count: 3 });
  });

  it("delivers chunks live to an already-connected subscriber, then persists them", async () => {
    const stub = runStub("run_streams-ws");
    const snap = await stub.start({
      env: "production",
      runId: "run_streams-ws",
      taskId: "stream-after-gate",
      payload: superjson.stringify({ token: "stream-gate" }),
    });
    expect(snap.status).toBe("waiting");

    const res = await stub.fetch("https://runmill/stream", { headers: { Upgrade: "websocket", "x-runmill-view": "full" } });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const events: Array<{ type: string; run?: RunSnapshot; stream?: string; index?: number; data?: string; count?: number }> = [];
    ws.addEventListener("message", (evt) => {
      events.push(JSON.parse(String((evt as MessageEvent).data)));
    });

    await waitFor(async () => events, (e) => e.length >= 1);
    expect(events[0]!.type).toBe("snapshot");
    expect(events[0]!.run?.streams).toEqual({});

    await stub.completeWaitpoint("stream-gate", superjson.stringify({}));
    await waitFor(async () => events, (e) => e.some((evt) => evt.type === "stream-end"));

    const streamed = events.filter((e) => e.type === "stream");
    expect(streamed.map((e) => [e.stream, e.index, e.data])).toEqual([
      ["live", 0, "hel"],
      ["live", 1, "lo"],
    ]);
    expect(events.find((e) => e.type === "stream-end")).toMatchObject({ stream: "live", count: 2 });

    const final = await stub.getState();
    expect(final.streams.live).toEqual(["hel", "lo"]);
    ws.close();
  });

  it("a replay pass overwrites the previous pass's chunks and trims its tail", async () => {
    const stub = runStub("run_streams-replay");
    await stub.start({
      env: "production",
      runId: "run_streams-replay",
      taskId: "stream-then-flaky",
      payload: superjson.stringify(null),
    });
    // The first pass streams [a,b,c] and fails at "save". After the retry
    // alarm, the second pass streams [x,y] and succeeds.
    const final = await waitFor(
      () => stub.getState(),
      (s) => s.status === "completed"
    );
    expect(counters["stream-then-flaky.pass"]).toBe(2);
    expect(final.streams.gen).toEqual(["x", "y"]); // no ghost "c" from pass 1
  });
});
