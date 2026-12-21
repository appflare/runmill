/**
 * The queue's app breaker on its own (`src/do/breaker.ts`): when it opens,
 * what it holds, the one probe, and every way it closes. The queue around it
 * is in `app-breaker.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  AppBreakers,
  BREAKER_APPS_MAX,
  BREAKER_OPEN_WINDOW_MS,
  BREAKER_QUIET_MS,
  BREAKER_STEPS_MS,
} from "../src/do/breaker";

const LEASE = 60_000;
/** When the first probe of `opened()` is due. */
const DUE = 10 + BREAKER_STEPS_MS[0];

/** A breaker for app `a` opened by runs r1 and r2 of task `t` at time 0. */
function opened(): AppBreakers {
  const b = new AppBreakers();
  expect(b.failed("a", "t", "r1", 0)).toBeUndefined();
  expect(b.failed("a", "t", "r2", 10)).toBe("opened");
  return b;
}

describe("the app breaker", () => {
  it("opens on failures of two runs, not on one run failing again", () => {
    const b = new AppBreakers();
    expect(b.failed("a", "t", "r1", 0)).toBeUndefined();
    expect(b.failed("a", "t", "r1", 200)).toBeUndefined();
    expect(b.failed("a", "t", "r1", 700)).toBeUndefined();
    expect(b.anyOpen).toBe(false);
    expect(b.failed("a", "t", "r2", 800)).toBe("opened");
    expect(b.covers("t")).toBe(true);
  });

  it("opens on nothing when the two failures are a window apart, or a success is between them", () => {
    const b = new AppBreakers();
    b.failed("a", "t", "r1", 0);
    expect(b.failed("a", "t", "r2", BREAKER_OPEN_WINDOW_MS + 1)).toBeUndefined();
    b.succeeded("t");
    expect(b.failed("a", "t", "r3", BREAKER_OPEN_WINDOW_MS + 2)).toBeUndefined();
    expect(b.anyOpen).toBe(false);
  });

  it("holds only the tasks that failed on the app, and lets one probe through per gate", () => {
    const b = opened();
    const gate = b.gate(DUE)!;
    // Another task, of this app or any other route, is never held.
    expect(gate.holds("other")).toBe(false);
    // The probe is due: the first item read goes, the rest are held.
    expect(gate.holds("t")).toBe(false);
    expect(gate.holds("t")).toBe(true);
    // Before it is due, every item is held.
    expect(opened().gate(DUE - 1)!.holds("t")).toBe(true);
  });

  it("records the probe it let through, and holds everything while it is out", () => {
    const b = opened();
    const at = DUE;
    b.gate(at)!.holds("t");
    b.admitted([{ runId: "r9", taskId: "t" }], at);
    expect(b.state("a")?.probe).toBe("r9");
    expect(b.gate(at + 1)!.holds("t")).toBe(true);
    expect(b.mayResume("t", "r5", at + 1)).toBe(false);
    // The probe asking again for its own slot is let in.
    expect(b.mayResume("t", "r9", at + 1)).toBe(true);
  });

  it("climbs the ladder on each failed probe, to its last step", () => {
    const b = opened();
    let now = DUE;
    for (const step of [1, 2, 2, 2]) {
      expect(b.mayResume("t", `p${now}`, now)).toBe(true);
      b.failed("a", "t", `p${now}`, now + 5);
      expect(b.state("a")).toMatchObject({ open: true, step, probeAt: now + 5 + BREAKER_STEPS_MS[step]! });
      now = now + 5 + BREAKER_STEPS_MS[step]!;
    }
  });

  it("does not climb on a failure that is not the probe's", () => {
    const b = opened();
    b.failed("a", "t", "r3", 20);
    expect(b.state("a")).toMatchObject({ step: 0, probeAt: DUE });
  });

  it("closes when a run of a held task shows the app working", () => {
    const b = opened();
    expect(b.succeeded("other")).toBeUndefined();
    expect(b.succeeded("t")).toBe("closed");
    expect(b.anyOpen).toBe(false);
    expect(b.covers("t")).toBe(false);
    expect(b.gate(0)).toBeUndefined();
  });

  it("fails open: a probe out a whole lease, and a breaker that hears nothing for a while", () => {
    const b = opened();
    const at = DUE;
    expect(b.mayResume("t", "p", at)).toBe(true);
    expect(b.nextWake(at, LEASE)).toBe(at + LEASE);
    expect(b.expire(at + LEASE - 1, LEASE)).toBe(false);
    expect(b.expire(at + LEASE, LEASE)).toBe(true);
    expect(b.anyOpen).toBe(false);

    const quiet = opened();
    // No probe can go (say the queue is paused): the quiet limit closes it.
    expect(quiet.expire(10 + BREAKER_QUIET_MS - 1, LEASE)).toBe(false);
    expect(quiet.expire(10 + BREAKER_QUIET_MS, LEASE)).toBe(true);
  });

  it("lets the next probe go at once when the probe's run is canceled", () => {
    const b = opened();
    const at = DUE;
    b.mayResume("t", "p", at);
    b.forget("p");
    expect(b.mayResume("t", "q", at + 1)).toBe(true);
  });

  it("wakes the queue for the probe, not for a probe already due", () => {
    const b = opened();
    expect(b.nextWake(0, LEASE)).toBe(DUE);
    expect(b.nextWake(DUE, LEASE)).toBe(10 + BREAKER_QUIET_MS);
  });

  it("moves a task with its route, and forgets counting apps for room", () => {
    const b = opened();
    b.failed("b", "t", "r3", 20);
    expect(b.state("a")).toBeUndefined();
    expect(b.state("b")?.tasks).toEqual(["t"]);
    expect(b.anyOpen).toBe(false);

    const full = new AppBreakers();
    for (let i = 0; i < BREAKER_APPS_MAX; i++) full.failed(`app${i}`, `t${i}`, "r", 0);
    full.failed("late", "tl", "r", 1);
    expect(full.size).toBe(BREAKER_APPS_MAX);
    expect(full.state("late")).toBeDefined();
  });
});
