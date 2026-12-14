/**
 * Code versions and replay drift as the SDK and the HTTP API report them.
 *
 * The engine suite covers how a version is recorded per pass and when a pass
 * counts as drift; these tests cover the surfaces: the run snapshot through
 * the in-Worker `runs` API, the test engine, and the typed HTTP client, the
 * `drifted` and `version` list filters, the `run.drifted` alert text, and the
 * app deployment id an app host names itself with.
 *
 * A "deploy" here is two edits made together between passes: the version
 * metadata binding the run's Durable Object reads changes its id, and the
 * fixture task's shape flips from v1 to v2.
 */
import { env, SELF } from "cloudflare:test";
import { setTestEnvOverride, type RunId } from "@runmill/engine";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppConfig } from "../src/app";
import { formatAlertText } from "../src/alerts";
import { createClient } from "../src/client/index";
import { createTestEngine } from "../src/test";
import type * as jobs from "./fixtures/worker";
import { alertCaptures, driftShape, driftShapes } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

const client = createClient<typeof jobs>({
  url: "https://app/admin/runmill",
  apiKey: "rm_test_key",
  fetch: (input, init) => SELF.fetch(input, init),
});

/** The shape `env.CF_VERSION_METADATA` has on a deployed Worker. */
function versionMetadata(id: string, tag = "") {
  return { id, tag, timestamp: new Date(0).toISOString() };
}

async function until<T>(read: () => Promise<T>, pred: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} never converged; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

afterEach(() => {
  // The HTTP test points the shared `sdktest` objects at a fake binding; the
  // rest of the suite reads the pool's own bindings again.
  setTestEnvOverride(env.RUNMILL_ENV, undefined);
});

describe("code versions and replay drift", () => {
  it("the test engine reports the version of each pass and the drift a deploy caused", async () => {
    const metadata = versionMetadata("ver-1", "v1.0.0");
    const engine = await createTestEngine({ env: { CF_VERSION_METADATA: metadata } });
    const key = `drift-te-${crypto.randomUUID().slice(0, 8)}`;

    const run = await engine.trigger(driftShape, { key });
    await engine.settle();
    expect(run.status).toBe("waiting");
    let snap = await run.refresh();
    expect(snap?.version?.started).toEqual({ id: "ver-1", tag: "v1.0.0", source: "worker" });
    expect(snap?.drift).toBeUndefined();

    // Deploy: new version id, new code shape. The binding object is shared
    // by reference with the engine's bindings, which is what a redeploy looks
    // like from inside a Durable Object that outlives it.
    metadata.id = "ver-2";
    metadata.tag = "";
    driftShapes.set(key, "v2");
    await engine.completeWaitpoint(key, {});
    await engine.settle();
    expect(await run.result()).toBe("v2");

    snap = await run.refresh();
    // An empty tag is no tag.
    expect(snap?.version?.started?.id).toBe("ver-1");
    expect(snap?.version?.latest).toEqual({ id: "ver-2", source: "worker" });
    expect(snap?.version?.history.map((h) => [h.pass, h.version?.id])).toEqual([
      [1, "ver-1"],
      [2, "ver-2"],
    ]);
    expect(snap?.drift).toHaveLength(1);
    const [finding] = snap!.drift!;
    expect(finding!.kind).toBe("missing");
    expect(finding!.stepIds).toContain("a");
    expect(finding!.pass).toBe(2);
    expect(finding!.version?.id).toBe("ver-2");
    expect(finding!.previousVersion?.id).toBe("ver-1");
    // The new code's own step ran; drift never changes what executes.
    expect(run.step("c").output).toBe("c");
  });

  it("a run without a version binding carries no version and no drift", async () => {
    const engine = await createTestEngine();
    const key = `drift-none-${crypto.randomUUID().slice(0, 8)}`;
    const run = await engine.trigger(driftShape, { key });
    await engine.settle();
    await engine.completeWaitpoint(key, {});
    await engine.settle();
    expect(await run.result()).toBe("v1");
    const snap = await run.refresh();
    expect(snap?.version).toBeUndefined();
    expect(snap?.drift).toBeUndefined();
  });

  it("the HTTP API and typed client surface versions, drift, both list filters, and the alert", async () => {
    const metadata = versionMetadata(`ver-a-${crypto.randomUUID().slice(0, 8)}`);
    setTestEnvOverride(env.RUNMILL_ENV, {
      ...(env as unknown as Record<string, unknown>),
      CF_VERSION_METADATA: metadata,
    });
    const key = `drift-http-${crypto.randomUUID().slice(0, 8)}`;
    const { runId } = await client.trigger("drift-shape", { key });
    await until(() => client.runs.get(runId), (r) => r?.status === "waiting", "first pass");

    const first = metadata.id;
    metadata.id = `ver-b-${crypto.randomUUID().slice(0, 8)}`;
    driftShapes.set(key, "v2");
    expect(await client.waitpoints.complete(key, {})).toBe(true);

    const run = await until(
      () => client.runs.get(runId),
      (r) => r?.status === "completed",
      "second pass"
    );
    expect(run!.version?.started?.id).toBe(first);
    expect(run!.version?.latest?.id).toBe(metadata.id);
    expect(run!.drift?.map((d) => d.kind)).toEqual(["missing"]);

    // The index row lands after the run settles, so both filters poll.
    const drifted = await until(
      async () => (await client.runs.list({ drifted: true, task: "drift-shape", since: "1h" })).runs,
      (rows) => rows.some((r) => r.runId === runId),
      "drifted filter"
    );
    expect(drifted.every((r) => r.drifted === true)).toBe(true);
    const byVersion = await until(
      async () => (await client.runs.list({ codeVersion: metadata.id, since: "1h" })).runs,
      (rows) => rows.some((r) => r.runId === runId),
      "version filter"
    );
    expect(byVersion.map((r) => r.runId)).toEqual([runId]);
    expect(byVersion[0]!.codeVersion).toBe(metadata.id);
    // The first version is not the latest, so it matches nothing.
    expect((await client.runs.list({ codeVersion: first, since: "1h" })).runs).toEqual([]);

    // The raw query string, for anyone not using the typed client.
    const res = await SELF.fetch(
      `https://app/admin/runmill/api/runs?drifted=1&codeVersion=${encodeURIComponent(metadata.id)}&since=1h`,
      { headers: { Authorization: "Bearer rm_test_key" } }
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: { runId: RunId }[] };
    expect(body.runs.map((r) => r.runId)).toEqual([runId]);

    // A rule on `run.drifted` delivers once for the new finding.
    const delivered = await until(
      async () =>
        alertCaptures.filter(
          (c) => c.delivery.event.type === "run.drifted" && c.delivery.event.runId === runId
        ),
      (found) => found.length > 0,
      "run.drifted alert"
    );
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.delivery.event).toMatchObject({
      type: "run.drifted",
      taskId: "drift-shape",
      kind: "missing",
      pass: 2,
      codeVersion: metadata.id,
      previousCodeVersion: first,
    });
  });

  it("formats the run.drifted alert and its digest", () => {
    const alert = formatAlertText({
      kind: "alert",
      env: "prod",
      event: {
        type: "run.drifted",
        taskId: "checkout",
        runId: "run_1",
        kind: "missing",
        stepIds: ["charge", "$token:approve"],
        pass: 3,
        codeVersion: "ver-2",
        previousCodeVersion: "ver-1",
        at: 0,
      },
    });
    expect(alert).toBe(
      '[runmill:prod] replay drift: "checkout" no longer reaches "charge", "$token:approve" after the code changed from ver-1 to ver-2. Pass 3 of run run_1.'
    );

    const same = formatAlertText({
      kind: "alert",
      env: "prod",
      event: {
        type: "run.drifted",
        taskId: "checkout",
        runId: "run_2",
        kind: "reordered",
        stepIds: ["a", "b"],
        pass: 2,
        codeVersion: "ver-2",
        previousCodeVersion: "ver-2",
        at: 0,
      },
    });
    expect(same).toContain(
      'reaches "a", "b" in a different order on version ver-2, the only code this run had run on'
    );

    const digest = formatAlertText({
      kind: "digest",
      env: "prod",
      count: 4,
      windowMs: 3_600_000,
      event: {
        type: "run.drifted",
        taskId: "checkout",
        runId: "run_9",
        kind: "missing",
        stepIds: ["charge"],
        pass: 2,
        at: 0,
      },
    });
    expect(digest).toBe(
      '[runmill:prod] 4 more "checkout" run(s) drifted (missing) in the last 1h (latest: run run_9)'
    );
  });

  it("formats the task.missing alert and its digest", () => {
    const event = {
      type: "task.missing" as const,
      taskId: "send-receipt",
      queue: "emails",
      runId: "run_1" as RunId,
      at: 0,
    };
    expect(formatAlertText({ kind: "alert", env: "prod", event })).toBe(
      '[runmill:prod] runs of "send-receipt" on queue "emails" are parked as pending-version: ' +
        "nothing deployed serves the task. They resume when a deploy or an app serves it again."
    );
    expect(formatAlertText({ kind: "digest", env: "prod", count: 2, windowMs: 3_600_000, event })).toBe(
      '[runmill:prod] "send-receipt" went missing on 2 more queue shard(s) in the last 1h (latest: queue "emails")'
    );
  });

  it("an app host names its deployment with RUNMILL_DEPLOYMENT_ID ahead of Vercel's", () => {
    const base = { RUNMILL_URL: "https://engine.example/api/runmill" };
    expect(resolveAppConfig({ ...base })?.deploymentId).toBeUndefined();
    expect(resolveAppConfig({ ...base, VERCEL_DEPLOYMENT_ID: "dpl_v" })?.deploymentId).toBe("dpl_v");
    expect(
      resolveAppConfig({ ...base, VERCEL_DEPLOYMENT_ID: "dpl_v", RUNMILL_DEPLOYMENT_ID: "sha-abc" })
        ?.deploymentId
    ).toBe("sha-abc");
  });
});
