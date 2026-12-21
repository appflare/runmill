/**
 * The queue's app breaker on its own (`src/do/breaker.ts`): when it opens,
 * what it holds, the one probe, and every way it closes. The queue around it
 * is in `app-breaker.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  type AdmissionGate,
  AppBreakers,
  BREAKER_APPS_MAX,
  BREAKER_OPEN_WINDOW_MS,
  BREAKER_QUIET_MS,
  BREAKER_STEPS_MS,
  type Place,
} from "../src/do/breaker";

const LEASE = 60_000;
/** When the first probe of `opened()` is due. */
const DUE = 10 + BREAKER_STEPS_MS[0];

/** Where the run numbered `n` stands in line. */
const at = (n: number): Place => ({ score: 1_000 + n, seq: n });
/** A run of task `t` numbered `n`, as admission reads it. */
const item = (n: number, runId = `r${n}`) => ({ runId, ...at(n) });

/**
 * One admission pass over `line` (task, run number) as the queue makes it:
 * ask about every item, in the order given, settle, and return the runs the
 * gate then lets through among the items it held.
 */
function pass(gate: AdmissionGate, line: ReadonlyArray<[string, number]>): string[] {
  for (const [task, n] of line) gate.ask(task, item(n));
  gate.settle();
  return line.filter(([task, n]) => gate.ask(task, item(n)) === undefined && task === "t").map(([, n]) => `r${n}`);
}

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
    expect(gate.ask("other", item(1, "x"))).toBeUndefined();
    // The probe is due: every item is held while the lanes are read, and
    // the first in line is the nominee, whatever order they are read in.
    expect(gate.offering).toBe(true);
    expect(gate.offers("a")).toBe(true);
    expect(gate.ask("t", item(6))).toEqual({ app: "a", nominee: true });
    expect(gate.ask("t", item(5))).toEqual({ app: "a", nominee: true });
    expect(gate.ask("t", item(7))).toEqual({ app: "a", nominee: false });
    // Once they are all read, it goes, and only it.
    expect([...gate.settle()]).toEqual(["r5"]);
    expect(gate.ask("t", item(5))).toBeUndefined();
    expect(gate.ask("t", item(6))).toEqual({ app: "a", nominee: false });
    // Before it is due, every item is held, and none is a nominee.
    const early = opened().gate(DUE - 1)!;
    expect(early.offering).toBe(false);
    expect(early.offers("a")).toBe(false);
    expect(early.ask("t", item(5))).toEqual({ app: "a", nominee: false });
    expect(early.settle().size).toBe(0);
  });

  it("records the probe it let through, and holds everything while it is out", () => {
    const b = opened();
    expect(pass(b.gate(DUE)!, [["t", 9]])).toEqual(["r9"]);
    b.admitted([{ taskId: "t", ...item(9) }], DUE);
    expect(b.state("a")?.probe).toBe("r9");
    expect(b.gate(DUE + 1)!.offering).toBe(false);
    expect(pass(b.gate(DUE + 1)!, [["t", 5]])).toEqual([]);
    expect(b.mayResume("t", "r5", at(5), DUE + 1)).toBe(false);
    // The probe asking again for its own slot is let in.
    expect(b.mayResume("t", "r9", at(9), DUE + 1)).toBe(true);
  });

  it("climbs no higher than 60 s while its probes reach runs not probed yet, and to its last step once the line wraps", () => {
    // Review round 3: a healthy run behind N failing runs waited a 5 min
    // step for each of them.
    const b = opened();
    let now = DUE;
    for (let n = 0; n < 4; n++) {
      expect(b.mayResume("t", `r${n}`, at(n), now)).toBe(true);
      b.failed("a", "t", `r${n}`, now + 5);
      expect(b.state("a")).toMatchObject({ open: true, step: 1, wrapped: false, probeAt: now + 5 + BREAKER_STEPS_MS[1] });
      now = now + 5 + BREAKER_STEPS_MS[1];
    }
    // Nobody past the cursor takes the probe for a whole step: the rotation
    // starts over from the front of the line.
    expect(b.mayResume("t", "r1", at(1), now)).toBe(false);
    b.expire(now + BREAKER_STEPS_MS[1], LEASE);
    expect(b.state("a")).toMatchObject({ cursor: undefined, wrapped: true });
    now += BREAKER_STEPS_MS[1];
    for (const n of [0, 1]) {
      expect(b.mayResume("t", `r${n}`, at(n), now)).toBe(true);
      b.failed("a", "t", `r${n}`, now + 5);
      expect(b.state("a")).toMatchObject({ step: 2, probeAt: now + 5 + BREAKER_STEPS_MS[2] });
      now = now + 5 + BREAKER_STEPS_MS[2];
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
    expect(b.mayResume("t", "p", at(0), DUE)).toBe(true);
    expect(b.nextWake(DUE, LEASE)).toBe(DUE + LEASE);
    expect(b.expire(DUE + LEASE - 1, LEASE)).toBe(false);
    expect(b.expire(DUE + LEASE, LEASE)).toBe(true);
    expect(b.anyOpen).toBe(false);

    const quiet = opened();
    // No probe can go (say the queue is paused): the quiet limit closes it.
    expect(quiet.expire(10 + BREAKER_QUIET_MS - 1, LEASE)).toBe(false);
    expect(quiet.expire(10 + BREAKER_QUIET_MS, LEASE)).toBe(true);
  });

  it("lets the next probe go at once when the probe's run is canceled", () => {
    const b = opened();
    b.mayResume("t", "p", at(0), DUE);
    b.forget("p");
    expect(b.mayResume("t", "q", at(1), DUE + 1)).toBe(true);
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

  it("gives the next probe to another run than one whose probe failed, while there is one", () => {
    // Review B1: the failed probe is back in line, oldest, before the next
    // probe; it must not take that one too.
    const b = opened();
    expect(b.mayResume("t", "r0", at(0), DUE)).toBe(true);
    b.failed("a", "t", "r0", DUE + 5);
    const next = DUE + 5 + BREAKER_STEPS_MS[1];
    const gate = b.gate(next)!;
    expect(gate.offering).toBe(true);
    expect(pass(gate, [["t", 0], ["t", 1]])).toEqual(["r1"]);
    // A waking run is turned away the same way.
    expect(b.mayResume("t", "r0", at(0), next)).toBe(false);
    expect(b.mayResume("t", "r1", at(1), next)).toBe(true);
  });

  it("lets a run that failed a probe take one again once a whole step passes with nobody else", () => {
    const b = opened();
    b.mayResume("t", "r0", at(0), DUE);
    b.failed("a", "t", "r0", DUE + 5);
    const due = DUE + 5 + BREAKER_STEPS_MS[1];
    expect(b.mayResume("t", "r0", at(0), due)).toBe(false);
    // The queue wakes when the step is over, and the run may go then.
    expect(b.nextWake(due, LEASE)).toBe(due + BREAKER_STEPS_MS[1]);
    expect(b.expire(due + BREAKER_STEPS_MS[1] - 1, LEASE)).toBe(false);
    expect(b.mayResume("t", "r0", at(0), due + BREAKER_STEPS_MS[1] - 1)).toBe(false);
    b.expire(due + BREAKER_STEPS_MS[1], LEASE);
    expect(b.mayResume("t", "r0", at(0), due + BREAKER_STEPS_MS[1])).toBe(true);
  });

  it("moves its generation on whenever a held task is let go", () => {
    const b = opened();
    const g = b.generation;
    b.failed("a", "t2", "r3", 20);
    expect(b.generation).toBe(g);
    // `t2` moves to app `b`: its items are no longer held.
    b.failed("b", "t2", "r4", 30);
    expect(b.generation).toBe(g + 1);
    b.succeeded("t");
    expect(b.generation).toBe(g + 2);
  });
});

/**
 * A queue shard around one breaker, driven as the queue drives it: the shard
 * wakes when `nextWake` says, expires, and makes an admission pass with the
 * gate, reading every held item in a shuffled lane order (each in a lane of
 * its own, so "first" is across lanes). A probe's pass takes 5 ms; a poison
 * run's fails, the healthy run's shows the app working. Failed runs go back
 * in line where they stood.
 */
function simulate(args: { poison: number; arriveEveryMs?: number; seed: number }) {
  const { poison } = args;
  let x = args.seed;
  const rand = () => ((x = (x * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  const b = new AppBreakers();
  // The opening burst: the first two poison runs fail.
  b.failed("a", "t", "r0", 0);
  expect(b.failed("a", "t", "r1", 10)).toBe("opened");
  const healthy = poison;
  const line: number[] = Array.from({ length: poison + 1 }, (_, n) => n);
  let arrivals = 0;
  let nextArrival = args.arriveEveryMs ?? Number.POSITIVE_INFINITY;
  let failing: { runId: string; at: number } | undefined;
  const probes: string[] = [];
  let now = 10;
  for (let guard = 0; guard < 10_000; guard++) {
    b.expire(now, LEASE);
    expect(b.anyOpen).toBe(true);
    const gate = b.gate(now);
    if (gate?.offering) {
      const order = [...line].sort(() => rand() - 0.5);
      const taken = pass(gate, order.map((n) => ["t", n] as [string, number]));
      expect(taken.length).toBeLessThanOrEqual(1);
      if (taken.length === 1) {
        const n = Number(taken[0]!.slice(1));
        b.admitted([{ taskId: "t", ...item(n) }], now);
        probes.push(taken[0]!);
        if (n === healthy) return { probes, at: now, state: b.state("a")! };
        failing = { runId: taken[0]!, at: now + 5 };
      }
    }
    const wake = b.nextWake(now, LEASE) ?? Number.POSITIVE_INFINITY;
    now = Math.min(wake, failing?.at ?? Number.POSITIVE_INFINITY, nextArrival);
    if (failing !== undefined && now === failing.at) {
      b.failed("a", "t", failing.runId, now);
      failing = undefined;
    }
    if (now === nextArrival) {
      // A poison run arrives behind everything in line.
      line.push(poison + 1 + arrivals++);
      nextArrival += args.arriveEveryMs!;
    }
  }
  throw new Error(`the healthy run never got a probe; probes: ${probes.join(",")}`);
}

describe("the probe rotation", () => {
  // Review round 3: a set of 16 runs whose probes failed, cleared when it
  // filled, let 17 or more failing runs ahead of a healthy one take every
  // probe forever.
  for (const poison of [2, 8, 17, 20, 50]) {
    it(`reaches a healthy run behind ${poison} failing ones within ${poison + 1} probes, a minute apart`, () => {
      for (let seed = 1; seed <= 5; seed++) {
        const { probes, at: probedAt, state } = simulate({ poison, seed });
        // Each failing run once, in line order, then the healthy one.
        expect(probes).toEqual([...Array.from({ length: poison }, (_, n) => `r${n}`), `r${poison}`]);
        // 15 s to the first probe, then no more than 60 s a step.
        expect(probedAt).toBeLessThanOrEqual(10 + BREAKER_STEPS_MS[0] + poison * (BREAKER_STEPS_MS[1] + 5));
        expect(state.wrapped).toBe(false);
      }
    });
  }

  it("reaches a healthy run while failing runs keep arriving behind it", () => {
    for (let seed = 1; seed <= 5; seed++) {
      const { probes } = simulate({ poison: 20, arriveEveryMs: 7_000, seed });
      expect(probes).toHaveLength(21);
      expect(probes.at(-1)).toBe("r20");
    }
  });
});
