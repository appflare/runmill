/**
 * The cost ledger's engine (see `ledger.ts`): production defaults, every
 * object counted by `metered`, in a namespace of its own. Its tasks keep the
 * names and bodies of the write meter's (`fixtures/worker.ts`), so the
 * scenarios in `meter-scenarios.ts` run on it unchanged, and add the ones the
 * ledger alone uses.
 *
 * It lives apart from the engine suite's worker so that `compare.ts` can copy
 * the ledger, this file included, into an older checkout and measure it with
 * the same tasks.
 */
import { defineRunmill } from "../../src/do/index";
import type { TaskContext, TaskRegistry } from "../../src/index";
import { metered, meterMark } from "../meter";

const tasks: TaskRegistry = {
  "meter-trivial": {
    id: "meter-trivial",
    run: async () => {
      meterMark("finish");
      return 1;
    },
  },
  "meter-steps": {
    id: "meter-steps",
    run: async (payload: { n: number; once?: boolean }, { step }: TaskContext) => {
      let sum = 0;
      for (let i = 1; i <= payload.n; i++) {
        meterMark(`step ${i}`);
        const once = payload.once === true;
        sum += await step.do(`s${i}`, once ? { once } : {}, () => {
          meterMark(`step ${i} done`);
          return i;
        });
      }
      meterMark("finish");
      return sum;
    },
  },
  "meter-token": {
    id: "meter-token",
    run: async (payload: { token: string }, { wait }: TaskContext) => {
      meterMark("park");
      const value = await wait.forToken<{ ok: boolean }>({ id: payload.token });
      meterMark("finish");
      return value;
    },
  },
  "meter-parent": {
    id: "meter-parent",
    run: async (_p: null, ctx: TaskContext) => {
      meterMark("park");
      const child = await ctx.triggerAndWait("meter-trivial", null);
      meterMark("finish");
      return child.ok;
    },
  },
  // A parent awaiting a batch of `n` trivial children.
  "ledger-batch": {
    id: "ledger-batch",
    run: async (payload: { n: number }, ctx: TaskContext) => {
      meterMark("park");
      const result = await ctx.batchTriggerAndWait(
        Array.from({ length: payload.n }, () => ({ taskId: "meter-trivial", payload: null }))
      );
      meterMark("finish");
      return result.succeeded;
    },
  },
};

export const LedgerRunmill = metered(defineRunmill(tasks, { binding: "RUNMILL_LEDGER" }));
