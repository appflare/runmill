/**
 * Type-level test for `runmill/alchemy`: Workers that use its bindings must
 * type-check against the real Alchemy types. `tsc --noEmit` (the package's
 * `typecheck` script) is the test runner; nothing here executes. The two
 * examples (examples/alchemy, examples/alchemy-async) check the plain forms;
 * this checks the options.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import * as RunmillAlchemy from "../src/alchemy";

// An async Worker, with every option: a key from state, a given signing key, a bucket.
Alchemy.Stack(
  "Types",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.Bucket("Payloads");
    const apiKey = yield* Alchemy.makeRandom("MyKey");
    yield* Cloudflare.Worker("Jobs", {
      main: "./src/worker.ts",
      env: {
        ...(yield* RunmillAlchemy.env({ apiKey, signingKey: Redacted.make("s"), bucket, environment: "staging" })),
        GREETING: "hello",
      },
    });
  })
);

// An Effect-native Worker: the engine's env beside the Worker's own, and the mount.
const runmill = RunmillAlchemy.engine({
  tasks: [],
  payloads: { spillTo: "RUNMILL_BUCKET" },
  basePath: "/api/runmill",
});
export class Api extends Cloudflare.Worker<Api>()(
  "Api",
  Effect.gen(function* () {
    return {
      main: import.meta.url,
      env: { ...(yield* runmill.env({ signingKey: true })), GREETING: "hello" },
    };
  }),
  Effect.gen(function* () {
    yield* runmill.durableObject;
    const http = yield* HttpRouter.toHttpEffect(HttpRouter.add("GET", "/", HttpServerResponse.text("ok")));
    return { fetch: http.pipe(runmill.mount) };
  })
) {}

// The variables alone, before any engine exists: no RUNMILL binding.
Effect.gen(function* () {
  const vars: RunmillAlchemy.RunmillVariables = yield* RunmillAlchemy.variables({ environment: "staging" });
  // @ts-expect-error variables() adds no Durable Object binding
  vars.RUNMILL;
});

// @ts-expect-error a signing key is `true` or a secret, not a plain string
RunmillAlchemy.env({ signingKey: "plain" });

