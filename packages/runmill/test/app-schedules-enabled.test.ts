/**
 * A schedule an app's manifest declares honors its `enabled` predicate the
 * way `reconcileSchedules` does: against the engine's environment. One the
 * predicate refuses is stored inactive, and a later registration it allows
 * turns it active again. Covers each way an app registers: the serve route's
 * `register()`, a connected runner, and the engine fetching the manifest.
 */
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { HEADERS, scheduleDOName, type AppManifest, type ScheduleState } from "@runmill/engine";
import { refreshApp } from "../src/apps";
import { configureSdk, sdkConfig } from "../src/config";
import { connect, type RunnerSocket } from "../src/runner";
import { schedule, type ScheduleHandle } from "../src/schedule";
import { createServeHandler } from "../src/serve/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const BASE = "https://app/admin/runmill";
/** The engine's environment in these tests. Not production. */
const DO_ENV = "sdktest";
const engineFetch = (url: string, init?: RequestInit) => SELF.fetch(url, init);

const state = (key: string) =>
  (
    env.RUNMILL.get(env.RUNMILL.idFromName(scheduleDOName(DO_ENV, key))) as unknown as {
      scheduleState(): Promise<ScheduleState>;
    }
  ).scheduleState();

/** A schedule `id` whose predicate answers `allow` for the engine's environment. */
const gated = (id: string, allow: "production" | "this engine" | "always") =>
  schedule({
    id,
    every: "15m",
    ...(allow === "always"
      ? {}
      : { enabled: allow === "production" ? ({ isProduction }) => isProduction : ({ name }) => name === DO_ENV }),
    run: () => undefined,
  });

const app = (name: string, tasks: Array<ScheduleHandle<unknown>>) =>
  createServeHandler({
    tasks,
    url: BASE,
    apiKey: "rm_test_key",
    app: name,
    appUrl: `https://${name}.local/api/runmill`,
    fetch: engineFetch,
    // The app's own variables name production, as an app with no RUNMILL_ENV
    // set does. The engine's environment must decide, not this.
    env: { RUNMILL_ENV: "production" },
  });

afterEach(async () => {
  await SELF.fetch(`${BASE}/api/apps/gated-serve`, { method: "DELETE", headers: { Authorization: "Bearer rm_test_key" } });
});

describe("an app schedule with an enabled predicate", () => {
  it("is stored inactive when the predicate refuses the engine's environment", async () => {
    const key = `gated-${crypto.randomUUID().slice(0, 6)}`;
    await app("gated-serve", [gated(key, "production")]).register();
    expect((await state(key)).active).toBe(false);
  });

  it("turns active when a later registration allows it, and inactive again when it refuses", async () => {
    const key = `gated-${crypto.randomUUID().slice(0, 6)}`;
    await app("gated-serve", [gated(key, "production")]).register();
    expect((await state(key)).active).toBe(false);
    await app("gated-serve", [gated(key, "this engine")]).register();
    expect((await state(key)).active).toBe(true);
    await app("gated-serve", [gated(key, "production")]).register();
    expect((await state(key)).active).toBe(false);
  });

  it("stays active without a predicate, and its manifest says nothing about it", async () => {
    const key = `plain-${crypto.randomUUID().slice(0, 6)}`;
    const handler = app("gated-serve", [gated(key, "always")]);
    expect(handler.manifest().tasks[0]!.schedule).toEqual({ everyMs: 900_000 });
    await handler.register();
    expect((await state(key)).active).toBe(true);
  });

  it("is evaluated against the environment the engine names when it fetches the manifest", async () => {
    const key = `gated-${crypto.randomUUID().slice(0, 6)}`;
    const handler = app("gated-serve", [gated(key, "production")]);
    const seen: Array<string | null> = [];
    const saved = sdkConfig().appsFetch;
    configureSdk({
      appsFetch: (url, init) => {
        const req = new Request(url, init);
        seen.push(req.headers.get(HEADERS.env));
        return handler.fetch(req);
      },
    });
    try {
      expect(await refreshApp(env, "https://gated-serve.local/api/runmill")).toEqual({ changed: true });
    } finally {
      configureSdk({ appsFetch: saved });
    }
    expect(seen).toEqual([DO_ENV]);
    expect((await state(key)).active).toBe(false);

    // Without the header, the app's own environment decides: production here.
    const res = await handler.fetch(new Request("https://gated-serve.local/api/runmill"));
    expect(((await res.json()) as AppManifest).tasks[0]!.schedule?.active).toBe(true);
  });

  it("is stored inactive when a connected runner serves it", async () => {
    const key = `gated-${crypto.randomUUID().slice(0, 6)}`;
    const runner = connect({
      tasks: [gated(key, "production")],
      app: "gated-runner",
      url: BASE,
      apiKey: "rm_test_key",
      fetch: engineFetch,
      socket: selfSocket,
      env: { RUNMILL_ENV: "production" },
    });
    try {
      await runner.ready();
      expect((await state(key)).active).toBe(false);
    } finally {
      await runner.close();
      await SELF.fetch(`${BASE}/api/apps/gated-runner`, { method: "DELETE", headers: { Authorization: "Bearer rm_test_key" } });
    }
  });
});

/** A WebSocket opened through the test worker, as a runner would open one. */
async function selfSocket(url: string): Promise<RunnerSocket> {
  const res = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) {
    throw new Error(`upgrade to ${url} answered ${res.status}: ${await res.text()}`);
  }
  const ws = res.webSocket;
  ws.accept();
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (handler) => ws.addEventListener("message", (event) => handler(String(event.data))),
    onClose: (handler) => ws.addEventListener("close", () => handler()),
  };
}
