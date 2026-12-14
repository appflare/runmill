/** Worker for the row-count benchmarks. Not part of the engine. */
import { defineRunmill } from "../src/do/index";
import type { TaskRegistry } from "../src/index";

export const registry: TaskRegistry = {
  noop: { id: "noop", run: async () => 1 },
};

export const BenchRunmill = defineRunmill(registry, {
  binding: "RUNMILL",
  queues: {
    // One slot, so a backlog of due items stays due and every dispatch has
    // to look at it.
    narrow: { concurrency: 1 },
    // One slot per lane, many lanes.
    lanes: { concurrency: 1 },
    // A rate limit with no budget left, for the passed-over-items path.
    rated: { concurrency: 100, rateLimit: { max: 1, per: 3_600_000 } },
  },
});

export default { fetch: () => new Response("bench") };
