/**
 * The app's side of a `once` step's start: how `commitStart` reads the
 * engine's answer, and a connected runner handed the same pass twice.
 */
import { describe, expect, it } from "vitest";
import { EngineError, type MemoEntry, type PassBegin, type PoolMessage } from "@runmill/engine";
import type { AppConfig } from "../src/app";
import { passLinks } from "../src/serve/host";
import { connect, type RunnerSocket } from "../src/runner";
import { task } from "../src/index";

const begin = { runId: "run_01links", pass: 1, ticket: "t" } as PassBegin;
const entry: MemoEntry = {
  key: "step/charge#0",
  id: "charge",
  kind: "step",
  seq: 0,
  status: "pending",
  attempts: 1,
  startedAt: 1,
  startId: "s",
  createdAt: 1,
};

function commitWith(status: number, answer: () => Response = () => Response.json({ error: `answered ${status}` }, { status })) {
  const app: AppConfig = {
    url: "https://engine.test/admin/runmill",
    app: "links",
    vars: {},
    fetch: async () => answer(),
  };
  return passLinks(app, begin, 0).host.commitStart!(entry);
}

describe("commitStart", () => {
  it("resolves on 200", async () => {
    await expect(commitWith(200)).resolves.toBeUndefined();
  });

  it.each([400, 401, 403, 404, 410])("throws an EngineError on a permanent %i, which fails the run", async (status) => {
    const err = await commitWith(status).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as Error).message).toContain(`/starts failed (${status}): answered ${status}`);
  });

  it.each([409, 408, 421, 425, 429, 500, 503])("throws a plain Error on %i, which ends the pass", async (status) => {
    const err = await commitWith(status).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(EngineError);
  });

  it.each([401, 403, 404])("ends the pass on a %i that is not the engine's JSON (a WAF, Access, a proxy)", async (status) => {
    const err = await commitWith(status, () => new Response("<html>blocked</html>", { status })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(EngineError);
  });
});

describe("a connected runner", () => {
  it("ignores an assign for a pass it is already running", async () => {
    const opened: string[] = [];
    let control!: (data: string) => void;
    const socket = async (url: string): Promise<RunnerSocket> => {
      if (url.includes("/api/connect")) {
        return {
          send: (data) => {
            if ((JSON.parse(data) as { t: string }).t === "register") {
              queueMicrotask(() => control(JSON.stringify({ t: "registered", instance: "links" } satisfies PoolMessage)));
            }
          },
          close: () => {},
          onMessage: (h) => (control = h),
          onClose: () => {},
        };
      }
      // An executor socket that never begins: the pass stays running.
      opened.push(url);
      return { send: () => {}, close: () => {}, onMessage: () => {}, onClose: () => {} };
    };
    const runner = connect({
      tasks: { t: task({ id: "links-task", run: async () => "ok" }) },
      app: "links",
      url: "https://engine.test/admin/runmill",
      apiKey: "k",
      fetch: async (url: string) =>
        url.endsWith("/api/tokens") ? Response.json({ token: "tok" }) : Response.json({ registered: true }),
      socket,
      capacity: 4,
    });
    try {
      await runner.ready();
      const assign = (pass: number): string =>
        JSON.stringify({ t: "assign", runId: "run_01dup", pass, ticket: `t${pass}`, taskId: "links-task", env: "e" } satisfies PoolMessage);
      control(assign(1));
      control(assign(1));
      control(assign(2));
      await new Promise((r) => setTimeout(r, 10));
      expect(opened.map((u) => new URL(u).searchParams.get("pass"))).toEqual(["1", "2"]);
      expect(runner.inFlight).toBe(2);
    } finally {
      await runner.close();
    }
  });
});
