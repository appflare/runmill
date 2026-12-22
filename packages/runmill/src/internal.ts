/**
 * `RunmillInternal`: the HTTP API for other Workers in the account, through
 * a service binding, and for the Worker itself, through `ctx.exports`
 * (design §4.4).
 *
 * A request from a route, a custom domain or `workers.dev` runs the Worker's
 * default export. A named entrypoint runs only when a service binding or
 * `ctx.exports` names it. Which entrypoint ran is what makes a call
 * internal: the principal comes from the binding's `props`, capped by
 * `createRunmill({ auth: { internal: { role } } })`, and nothing in the
 * request (headers, query or cookies) is read for it.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { isRole, roleMeets, type Role } from "@runmill/engine";
import type { Principal } from "./auth";
import { sdkConfig } from "./config";
import { withRunmill } from "./context";
import { createInternalHandler, type RunmillRequestContext } from "./handler";

/** What a service binding to `RunmillInternal` sets in its `props`. */
export interface RunmillInternalProps {
  /** Who is calling, for the audit trail: the principal is `internal:<caller>`. Required. */
  caller?: string;
  /** The role the caller asks for, capped at `auth.internal.role`. Without it, `auth.internal.role`. */
  role?: Role;
}

/** A caller's name: printable ASCII without spaces, at most 128 characters. */
const CALLER = /^[\x21-\x7e]{1,128}$/;

/**
 * The principal a call through `RunmillInternal` is, or the 403 that says
 * why there is none: the entrypoint is off (no `auth.internal`), or the
 * binding's `props` don't name a caller or name a role that isn't one.
 */
export function internalPrincipal(props: unknown): Principal | Response {
  const setting = sdkConfig().auth?.internal;
  if (setting === undefined || setting === false) {
    return refuse(
      "RunmillInternal is off: set createRunmill({ auth: { internal: { role } } }) in the Worker that hosts Runmill " +
        "to accept calls through service bindings and ctx.exports, at most at that role"
    );
  }
  const p = (typeof props === "object" && props !== null ? props : {}) as Record<string, unknown>;
  const caller = p.caller;
  if (typeof caller !== "string" || !CALLER.test(caller)) {
    return refuse(
      "a call through RunmillInternal needs props.caller, the calling Worker's name (printable ASCII, no spaces, " +
        "at most 128 characters), set on the service binding or on ctx.exports.RunmillInternal({ props })"
    );
  }
  const asked = p.role;
  if (asked !== undefined && !isRole(asked)) {
    return refuse(`props.role must be "viewer", "operator" or "admin" (got ${JSON.stringify(asked)})`);
  }
  // The binding asks, and the target caps.
  const role: Role = asked === undefined || roleMeets(asked, setting.role) ? setting.role : asked;
  return { id: `internal:${caller}`, name: caller, role, source: "internal" };
}

const refuse = (error: string) => Response.json({ error }, { status: 403 });

// Built on the first call, after `createRunmill` and the Worker's handler
// have registered their settings, and again if the mount path changes.
let served: { basePath: string; handle: ReturnType<typeof createInternalHandler> } | undefined;

/** Answer a call through `RunmillInternal`: the HTTP API, as `props`' caller. */
export async function serveInternal(
  req: Request,
  env: unknown,
  ctx: RunmillRequestContext | undefined,
  props: unknown
): Promise<Response> {
  const principal = internalPrincipal(props);
  if (principal instanceof Response) return principal;
  const basePath = sdkConfig().basePath;
  if (served?.basePath !== basePath) served = { basePath, handle: createInternalHandler(basePath) };
  const handle = served.handle;
  const res = await withRunmill(env, ctx as { waitUntil(p: Promise<unknown>): void } | undefined, () =>
    handle(req, env, ctx, principal)
  );
  return res ?? Response.json({ error: `not found: RunmillInternal serves the API under ${basePath}` }, { status: 404 });
}

/**
 * The HTTP API for service bindings and same-Worker calls. Re-export it from
 * the Worker that hosts Runmill and turn it on in `createRunmill`:
 *
 *   export { RunmillInternal } from "runmill/worker";
 *   export const Runmill = createRunmill({ tasks, auth: { internal: { role: "operator" } } });
 *
 * A calling Worker binds to it by entrypoint name, with its own name and the
 * role it asks for in `props`; `props.role` is capped at `auth.internal.role`.
 */
export class RunmillInternal extends WorkerEntrypoint<unknown, RunmillInternalProps> {
  override fetch(request: Request): Promise<Response> {
    return serveInternal(request, this.env, this.ctx, this.ctx.props);
  }
}
