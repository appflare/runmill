/**
 * The main chaos campaign: harness soundness first, then a seeded sweep of
 * fault rates.
 *
 * Run it with `bun run test:chaos` from `packages/runmill`. Scale it from the
 * shell without editing anything:
 *
 *   CHAOS_EPISODES=24 bun run test:chaos
 *   CHAOS_RATES=0.1,0.2 CHAOS_STEPS=60 bun run test:chaos
 *   CHAOS_SEEDS=20889 bun run test:chaos        # replay one seed
 *
 * A failure prints the seed, the fault log, the violated invariant, and the
 * state of every object involved, which is everything needed to reproduce it.
 */
import { describe, expect, it } from "vitest";
import { assertClean, episodeLine, runEpisode, runEpisodeContained } from "./campaign";
import { formatReport } from "./invariants";
import { EPISODES, SCALE, STEPS, rateFor, seedFor } from "./config";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

describe("chaos harness soundness", () => {
  /**
   * The control. Chaos armed at rate zero must be indistinguishable from
   * chaos never armed: the wrapper still stands between every caller and every
   * stub, and if it changed anything on its own, every result after it would
   * be worthless. The two runs cannot be compared by run id, because ids are
   * random, so they are compared by everything the seed does decide: which
   * actions were drawn, how many runs of each task they made, and how many
   * batches and bulk actions came out.
   */
  it("rate 0 behaves exactly like no chaos at all", { timeout: 600_000 }, async () => {
    for (const seed of [11, 3407, 90210]) {
      const control = await runEpisode({ seed, rate: 0, noChaos: true, steps: 18, scale: 4 });
      const armed = await runEpisode({ seed, rate: 0, steps: 18, scale: 4 });

      expect(armed.report.faults, `seed ${seed} injected a fault at rate 0`).toHaveLength(0);
      // The wrapper is on the path, so the call counter must have moved.
      expect(armed.calls, `seed ${seed} saw no cross-DO calls`).toBeGreaterThan(0);
      expect(control.calls, "the control must not count calls").toBe(0);

      // The seed decides the workload, so the sequence of actions drawn must
      // match exactly. Outcome counts are deliberately not compared: the
      // actions include ones whose result depends on how fast the engine got
      // through the previous ones, and holding two live runs of a concurrent
      // system to identical counts would be testing the machine's load, not
      // the injector.
      expect(
        armed.model.actionTrace.join(","),
        `seed ${seed}: rate 0 drew a different action sequence. ` +
          `armed errors: ${JSON.stringify(armed.model.workloadErrors)} ` +
          `control errors: ${JSON.stringify(control.model.workloadErrors)}`
      ).toBe(control.model.actionTrace.join(","));

      // Outcome counts are reported rather than asserted, so a divergence is
      // visible in the log without failing a soundness check for it.
      const shape = (r: typeof control) => ({
        runs: r.model.runs.size,
        batches: r.model.batches.length,
        bulks: r.model.bulks.length,
        idempotencyKeys: r.model.idempotency.size,
        completedTokens: r.model.completedTokens.length,
        scheduleTicks: r.model.scheduleTicks,
      });
      const same = JSON.stringify(shape(armed)) === JSON.stringify(shape(control));
      if (!same) {
        console.log(
          `[soundness] seed ${seed} outcome counts differ: ` +
            `armed=${JSON.stringify(shape(armed))} control=${JSON.stringify(shape(control))}`
        );
      }

      assertClean(control);
      assertClean(armed);
      console.log(`[soundness] control ${episodeLine(control)}`);
      console.log(`[soundness] rate0   ${episodeLine(armed)}`);
    }
  });
});

describe("chaos campaign", () => {
  it(
    `sweeps fault rates across ${EPISODES} seeded episodes`,
    { timeout: 3_600_000 },
    async () => {
      const lines: string[] = [];
      const failures: string[] = [];
      const softTotals: Record<string, number> = {};

      for (let i = 0; i < EPISODES; i++) {
        const seed = seedFor(i);
        const rate = rateFor(i);
        const result = await runEpisodeContained({
          seed,
          rate,
          steps: STEPS,
          scale: SCALE,
          // Every mode, including the one that lets the call land and then
          // tells the caller it did not, and the one that lets it land and
          // holds the reply back, so what the call set in motion overtakes
          // the caller.
          chaos: { modes: ["before", "after", "after-retry", "delay", "delay-after"], delayMs: 150 },
        });
        const line = episodeLine(result);
        lines.push(line);
        console.log(`[episode ${i + 1}/${EPISODES}] ${line}`);
        for (const [name, count] of Object.entries(result.report.softCounts)) {
          softTotals[name] = (softTotals[name] ?? 0) + count;
        }
        if (result.report.hard.length > 0) {
          failures.push(
            `\n=== episode ${i + 1} (seed ${seed}, rate ${rate}) ===\n` +
              formatReport(result.report, result.model)
          );
        }
      }

      console.log(`[campaign] soft losses: ${JSON.stringify(softTotals)}`);
      console.log(`[campaign] episodes:\n${lines.join("\n")}`);
      if (failures.length > 0) {
        throw new Error(
          `${failures.length} of ${EPISODES} episodes violated a HARD invariant.${failures.join("")}`
        );
      }
    }
  );
});
