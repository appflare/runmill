/**
 * A completion offered to a run while its pass is parking on the wait.
 *
 * A pass that parks on a token reads the wait's entry, registers the run with
 * the token object, lists the token in the environment's directory, and then
 * writes the alarm for the wait's timeout. From the registration on, a
 * completion can be offered to the run. One that lands before the timeout
 * alarm is written is committed and arms a wake, and the timeout alarm written
 * next replaced that wake: the run stayed `waiting` on a completed wait until
 * the timeout. The pass now looks at the entry again after registering.
 *
 * The directory write here answers the moment the run has answered the offer,
 * which puts the offer at the very end of that window every time. A wake has a
 * millisecond to fire, so with any more room than that it fires first.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runDOName, tokenDOName, type RunId, type RunSnapshot } from "../src/index";
import { TestRunmill } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
}
interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}
const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;

/**
 * Tokens whose directory write is held open until the run has answered an
 * offer, and what to call when it has.
 */
const offer = new Map<string, () => void>();
const answered = new Map<string, () => void>();
const proto = TestRunmill.prototype as unknown as {
  registerWaitpoint: (args: { tokenId: string }) => Promise<void>;
  completeWaitpoint: (tokenId: string, result: string, opts?: unknown) => Promise<boolean | string>;
};
const registerWaitpoint = proto.registerWaitpoint;
proto.registerWaitpoint = async function (this: unknown, args: { tokenId: string }) {
  const send = offer.get(args.tokenId);
  if (send === undefined) return registerWaitpoint.call(this, args);
  // The reply goes back the moment the run has answered the offer, so the
  // wake the offer armed has not fired when the pass writes its timeout
  // alarm. The listing itself is not what is tested and is left out.
  offer.delete(args.tokenId);
  const done = new Promise<void>((resolve) => answered.set(args.tokenId, resolve));
  send();
  await done;
};
const completeWaitpoint = proto.completeWaitpoint;
proto.completeWaitpoint = async function (this: unknown, tokenId: string, result: string, opts?: unknown) {
  const answer = await completeWaitpoint.call(this, tokenId, result, opts);
  answered.get(tokenId)?.();
  answered.delete(tokenId);
  return answer;
};

async function completedWhileParking(
  testEnv: string,
  taskId: string,
  payload: Record<string, unknown>
): Promise<{ accepted: boolean; state: RunSnapshot }> {
  const key = `park-race-${taskId}`;
  const runId = `run_park-race-${taskId}` as RunId;
  let completion: Promise<boolean> | undefined;
  offer.set(key, () => {
    completion = stub<TokenStub>(tokenDOName(testEnv, key)).completeTokenById({
      env: testEnv,
      key,
      resultJson: superjson.stringify({ note: "now" }),
    });
  });
  const run = stub<RunStub>(runDOName(testEnv, runId));
  await run.start({ env: testEnv, runId, taskId, payload: superjson.stringify({ token: key, ...payload }) });
  expect(completion).toBeDefined();
  const accepted = await completion!;
  const deadline = Date.now() + 5_000;
  for (;;) {
    const state = await run.getState();
    if (state.status === "completed" || Date.now() > deadline) return { accepted, state };
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("a completion offered while the pass is parking on the wait", () => {
  it("resumes a run whose wait has a timeout", async () => {
    const { accepted, state } = await completedWhileParking("parkrace1", "gate-timeout", { timeout: "1h" });
    expect(accepted).toBe(true);
    expect(state.steps.filter((s) => s.kind === "token").map((s) => s.status)).toEqual(["completed"]);
    expect(state.status).toBe("completed");
  });

  it("resumes a run whose wait has no timeout", async () => {
    const { accepted, state } = await completedWhileParking("parkrace2", "gate-echo", {});
    expect(accepted).toBe(true);
    expect(state.status).toBe("completed");
  });
});
