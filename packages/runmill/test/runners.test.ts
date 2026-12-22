/**
 * Connected runners: a process that dials the engine, registers as an
 * instance of an app, and takes passes over sockets. The runner here is the
 * real `connect()` with a socket factory that goes through the test worker,
 * so the pool, the executor socket on the run object, placement by
 * capacity, and loss all run end to end in one isolate.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  chaosFaults,
  chaosMethodCounts,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type RunId,
  type RunSnapshot, type RunTrace, type RunnerInstance } from "@runmill/engine";
import { mintPublicToken } from "../src/public-tokens";
import { connect, type Runner, type RunnerSocket } from "../src/runner";
import { appControl, gpuHold, gpuQueued, gpuTask } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

/** A WebSocket opened through the test worker, as a runner would open one. */
async function selfSocket(url: string): Promise<RunnerSocket> {
  const res = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) {
    throw new Error(`upgrade to ${url} answered ${res.status}: ${await res.text()}`);
  }
  const ws = res.webSocket;
  ws.accept();
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (handler) => ws.addEventListener("message", (event) => handler(String(event.data))),
    onClose: (handler) => ws.addEventListener("close", () => handler()),
  };
}

const runners: Runner[] = [];
function startRunner(
  over: {
    instance?: string;
    capacity?: number;
    tasks?: Record<string, unknown>;
    residentWaits?: false;
    socket?: (url: string) => Promise<RunnerSocket>;
  } = {}
): Runner {
  const runner = connect({
    tasks: { gpuTask },
    app: "gpu",
    url: BASE,
    apiKey: "rm_test_key",
    fetch: (url: string, init?: RequestInit) => SELF.fetch(url, init),
    socket: selfSocket,
    region: "lab",
    ...over,
  });
  runners.push(runner);
  return runner;
}

async function waitRun(runId: string, ok: (r: RunSnapshot) => boolean, what: string, ms = 25_000) {
  const deadline = Date.now() + ms;
  let last: RunSnapshot | undefined;
  for (;;) {
    const res = await api(`/api/runs/${runId}`);
    if (res.ok) {
      last = ((await res.json()) as { run: RunSnapshot }).run;
      if (ok(last)) return last;
    }
    if (Date.now() > deadline) {
      throw new Error(`${runId} never reached ${what}; last ${last?.status}/${last?.session?.state}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitRunners(ok: (list: RunnerInstance[]) => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const list = ((await (await api("/api/runners")).json()) as { runners: RunnerInstance[] }).runners;
    if (ok(list)) return list;
    if (Date.now() > deadline) throw new Error(`runners never ${what}: ${JSON.stringify(list)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const trigger = async (payload: unknown, taskId = "gpu-task") => {
  const res = await api(`/api/tasks/${taskId}/trigger`, { method: "POST", body: JSON.stringify({ payload }) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { runId: string }).runId;
};

beforeAll(() => {
  appControl.env = env;
});
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.close();
  await waitRunners((list) => list.length === 0, "drained");
});

describe("a connected runner", () => {
  it("registers, takes a pass over a socket, and the run shows where it ran", async () => {
    const runner = startRunner({ instance: "gpu-1" });
    await runner.ready();
    const listed = await waitRunners((list) => list.some((r) => r.instance === "gpu-1"), "listed gpu-1");
    expect(listed.find((r) => r.instance === "gpu-1")).toMatchObject({ app: "gpu", capacity: 1, inFlight: 0, tasks: ["gpu-task"] });
    const apps = ((await (await api("/api/apps")).json()) as { apps: Array<{ app: string; url: string }> }).apps;
    expect(apps.find((a) => a.app === "gpu")?.url).toBe("connect:gpu");

    const runId = await trigger({ n: 7 });
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ squared: 49 });
    expect(done.session).toMatchObject({ app: "gpu", instance: "gpu-1", region: "lab", state: "ended", pass: 1 });
    const { trace } = (await (await api(`/api/runs/${runId}/trace`)).json()) as { trace: RunTrace };
    expect(trace.spans.filter((s) => s.kind === "dispatch")).toHaveLength(1);
    expect(trace.spans.some((s) => s.kind === "step" && s.name === "square")).toBe(true);
    expect(trace.logs.map((l) => l.message)).toContain("gpu task");
    expect(runner.inFlight).toBe(0);
  });

  it("queues a pass past capacity and places it when a slot frees", async () => {
    const runner = startRunner({ instance: "gpu-solo", capacity: 1 });
    await runner.ready();
    const first = await trigger({ n: 2, holdMs: 800 });
    await waitRun(first, (r) => r.session?.state === "attached", "first attached");
    const second = await trigger({ n: 3 });
    const queued = await waitRun(second, (r) => r.session?.state === "queued", "second queued");
    expect(queued.session?.error).toMatch(/at capacity/);
    const runnersNow = await waitRunners((list) => list.some((r) => r.instance === "gpu-solo"), "listed");
    expect(runnersNow.find((r) => r.instance === "gpu-solo")?.inFlight).toBe(1);
    const firstDone = await waitRun(first, (r) => r.status === "completed", "first completed");
    expect(superjson.parse(firstDone.output!)).toEqual({ squared: 4 });
    const secondDone = await waitRun(second, (r) => r.status === "completed", "second completed");
    expect(superjson.parse(secondDone.output!)).toEqual({ squared: 9 });
    expect(secondDone.session).toMatchObject({ instance: "gpu-solo", state: "ended", pass: 1 });
  });

  it("spreads passes across instances by load", async () => {
    const a = startRunner({ instance: "gpu-a", capacity: 1 });
    const b = startRunner({ instance: "gpu-b", capacity: 1 });
    await Promise.all([a.ready(), b.ready()]);
    await waitRunners((list) => list.length === 2, "both listed");
    const one = await trigger({ n: 1, holdMs: 600 });
    await waitRun(one, (r) => r.session?.state === "attached", "one attached");
    const two = await trigger({ n: 2, holdMs: 600 });
    await waitRun(two, (r) => r.session?.state === "attached", "two attached");
    const [oneDone, twoDone] = await Promise.all([
      waitRun(one, (r) => r.status === "completed", "one done"),
      waitRun(two, (r) => r.status === "completed", "two done"),
    ]);
    expect(new Set([oneDone.session?.instance, twoDone.session?.instance])).toEqual(new Set(["gpu-a", "gpu-b"]));
  });

  it("holds a pass with no runner and starts it when one connects", async () => {
    // The gpu app is registered from earlier tests; no runner is connected.
    const runId = await trigger({ n: 5 });
    const queued = await waitRun(runId, (r) => r.session?.state === "queued", "queued");
    expect(queued.session?.error).toMatch(/no connected runner/);
    const runner = startRunner({ instance: "gpu-late" });
    await runner.ready();
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ squared: 25 });
    expect(done.session).toMatchObject({ instance: "gpu-late", pass: 1 });
  });

  it("calls no pass cut off that only waited at the pool for a runner", async () => {
    // No runner is connected: each pass waits at the pool until its leash
    // runs out, is marked lost, and the next pass waits in its place. None
    // of them ran any code.
    const runId = await trigger({ n: 6 });
    await waitRun(runId, (r) => r.session?.state === "queued", "queued");
    const run = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName("sdktest", runId as RunId))) as unknown as {
      advanceClock(ms: number): Promise<void>;
    };
    for (const pass of [2, 3, 4]) {
      await run.advanceClock(11 * 60_000);
      await waitRun(runId, (r) => r.session?.pass === pass && r.session.state === "queued", `pass ${pass} queued`);
    }
    expect((await waitRun(runId, () => true, "read")).interrupted).toBeUndefined();
    const runner = startRunner({ instance: "gpu-leash" });
    await runner.ready();
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(done.interrupted).toBeUndefined();
    const trace = (await (await api(`/api/runs/${runId}/trace`)).json()) as { trace?: RunTrace } & RunTrace;
    const spans = (trace.trace ?? trace).spans;
    expect(spans.filter((s) => s.kind === "interrupted")).toEqual([]);
  });

  it("gives a lost pass to the next runner", async () => {
    const dying = startRunner({ instance: "gpu-dying" });
    await dying.ready();
    const runId = await trigger({ n: 4, holdMs: 5_000 });
    await waitRun(runId, (r) => r.session?.state === "attached" && r.session.instance === "gpu-dying", "attached");
    await dying.close();
    const lost = await waitRun(runId, (r) => r.session?.state !== "attached", "no longer attached");
    expect(["lost", "queued", "failed"]).toContain(lost.session?.state);
    const next = startRunner({ instance: "gpu-next" });
    await next.ready();
    const done = await waitRun(runId, (r) => r.status === "completed", "completed", 30_000);
    expect(superjson.parse(done.output!)).toEqual({ squared: 16 });
    expect(done.session?.instance).toBe("gpu-next");
    expect(done.session?.pass).toBeGreaterThanOrEqual(2);
  });

  it("refuses an executor socket with a stale ticket", async () => {
    const runner = startRunner({ instance: "gpu-ticket" });
    await runner.ready();
    const runId = await trigger({ n: 6 });
    await waitRun(runId, (r) => r.status === "completed", "completed");
    const res = await SELF.fetch(`${BASE}/api/runs/${runId}/execute?pass=1&ticket=bad`, {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(409);
    const missing = await SELF.fetch(`${BASE}/api/runs/${runId}/execute?pass=1`, {
      headers: { Upgrade: "websocket" },
    });
    expect(missing.status).toBe(401);
  });
});

describe("a connected runner's grant", () => {
  it("closes its control socket with 4001 when it expires; the runner reconnects with a fresh token, and its pass goes on", async () => {
    // The first dial's token lasts a second; every later dial keeps the
    // token the runner minted with its key.
    const dials: string[] = [];
    const closes: number[] = [];
    const short = await mintPublicToken({ runner: "gpu" }, { secret: "rm_test_key", env: "sdktest", expiresIn: "1s" });
    const socket = async (url: string): Promise<RunnerSocket> => {
      let target = url;
      if (url.includes("/api/connect")) {
        if (dials.length === 0) target = url.replace(/token=[^&]+/, `token=${encodeURIComponent(short)}`);
        dials.push(target);
      }
      const res = await SELF.fetch(target, { headers: { Upgrade: "websocket" } });
      if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade to ${target} answered ${res.status}`);
      const ws = res.webSocket;
      ws.accept();
      if (url.includes("/api/connect")) ws.addEventListener("close", (evt) => closes.push(evt.code));
      return {
        send: (data) => ws.send(data),
        close: (code, reason) => ws.close(code, reason),
        onMessage: (handler) => ws.addEventListener("message", (event) => handler(String(event.data))),
        onClose: (handler) => ws.addEventListener("close", () => handler()),
      };
    };
    const runner = startRunner({ instance: "gpu-grant", capacity: 2, socket });
    await runner.ready();
    // A pass that holds its step while the grant runs out.
    const holding = await trigger({ n: 6, holdMs: 3_000 });
    await waitRun(holding, (r) => r.session?.state === "attached", "attached");
    await new Promise((r) => setTimeout(r, 1_600));
    // The next offer finds the grant expired: the socket closes with 4001,
    // and the runner dials again with a fresh token.
    const next = await trigger({ n: 3 });
    await waitRunners((list) => list.some((r) => r.instance === "gpu-grant") && dials.length >= 2, "reconnected");
    expect(closes[0]).toBe(4001);
    expect(dials[1]).not.toContain(encodeURIComponent(short));
    const nextDone = await waitRun(next, (r) => r.status === "completed", "the next run");
    expect(superjson.parse(nextDone.output!)).toEqual({ squared: 9 });
    // The pass in flight kept its executor socket and finished in its one pass.
    const done = await waitRun(holding, (r) => r.status === "completed", "the held run");
    expect(superjson.parse(done.output!)).toEqual({ squared: 36 });
    expect(done.session?.pass).toBe(1);
  });
});

describe("a connected runner's pass on a queue", () => {
  const DO_ENV = "sdktest";
  const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
  const doStub = (name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name));
  const itemOf = (runId: string) =>
    runInDurableObject(doStub(queueDOName(DO_ENV, "gpu-solo")), async (_i, state) => {
      const row = state.storage.sql
        .exec(`SELECT state, dispatch_lease FROM queue_item WHERE run_id = ?`, runId)
        .toArray()[0];
      return row === undefined ? undefined : { state: String(row.state), lease: num(row.dispatch_lease)! };
    });
  const passLeaseOf = (runId: string) =>
    runInDurableObject(doStub(runDOName(DO_ENV, runId as RunId)), async (_i, state) => {
      // The run record, in the run object's key-value storage.
      const v = state.storage.kv.get<{ passLease?: string }>("run")?.passLease;
      return v === undefined || v === null ? undefined : Number(String(v).split(":")[1]);
    });

  it("serves the re-dispatch of a pass that outlived its lease, and parks under that lease", async () => {
    // The fixture's lease is one second, and the step holds the pass until
    // the queue's watchdog has re-dispatched the run while the runner still
    // has it. The live session serves the re-dispatch and takes its lease
    // (`#remotePass`), so the park that follows lands. Under the old lease
    // the queue would set the park aside as a late copy, keep the item
    // executing, and run the waiting run again when the new lease ran out.
    // The lost-dispatch sweep's question would hand the session the lease
    // too, so it fails here: only the dispatch can.
    //
    // The step is let go as soon as the session holds the new lease, so the
    // park lands early in that lease's second. A fixed hold raced the next
    // expiry instead: three seconds is three leases, and under load the park
    // landed milliseconds after a third re-dispatch, whose lease it did not
    // carry (issue #24).
    const warn = vi.spyOn(console, "warn");
    const expired = (runId: string) =>
      warn.mock.calls.filter((c) => String(c[0]).includes(`lease for ${runId} expired`)).length;
    let letGo!: () => void;
    gpuHold.step = new Promise<void>((r) => (letGo = r));
    try {
      const runner = startRunner({ instance: "gpu-q", tasks: { gpuQueued }, residentWaits: false });
      await runner.ready();
      const runId = await trigger({ holdMs: 0, waitFor: "1m" }, "gpu-queued");
      setChaosInjector(DO_ENV, {
        seed: 5,
        rate: 1,
        methods: ["checkDispatch"],
        targets: [runDOName(DO_ENV, runId as RunId)],
        modes: ["before"],
      });
      await waitRun(runId, (r) => r.session?.state === "attached", "attached");
      const first = (await itemOf(runId))!;
      expect(first.state).toBe("executing");

      // The watchdog re-dispatches, and the session takes the new lease.
      const servedBy = Date.now() + 15_000;
      for (;;) {
        const item = await itemOf(runId);
        if (
          expired(runId) >= 1 &&
          item?.state === "executing" &&
          item.lease > first.lease &&
          (await passLeaseOf(runId)) === item.lease
        ) {
          break;
        }
        if (Date.now() > servedBy) {
          throw new Error(`re-dispatch never served: ${expired(runId)} expired, item ${JSON.stringify(item)}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      letGo();

      await waitRun(runId, (r) => r.status === "waiting", "waiting");
      const redispatches = expired(runId);
      expect(redispatches).toBeGreaterThanOrEqual(1);
      const deadline = Date.now() + 10_000;
      let item = await itemOf(runId);
      while (item?.state !== "parked" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        item = await itemOf(runId);
      }
      expect(item?.state).toBe("parked");
      expect(item!.lease).toBeGreaterThan(first.lease);
      expect(await passLeaseOf(runId)).toBe(item!.lease);
      // The park landed on its own: no further re-dispatch was needed.
      expect(expired(runId)).toBe(redispatches);
      const run = await waitRun(runId, (r) => r.status === "waiting", "waiting");
      expect(run.session?.pass).toBe(1);

      expect((await api(`/api/runs/${runId}/cancel`, { method: "POST" })).status).toBe(200);
      await waitRun(runId, (r) => r.status === "canceled", "canceled");
    } finally {
      letGo();
      gpuHold.step = undefined;
      setChaosInjector(DO_ENV, undefined);
      warn.mockRestore();
    }
  });

  it("releases a pass under its own lease when the next pass opened before its settle", async () => {
    // Pass 1 parks on a token, and its settle waits on the token's
    // registration. Its session is marked ended first, so the watchdog's
    // re-dispatch (the lease is one second) opens pass 2 under a newer lease.
    // Pass 1's release must still carry pass 1's lease (`heldLease`), which
    // the queue sets aside; carrying none, it would park the item under the
    // pass 2 the runner is still running.
    const token = `gpu-held-${Date.now()}`;
    let open!: () => void;
    let reached!: () => void;
    const atPass2 = new Promise<void>((r) => (reached = r));
    gpuHold.holdPass = 2;
    gpuHold.passes = new Map();
    gpuHold.reached = () => reached();
    gpuHold.release = new Promise<void>((r) => (open = r));
    setChaosInjector(DO_ENV, {
      seed: 3,
      rate: 1,
      methods: ["registerToken"],
      targets: [tokenDOName(DO_ENV, token)],
      modes: ["delay"],
      delayMs: 3_000,
      maxFaults: 1,
    });
    try {
      const runner = startRunner({ instance: "gpu-h", tasks: { gpuQueued }, residentWaits: false });
      await runner.ready();
      const runId = await trigger({ holdMs: 0, token }, "gpu-queued");
      const deadline = Date.now() + 10_000;
      while (chaosFaults(DO_ENV).length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chaosFaults(DO_ENV)).toHaveLength(1);
      const first = (await itemOf(runId))!;
      expect(first.state).toBe("executing");

      await atPass2;
      // Pass 1's release goes out once the registration answers.
      while ((chaosMethodCounts(DO_ENV)["queue.release"] ?? 0) === 0 && Date.now() < deadline + 5_000) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chaosMethodCounts(DO_ENV)["queue.release"]).toBeGreaterThanOrEqual(1);
      await new Promise((r) => setTimeout(r, 300));
      const held = (await itemOf(runId))!;
      expect(held.state).toBe("executing");
      expect(held.lease).toBeGreaterThan(first.lease);
      expect(await passLeaseOf(runId)).toBe(held.lease);

      open();
      const parkBy = Date.now() + 10_000;
      let item = await itemOf(runId);
      while (item?.state !== "parked" && Date.now() < parkBy) {
        await new Promise((r) => setTimeout(r, 25));
        item = await itemOf(runId);
      }
      expect(item?.state).toBe("parked");
      for (;;) {
        const res = await api(`/api/waitpoints/${encodeURIComponent(token)}/complete`, {
          method: "POST",
          body: JSON.stringify({ ok: true }),
        });
        if (res.status === 200) break;
        if (Date.now() > parkBy + 10_000) throw new Error(`token never completable: ${res.status}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      const done = await waitRun(runId, (r) => r.status === "completed", "completed");
      expect(superjson.parse(done.output!)).toEqual({ ok: true });
      expect(gpuHold.passes.get(runId)).toBeGreaterThanOrEqual(3);
    } finally {
      open();
      gpuHold.holdPass = 0;
      setChaosInjector(DO_ENV, undefined);
    }
  });
});
