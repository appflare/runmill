/**
 * The A/B fixture's tasks: the two flood subjects from `../../app/tasks.ts`,
 * and nothing else.
 *
 * `bench-noop` and `bench-noop-shard` keep their ids, bodies, and queues, so
 * `flood.ts` and `sustained.ts` drive this fixture unchanged. Everything that
 * would cost money while the Worker sits idle is gone: no schedule (the
 * bench's per-minute tick would bill every minute a leftover lived), no alert
 * rules or channels, no R2 spill.
 *
 * The tool copies this directory into the base checkout too, so both sides
 * run the same fixture against their own engine. It therefore uses only the
 * long-standing public surface of `runmill`.
 */
import { queue, task } from "runmill";
import type { RunmillConfig } from "runmill/worker";

export const flatQueue = queue({ name: "bench-flat", concurrency: 200 });
export const shardQueue = queue({ name: "bench-shard8", concurrency: 200, shards: 8 });

export const noop = task({
  id: "bench-noop",
  queue: flatQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { n: number }) => payload.n,
});

export const noopShard = task({
  id: "bench-noop-shard",
  queue: shardQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { n: number }) => payload.n,
});

export function abConfig(): RunmillConfig {
  return {
    tasks: [noop, noopShard],
    queues: [flatQueue, shardQueue],
    retention: { completedRuns: "14d", failedRuns: "60d" },
  };
}
