/**
 * A run's WebSocket sends its current snapshot on connection, followed by
 * status updates with increasing sequence numbers.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runDOName, type RunSnapshot, type RunId } from "../src/index";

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

interface WireEvent {
  type: "snapshot" | "status" | "metadata" | "metadata-append";
  seq: number;
  run?: RunSnapshot;
  status?: string;
  output?: string;
  key?: string;
  value?: string;
}

function collectMessages(ws: WebSocket) {
  const received: WireEvent[] = [];
  let notify: (() => void) | undefined;
  ws.addEventListener("message", (evt) => {
    received.push(JSON.parse(String((evt as MessageEvent).data)) as WireEvent);
    notify?.();
  });
  return {
    received,
    async waitFor(pred: () => boolean, ms = 3000): Promise<void> {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`live-tail timeout; got ${JSON.stringify(received)}`);
        await new Promise<void>((resolve) => {
          notify = resolve;
          setTimeout(resolve, 25);
        });
      }
    },
  };
}

describe("run live-tail", () => {
  it("sends a snapshot on connect, then sequence-numbered status deltas", async () => {
    const runId = "run_lt-1";
    const stub = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName("production", runId))) as unknown as RunStub;
    const snap = await stub.start({
      env: "production",
      runId,
      taskId: "approval",
      payload: superjson.stringify(null),
    });
    expect(snap.status).toBe("waiting");

    // The view the handler sets for a caller who sees the run's data.
    const res = await stub.fetch("https://runmill/stream", {
      headers: { Upgrade: "websocket", "x-runmill-view": "full" },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const tail = collectMessages(ws);

    await tail.waitFor(() => tail.received.length >= 1);
    const first = tail.received[0]!;
    expect(first.type).toBe("snapshot");
    expect(first.run?.status).toBe("waiting");

    await stub.completeWaitpoint("tok-1", superjson.stringify({ ok: true, by: "ws" }));
    await tail.waitFor(() => tail.received.some((e) => e.type === "status" && e.status === "completed"));

    const delta = tail.received.find((e) => e.type === "status" && e.status === "completed")!;
    expect(delta.seq).toBeGreaterThan(first.seq);
    expect(superjson.parse(delta.output!)).toBe("approved by ws");

    // Sequence numbers strictly increase across delivered deltas.
    const seqs = tail.received.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    ws.close();
  });

  it("sends only the appended element on a metadata append", async () => {
    const runId = "run_lt-3";
    const stub = env.RUNMILL.get(
      env.RUNMILL.idFromName(runDOName("production", runId))
    ) as unknown as RunStub;
    await stub.start({
      env: "production",
      runId,
      taskId: "appender",
      payload: superjson.stringify({ token: "lt-3-tok" }),
    });

    const res = await stub.fetch("https://runmill/stream", { headers: { Upgrade: "websocket", "x-runmill-view": "full" } });
    const ws = res.webSocket!;
    ws.accept();
    const tail = collectMessages(ws);
    await tail.waitFor(() => tail.received.length >= 1);

    await stub.completeWaitpoint("lt-3-tok", superjson.stringify({ ok: true }));
    await tail.waitFor(() => tail.received.some((e) => e.type === "metadata-append"));

    const delta = tail.received.find((e) => e.type === "metadata-append")!;
    expect(delta.key).toBe("events");
    expect(superjson.parse(delta.value!)).toBe("resumed");
    expect(tail.received.some((e) => e.type === "metadata")).toBe(false);

    // The stored value is still the whole list.
    const snap = await stub.getState();
    expect(superjson.parse(snap.metadata.events!)).toEqual(["resumed"]);
    ws.close();
  });

  it("rejects non-websocket requests and unknown runs", async () => {
    const runId = "run_lt-2";
    const stub = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName("production", runId))) as unknown as RunStub;
    await stub.start({ env: "production", runId, taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    const plain = await stub.fetch("https://runmill/stream");
    expect(plain.status).toBe(426);

    const fresh = env.RUNMILL.get(
      env.RUNMILL.idFromName(runDOName("production", "run_lt-never-started"))
    ) as unknown as RunStub;
    const res = await fresh.fetch("https://runmill/stream", { headers: { Upgrade: "websocket", "x-runmill-view": "full" } });
    expect(res.status).toBe(409);
  });
});
