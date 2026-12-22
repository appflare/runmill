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
import { SECURITY_HEADERS } from "./security-headers";

/** What a service binding to `RunmillInternal` sets in its `props`. */
export interface RunmillInternalProps {
  /** Who is calling, for the audit trail: the principal is `internal:<caller>`. Required. */
  caller?: string;
  /** The role the caller asks for, capped at `auth.internal.role`. Without it, `auth.internal.role`. */
  role?: Role;
}

/** A caller's name: letters, digits, `.`, `_` and `-`, at most 64 characters. */
const CALLER = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The principal a call through `RunmillInternal` is, or the 403 that says
 * why there is none: the entrypoint is off (no `auth.internal`), or the
 * binding's `props` don't name a caller or name a role that isn't one.
 * Only the props' own fields count, never ones inherited from a prototype.
 */
export function internalPrincipal(props: unknown): Principal | Response {
  const setting = sdkConfig().auth?.internal;
  if (setting === undefined || setting === false) {
    return refuse(
      "RunmillInternal is off: set createRunmill({ auth: { internal: { role } } }) in the Worker that hosts Runmill " +
        "to accept calls through service bindings and ctx.exports, at most at that role"
    );
  }
  const p = typeof props === "object" && props !== null ? props : {};
  const caller = Object.hasOwn(p, "caller") ? (p as { caller?: unknown }).caller : undefined;
  if (typeof caller !== "string" || !CALLER.test(caller)) {
    return refuse(
      "a call through RunmillInternal needs props.caller, the calling Worker's name (letters, digits, '.', '_' " +
        "and '-', at most 64 characters), set on the service binding or on ctx.exports.RunmillInternal({ props })"
    );
  }
  const asked = Object.hasOwn(p, "role") ? (p as { role?: unknown }).role : undefined;
  if (asked !== undefined && !isRole(asked)) {
    return refuse(`props.role must be "viewer", "operator" or "admin" (got ${describe(asked)})`);
  }
  // The binding asks, and the target caps.
  const role: Role = asked === undefined || roleMeets(asked, setting.role) ? setting.role : asked;
  return { id: `internal:${caller}`, name: caller, role, source: "internal" };
}

/** A value for an error message, whatever it is: `JSON.stringify` throws on some and answers undefined for others. */
function describe(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (text !== undefined) return text.length > 100 ? `${text.slice(0, 100)}…` : text;
  } catch {
    // A BigInt or a cycle: named by its type below.
  }
  return typeof value;
}

const refuse = (error: string) => answer({ error }, 403);

/** A JSON answer with the headers every response under the mount carries. */
const answer = (body: unknown, status: number) => Response.json(body, { status, headers: SECURITY_HEADERS });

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
  return res ?? answer({ error: `not found: RunmillInternal serves the API under ${basePath}` }, 404);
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
