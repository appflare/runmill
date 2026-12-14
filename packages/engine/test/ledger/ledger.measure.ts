/**
 * Measures the cost ledger and prints it as JSON after `LEDGER_MARKER`, for
 * the CLI (`cli.ts`) to write out. Run through the CLI, not on its own.
 */
import { env } from "cloudflare:test";
import { afterAll, beforeAll, it } from "vitest";
import { setRunRowCheck } from "../../src/index";
import { ledgerNs, measureLedger } from "./ledger";
import { LEDGER_MARKER } from "./report";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    LEDGER_ONLY: string;
  }
}

// The run record check reads the record again on every use; a deployment does not.
beforeAll(() => setRunRowCheck(false));
afterAll(() => setRunRowCheck(true));

it("measures the cost ledger", async () => {
  const only = env.LEDGER_ONLY.split(",").map((s) => s.trim()).filter(Boolean);
  const ledger = await measureLedger(ledgerNs(env), { only: only.length ? (name) => only.includes(name) : undefined });
  console.log(LEDGER_MARKER + JSON.stringify(ledger));
});
