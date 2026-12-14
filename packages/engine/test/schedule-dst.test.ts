/**
 * Cron schedules across daylight-saving transitions, in a zone that has them.
 *
 * Two properties hold everywhere, transitions included. The next tick is
 * always after the time it was asked about, so a schedule created, updated or
 * resumed inside a repeated hour does not fire at once for a tick before it
 * existed. And asking from any moment between two ticks gives the later one,
 * which is what makes a listing (which works the next run out from now) agree
 * with the schedule object (which works it out from its last tick).
 *
 * Beyond those, what each kind of expression does: one that fires more often
 * than hourly keeps its spacing in real time through both transitions, an
 * hourly one fires in both occurrences of a repeated hour, and a daily one
 * fires once on each transition day, at the end of the gap when its time does
 * not exist that day. An expression that lists several hours or minutes is
 * different: a listed time that does not exist is skipped and one in a
 * repeated hour fires twice (the last block).
 */
import { describe, expect, it } from "vitest";
import { nextScheduleTick } from "../src/index";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Ticks from `from` (exclusive) to `until` (inclusive), as ISO times. */
function ticks(cron: string, timezone: string, from: string, until: string): string[] {
  const spec = { cron, timezone, anchor: 0 };
  const out: string[] = [];
  let t = Date.parse(from);
  const end = Date.parse(until);
  for (;;) {
    const next = nextScheduleTick(spec, t);
    expect(next, `${cron} in ${timezone} went back from ${new Date(t).toISOString()}`).toBeGreaterThan(t);
    if (next > end) return out;
    out.push(new Date(next).toISOString().slice(0, 16) + "Z");
    t = next;
  }
}

/** Every five minutes from `from` to `until`, the next tick is after it and agrees with the chain. */
function agrees(cron: string, timezone: string, from: string, until: string): void {
  const spec = { cron, timezone, anchor: 0 };
  let chain = nextScheduleTick(spec, Date.parse(from));
  for (let t = Date.parse(from); t <= Date.parse(until); t += 5 * MIN) {
    while (chain <= t) chain = nextScheduleTick(spec, chain);
    expect(nextScheduleTick(spec, t), `from ${new Date(t).toISOString()}`).toBe(chain);
    // And a second inside the minute, where a library can still slip.
    expect(nextScheduleTick(spec, t + 1_000)).toBeGreaterThan(t + 1_000);
  }
}

// 2027: New York falls back on 7 November at 06:00Z (01:00-02:00 local twice)
// and springs forward on 14 March at 07:00Z (02:00-03:00 local missing).
// London falls back on 31 October at 01:00Z and springs forward on 28 March
// at 01:00Z.
const zones = [
  {
    zone: "America/New_York",
    fallBack: { from: "2027-11-07T04:00:00Z", until: "2027-11-07T08:00:00Z", repeated: "2027-11-07T06:05:00Z" },
    springForward: { from: "2027-03-14T05:00:00Z", until: "2027-03-14T09:00:00Z" },
    gapTime: "30 2 * * *",
    gapRun: "2027-03-14T07:00Z",
    repeatedDaily: "30 1 * * *",
  },
  {
    zone: "Europe/London",
    fallBack: { from: "2027-10-30T23:00:00Z", until: "2027-10-31T03:00:00Z", repeated: "2027-10-31T01:05:00Z" },
    springForward: { from: "2027-03-27T23:00:00Z", until: "2027-03-28T03:00:00Z" },
    gapTime: "30 1 * * *",
    gapRun: "2027-03-28T01:00Z",
    repeatedDaily: "30 1 * * *",
  },
];

describe.each(zones)("cron in $zone", (z) => {
  it("never answers with a time at or before the time asked about, inside the repeated hour", () => {
    for (const cron of ["*/15 * * * *", "0 * * * *", z.repeatedDaily]) {
      const at = Date.parse(z.fallBack.repeated);
      for (let t = at - HOUR; t <= at + HOUR; t += MIN) {
        expect(nextScheduleTick({ cron, timezone: z.zone, anchor: 0 }, t), `${cron} from ${new Date(t).toISOString()}`).toBeGreaterThan(t);
      }
    }
  });

  it("a sub-hourly cron keeps its spacing through the repeated hour, and agrees with the listing", () => {
    const got = ticks("*/15 * * * *", z.zone, z.fallBack.from, z.fallBack.until);
    // Four real hours at a quarter hour each: none skipped, none doubled.
    expect(got).toHaveLength(16);
    const ms = got.map((t) => Date.parse(t));
    expect(ms.slice(1).map((t, i) => t - ms[i]!)).toEqual(Array(15).fill(15 * MIN));
    agrees("*/15 * * * *", z.zone, z.fallBack.from, z.fallBack.until);
  });

  it("an hourly cron fires in both occurrences of the repeated hour", () => {
    const got = ticks("0 * * * *", z.zone, z.fallBack.from, z.fallBack.until);
    expect(got).toHaveLength(4);
    const ms = got.map((t) => Date.parse(t));
    expect(ms.slice(1).map((t, i) => t - ms[i]!)).toEqual([HOUR, HOUR, HOUR]);
    agrees("0 * * * *", z.zone, z.fallBack.from, z.fallBack.until);
  });

  it("a daily cron in the repeated hour fires once that day", () => {
    const from = Date.parse(z.fallBack.from) - 12 * HOUR;
    const got = ticks(z.repeatedDaily, z.zone, new Date(from).toISOString(), new Date(from + 48 * HOUR).toISOString());
    expect(got).toHaveLength(2);
    expect(Date.parse(got[1]!) - Date.parse(got[0]!)).toBe(25 * HOUR);
    agrees(z.repeatedDaily, z.zone, new Date(from).toISOString(), new Date(from + 48 * HOUR).toISOString());
  });

  it("a sub-hourly cron keeps its spacing over the missing hour, and agrees with the listing", () => {
    const got = ticks("*/15 * * * *", z.zone, z.springForward.from, z.springForward.until);
    expect(got).toHaveLength(16);
    const ms = got.map((t) => Date.parse(t));
    expect(ms.slice(1).map((t, i) => t - ms[i]!)).toEqual(Array(15).fill(15 * MIN));
    agrees("*/15 * * * *", z.zone, z.springForward.from, z.springForward.until);
  });

  it("an hourly cron fires every real hour over the missing hour", () => {
    const got = ticks("0 * * * *", z.zone, z.springForward.from, z.springForward.until);
    expect(got).toHaveLength(4);
    agrees("0 * * * *", z.zone, z.springForward.from, z.springForward.until);
  });

  it("a daily cron whose time does not exist that day fires at the end of the gap, and the listing says so", () => {
    const from = Date.parse(z.springForward.from) - 12 * HOUR;
    const until = new Date(from + 48 * HOUR).toISOString();
    const got = ticks(z.gapTime, z.zone, new Date(from).toISOString(), until);
    expect(got).toContain(z.gapRun);
    expect(got).toHaveLength(2);
    agrees(z.gapTime, z.zone, new Date(from).toISOString(), until);
  });
});

// An expression that lists several hours or minutes does not get the
// one-time-of-day rule above: croner moves a missing time to the end of the gap
// only when the expression names a single time. These pin what a listing does
// instead, which the schedules page documents.
describe("cron listing several times in America/New_York", () => {
  const zone = "America/New_York";

  it("skips a listed time that does not exist on the spring-forward day", () => {
    // 02:00 local does not exist on 14 March 2027; 14:00 local is 18:00Z.
    expect(ticks("0 2,14 * * *", zone, "2027-03-13T12:00:00Z", "2027-03-15T12:00:00Z")).toEqual([
      "2027-03-13T19:00Z",
      "2027-03-14T18:00Z",
      "2027-03-15T06:00Z",
    ]);
    // Listed minutes in the missing hour are all skipped, so the day has none.
    expect(ticks("0,30 2 * * *", zone, "2027-03-13T12:00:00Z", "2027-03-15T12:00:00Z")).toEqual([
      "2027-03-15T06:00Z",
      "2027-03-15T06:30Z",
    ]);
    // A single time is moved to the end of the gap instead.
    expect(ticks("0 2 * * *", zone, "2027-03-13T12:00:00Z", "2027-03-15T12:00:00Z")).toEqual([
      "2027-03-14T07:00Z",
      "2027-03-15T06:00Z",
    ]);
  });

  it("fires a listed time in the repeated hour in both occurrences on the fall-back day", () => {
    // 01:00 local happens at 05:00Z (EDT) and again at 06:00Z (EST).
    expect(ticks("0 1,13 * * *", zone, "2027-11-06T12:00:00Z", "2027-11-08T12:00:00Z")).toEqual([
      "2027-11-06T17:00Z",
      "2027-11-07T05:00Z",
      "2027-11-07T06:00Z",
      "2027-11-07T18:00Z",
      "2027-11-08T06:00Z",
    ]);
    expect(ticks("0,30 1 * * *", zone, "2027-11-06T12:00:00Z", "2027-11-08T12:00:00Z")).toEqual([
      "2027-11-07T05:00Z",
      "2027-11-07T05:30Z",
      "2027-11-07T06:00Z",
      "2027-11-07T06:30Z",
      "2027-11-08T06:00Z",
      "2027-11-08T06:30Z",
    ]);
    // A single time fires once, the first time.
    expect(ticks("0 1 * * *", zone, "2027-11-06T12:00:00Z", "2027-11-08T12:00:00Z")).toEqual([
      "2027-11-07T05:00Z",
      "2027-11-08T06:00Z",
    ]);
  });
});
