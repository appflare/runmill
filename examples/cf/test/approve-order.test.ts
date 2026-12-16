/**
 * `runmill/test` under `@cloudflare/vitest-plugin`, which reads
 * cloudflare.config.ts (`config: true`) and runs the tests in the Workers
 * runtime with the Runmill class bound as RUNMILL.
 */
import { expect, it } from "vitest";
import { createTestEngine } from "runmill/test";
import { approveOrder } from "../src/index.ts";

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
