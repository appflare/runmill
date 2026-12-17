/**
 * The stack: one async Worker, whose `main` module exports the Runmill class.
 * `alchemy dev` runs it on http://localhost:1337 with no Cloudflare account.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as RunmillAlchemy from "runmill/alchemy";

export default Alchemy.Stack(
  "RunmillAsyncExample",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const jobs = yield* Cloudflare.Worker("Jobs", {
      main: "./src/worker.ts",
      // The newest date the local runtime of alchemy 2.0.0-beta.87 accepts.
      compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
      env: { ...(yield* RunmillAlchemy.env()) },
    });
    return { url: jobs.url };
  }),
);
