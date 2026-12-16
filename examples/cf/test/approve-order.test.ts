/**
 * `runmill/test` under `@cloudflare/vitest-plugin`, which reads
 * cloudflare.config.ts (`config: true`) and runs the tests in the Workers
 * runtime. Nothing binds the Runmill class: `createTestEngine` finds it
 * through the Worker's exports. The test imports only the task module, not
 * the entry or `runmill/worker`, so `runmill/test` must read those exports
 * itself.
 */
import { expect, it } from "vitest";
import { createTestEngine } from "runmill/test";
import { approveOrder } from "../src/tasks.ts";

it("retries the stock step, sleeps, and finishes once the order is approved", async () => {
  const engine = await createTestEngine();
  const run = await engine.trigger(approveOrder, { orderId: "t1" });

  await engine.settle();
  expect(run.step("reserve-stock").attempts).toBe(2);
  expect(run.status).toBe("waiting"); // on wait.for("2 seconds")

  await engine.advance("2 seconds");
  await engine.settle();
  expect(run.status).toBe("waiting"); // on the approval token

  await engine.completeWaitpoint("approve-t1", { approved: true });
  await engine.settle();
  expect(run.status).toBe("completed");
  expect(await run.result()).toEqual({ orderId: "t1", attempts: 2, approved: true });
});
