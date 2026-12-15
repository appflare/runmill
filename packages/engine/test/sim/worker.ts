/**
 * Worker for the load simulation (`vitest.sim.config.ts`): one engine with
 * production defaults, every object counted by the meter, a no-op task, and
 * two queues shaped like the deployed A/B's: `flat`, one shard with 200
 * slots, and `shard8`, eight shards of 200.
 *
 * It lives apart from the engine suite's worker so that `cli.ts compare` can
 * copy it into an older checkout and drive both engines with the same tasks.
 */
import { defineRunmill } from "../../src/do/index";
import type { TaskRegistry } from "../../src/index";
import { metered } from "../meter";

const tasks: TaskRegistry = {
  "sim-noop": { id: "sim-noop", run: async () => 1 },
};

/** The queues, as in `packages/runmill/bench/ab/app/tasks.ts` (plus `flat100` for 24-generation local scale). */
export const SIM_QUEUES = {
  flat: { concurrency: 200 },
  flat100: { concurrency: 100 },
  shard8: { concurrency: 200, shards: 8 },
} as const;

export const SimRunmill = metered(defineRunmill(tasks, { binding: "RUNMILL_SIM", queues: SIM_QUEUES }));

export default {
  fetch: () => new Response("runmill load simulation"),
};
