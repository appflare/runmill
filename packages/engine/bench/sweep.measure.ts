/**
 * How long the alert hub's watchdog takes to clear a backlog of overdue
 * schedule leases, the shape a hub outage or a mass alarm loss leaves behind.
 *
 * `BENCH_SWEEP` real schedules (default 500) are created, then every row of
 * the hub's registry is made overdue at once and the hub's alarm is run. The
 * clock is wall time spent sweeping plus the time the hub sat waiting for its
 * next sweep, which this skips with `advanceClock` and adds back, so the total
 * is what the same backlog would take in production with these kick
 * latencies. A kick here is a local Durable Object call; on Cloudflare a call
 * to another object costs a few milliseconds more, which the parallel sweep
 * hides and the serial one adds per row.
 */
import { describe, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { alertDOName, scheduleDOName } from "../src/index";
import { sleep, stub } from "./lib";

const count = () => Number((env as unknown as { BENCH_SWEEP?: string }).BENCH_SWEEP ?? "500");

describe("watchdog backlog", () => {
  it("clears every overdue lease", async () => {
    const n = count();
    const e = `bench-sweep-${Date.now()}`;
    const hubName = alertDOName(e);
    for (let i = 0; i < n; i += 10) {
      await Promise.all(
        Array.from({ length: Math.min(10, n - i) }, (_, j) =>
          stub(scheduleDOName(e, `s${i + j}`)).configureSchedule({
            env: e,
            key: `s${i + j}`,
            taskId: "noop",
            queue: "noop",
            everyMs: 3_600_000,
            active: true,
          })
        )
      );
    }
    const hubNow = () =>
      runInDurableObject(stub(hubName), async (_i, state) => {
        const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'clock_offset'`).toArray()[0];
        return Date.now() + Number(row?.value ?? 0);
      });
    const status = () =>
      runInDurableObject(stub(hubName), async (_i, state) => {
        const row = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'clock_offset'`).toArray()[0];
        const now = Date.now() + Number(row?.value ?? 0);
        const overdue = Number(
          state.storage.sql.exec(`SELECT COUNT(*) AS n FROM schedule_registry WHERE due_at <= ?`, now).one().n
        );
        const sweepAt = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'sweep_at'`).toArray()[0];
        return { now, overdue, sweepAt: sweepAt === undefined ? undefined : Number(sweepAt.value) };
      });
    // Everything overdue, and a sweep due now.
    const now = await hubNow();
    await runInDurableObject(stub(hubName), async (_i, state) => {
      state.storage.sql.exec(`UPDATE schedule_registry SET due_at = ?`, now - 1);
      state.storage.sql.exec(`UPDATE _rm_meta SET value = ? WHERE key = 'sweep_at'`, String(now - 1));
    });
    const start = Date.now();
    let waited = 0;
    let sweeps = 0;
    await stub(hubName).advanceClock(0);
    sweeps++;
    for (;;) {
      const s = await status();
      if (s.overdue === 0) break;
      if (s.sweepAt !== undefined && s.sweepAt > s.now + 1_000) {
        // The hub is waiting for its next sweep: skip the wait, and count it.
        const gap = s.sweepAt - s.now;
        waited += gap;
        await stub(hubName).advanceClock(gap);
        sweeps++;
        continue;
      }
      await sleep(20);
    }
    const wall = Date.now() - start;
    const total = wall + waited;
    console.log(
      `${n} overdue leases: cleared in ${(total / 1000).toFixed(1)} s ` +
        `(${(wall / 1000).toFixed(1)} s sweeping, ${(waited / 1000).toFixed(0)} s waiting for the next sweep, ` +
        `${sweeps} sweep(s) started by hand); 100,000 at this rate: ${((total / n) * 100_000 / 60_000).toFixed(1)} min`
    );
  });
});
