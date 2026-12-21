/**
 * A `once` step's start in an app pass, end to end: the app's `commitStart`
 * goes through the real `/starts` route to the run object. The engine
 * delivers one pass to `once-app`, whose callback holds; the test then hands
 * the app that same signed pass request again, as a duplicate delivery of a
 * `serve` POST or a second `connect` runner would. The second pass's start is
 * refused (409, a plain `Error` in the app, the pass ends) and the callback
 * runs once.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HEADERS, readFrames, type PassBegin, type PassFrame, type RunSnapshot } from "@runmill/engine";
import { appControl, onceAppHandler, onceControl } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

async function waitRun(runId: string, ok: (r: RunSnapshot) => boolean, what: string): Promise<RunSnapshot> {
  const deadline = Date.now() + 25_000;
  let last: RunSnapshot | undefined;
  for (;;) {
    const res = await api(`/api/runs/${runId}`);
    if (res.ok) {
      last = ((await res.json()) as { run: RunSnapshot }).run;
      if (ok(last)) return last;
    }
    if (Date.now() > deadline) throw new Error(`${runId} never reached ${what}; last ${last?.status}/${last?.session?.state}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(async () => {
  appControl.env = env;
  const registered = await api("/api/apps", {
    method: "PUT",
    body: JSON.stringify({ manifest: onceAppHandler.manifest() }),
  });
  expect(registered.status).toBe(200);
});

beforeEach(() => {
  onceControl.reached = undefined;
  onceControl.startAt = undefined;
  onceControl.startStatuses = [];
  for (const release of onceControl.releases.splice(0)) release();
});

/**
 * Start a `once-charge` run and wait until its callback is held. Returns the
 * run, the step's stored start, and the signed request that delivered the pass.
 */
async function held(key: string) {
  let reached!: () => void;
  const inside = new Promise<void>((r) => (reached = r));
  onceControl.reached = () => reached();
  const res = await api("/api/tasks/once-charge/trigger", { method: "POST", body: JSON.stringify({ payload: { key } }) });
  expect(res.status).toBe(200);
  const { runId } = (await res.json()) as { runId: string };
  await inside;
  onceControl.reached = undefined;
  const run = await waitRun(runId, (r) => r.steps.some((e) => e.id === "charge" && e.startedAt !== undefined), "a stored start");
  const delivery = onceControl.dispatched.find((d) => (JSON.parse(d.body) as PassBegin).runId === runId)!;
  expect(delivery).toBeDefined();
  return { runId, start: run.steps.find((e) => e.id === "charge")!, delivery };
}

/**
 * Deliver the same pass to the app again, and read its frames until the pass
 * ends. Resolves `"ran"` instead if the callback starts a second time.
 */
async function deliverAgain(delivery: { body: string; signature: string }): Promise<PassFrame[] | "ran"> {
  let ranAgain!: () => void;
  const again = new Promise<"ran">((r) => (ranAgain = () => r("ran")));
  onceControl.reached = () => ranAgain();
  const res = await onceAppHandler.fetch(
    new Request("https://once.local/api/runmill", {
      method: "POST",
      body: delivery.body,
      headers: { [HEADERS.signature]: delivery.signature },
    })
  );
  expect(res.status).toBe(200);
  const read = (async () => {
    const frames: PassFrame[] = [];
    for await (const frame of readFrames(res.body!)) frames.push(frame);
    return frames;
  })();
  try {
    return await Promise.race([read, again]);
  } finally {
    onceControl.reached = undefined;
  }
}

/** The second pass was refused its start: a 409, and the pass ended without an outcome for the step. */
function expectRefused(frames: PassFrame[] | "ran") {
  expect(frames).not.toBe("ran");
  expect(onceControl.startStatuses).toEqual([200, 409]);
  const outcome = (frames as PassFrame[]).at(-1)!;
  expect(outcome).toMatchObject({ t: "outcome", outcome: { type: "suspended", reason: "detach" } });
  // The refused pass sent no record of the step: its start went only to
  // the engine, which refused it.
  expect((frames as PassFrame[]).some((f) => f.t === "step")).toBe(false);
}

async function release(runId: string, key: string) {
  for (const r of onceControl.releases.splice(0)) r();
  const done = await waitRun(runId, (r) => r.status === "completed" || r.status === "failed", "settled");
  expect(done.status).toBe("completed");
  expect(superjson.parse(done.output!)).toBe("charged");
  expect(onceControl.runs[key]).toBe(1);
}

describe("a once step's start in an app pass", () => {
  it("is refused through the route for a second delivery of the same pass, and the callback runs once", async () => {
    const key = `refused-${Date.now()}`;
    const { runId, delivery } = await held(key);
    expectRefused(await deliverAgain(delivery));
    expect(onceControl.runs[key]).toBe(1);
    await release(runId, key);
  });

  it("is refused for a second delivery whose start time matches the first's", async () => {
    // An app's clock is `begin.now` plus its own elapsed time, so two
    // runners handed one `PassBegin` can compute the same start time; on
    // workerd's coarse clock they often do. Force it: the second delivery's
    // start is sent with the first's start time, which used to make it read
    // as the first start sent again.
    const key = `collide-${Date.now()}`;
    const { runId, start, delivery } = await held(key);
    onceControl.startAt = start.startedAt!;
    expectRefused(await deliverAgain(delivery));
    expect(onceControl.runs[key]).toBe(1);
    await release(runId, key);
  });
});
