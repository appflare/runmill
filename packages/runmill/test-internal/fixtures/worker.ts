/**
 * A Worker that hosts Runmill with `RunmillInternal` turned on at
 * `operator`, for the service binding and `ctx.exports` tests.
 */
import { createRunmill, createRunmillHandler, task } from "../../src/worker";

export { RunmillInternal } from "../../src/worker";

export const greet = task({
  id: "greet",
  run: async (payload: { name: string }) => `hello ${payload.name}`,
});

export const parked = task({
  id: "parked",
  run: async (_payload: { why: string }, { wait }) => {
    await wait.for("1h");
    return "done";
  },
});

// `audit.ip` on, so the tests can see that an internal call records none.
export const Runmill = createRunmill({
  tasks: [greet, parked],
  auth: { internal: { role: "operator" }, audit: { ip: true } },
});

const api = createRunmillHandler();

type Exports = Record<string, ((opts: { props?: unknown }) => Fetcher) | undefined>;

export default {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext & { exports?: Exports }): Promise<Response> {
    const url = new URL(req.url);
    // A same-Worker call: the Worker reaches its own entrypoint through
    // ctx.exports, with props it chooses. The pool runs this module behind
    // its own entry, which exports a wrapper of each entrypoint a service
    // binding names under a prefixed name.
    if (url.pathname === "/loopback") {
      const internal = ctx.exports?.RunmillInternal ?? ctx.exports?.__VITEST_POOL_WORKERS_USER_OBJECTRunmillInternal;
      if (internal === undefined) return new Response("ctx.exports has no RunmillInternal", { status: 500 });
      const { props, path } = (await req.json()) as { props: unknown; path: string };
      return internal({ props }).fetch(`https://internal/admin/runmill${path}`);
    }
    return (await api(req, env, ctx)) ?? new Response("not found", { status: 404 });
  },
};
