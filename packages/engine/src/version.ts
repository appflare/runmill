/**
 * Which deployed code a replay pass executed on.
 *
 * Runmill does not pin a run to the code it started with: after a deploy,
 * every run continues on the new code, including runs parked mid-flight. That
 * is deliberate, and it is also why an operator needs to be able to say which
 * code each pass of a run actually ran. One concept answers that for both
 * places a task body can run:
 *
 * - A task registered in the Worker runs inside the run's Durable Object, so
 *   the version is the Worker's own, read from Cloudflare's version metadata
 *   binding. Every `wrangler deploy` and `wrangler versions upload` mints a new
 *   version id, and gradual deployments assign each Durable Object exactly one
 *   version at a time, so the binding the object sees is the code the pass
 *   ran.
 * - A task an app serves runs in the app, so the version is the app's
 *   deployment, which the app reports in the first frame of every pass. The
 *   Worker's version says nothing about that code and is not used.
 *
 * Neither source is guaranteed. A Worker without the binding, a Vitest pool,
 * and an app with no deployment id all report nothing, and the engine records
 * that as "no version information" rather than inventing one.
 */

/**
 * Binding name Runmill reads unless `versionBinding` names another.
 * `npx runmill init` adds it to the Wrangler config.
 */
export const VERSION_METADATA_BINDING = "CF_VERSION_METADATA";

export interface CodeVersion {
  /**
   * Worker version id for `worker`, the app's deployment id for `app`. Opaque:
   * compare it for equality, do not parse it.
   */
  id: string;
  /** Version tag a Worker deploy set with `--tag`. Absent when none was set. */
  tag?: string;
  /** Where the task body ran: in the Worker, or in an app over HTTP. */
  source: "worker" | "app";
  /** App that ran the pass. Only `app` versions carry it. */
  app?: string;
}

/** One point where a run's code changed between passes, oldest first. */
export interface RunVersionChange {
  /** First pass that ran on this code. */
  pass: number;
  /** When that pass began executing. */
  at: number;
  /**
   * The code from this pass on. Absent when the pass reported no version: a
   * Worker without the binding, or an app with no deployment id.
   */
  version?: CodeVersion;
}

/** What a run snapshot reports about the code its passes ran on. */
export interface RunCodeVersions {
  /** Version of the run's first pass. Absent when that pass reported none. */
  started?: CodeVersion;
  /** Version of the most recent pass. Absent when that pass reported none. */
  latest?: CodeVersion;
  /**
   * Every change, oldest first. The first entry is the first pass. A run with
   * more changes than one run keeps shows its oldest ones, after the first, as
   * a single change to no version: the code of those passes is no longer
   * known.
   */
  history: RunVersionChange[];
}

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

/**
 * The Worker version a pass in this isolate runs on, or undefined when the
 * Worker has no version metadata binding. Never throws: a missing or odd
 * binding is a Worker that has not opted in, not an error.
 *
 * Under `wrangler dev`, Wrangler emulates the binding with a fresh random id
 * each time it starts, so a restart of the dev server reads as a new version.
 * That is accurate enough: it is new code as far as a run can tell.
 */
export function workerCodeVersion(
  env: unknown,
  bindingName: string = VERSION_METADATA_BINDING
): CodeVersion | undefined {
  try {
    if (typeof env !== "object" || env === null) return undefined;
    const binding = (env as Record<string, unknown>)[bindingName];
    if (typeof binding !== "object" || binding === null) return undefined;
    const id = nonEmpty((binding as { id?: unknown }).id);
    if (id === undefined) return undefined;
    const tag = nonEmpty((binding as { tag?: unknown }).tag);
    return tag === undefined ? { id, source: "worker" } : { id, tag, source: "worker" };
  } catch {
    return undefined;
  }
}

/**
 * When the Worker version this isolate runs was uploaded, in epoch ms, from
 * the version metadata binding's `timestamp`. Undefined without the binding
 * or with a timestamp that does not parse. Unlike the id, this orders
 * versions: of two versions live at once in a gradual deployment, the one
 * uploaded later is the newer code. A rollback redeploys an older upload, so
 * it reads as older; see `retireSchedule`.
 */
export function workerVersionUploadedAt(
  env: unknown,
  bindingName: string = VERSION_METADATA_BINDING
): number | undefined {
  try {
    if (typeof env !== "object" || env === null) return undefined;
    const binding = (env as Record<string, unknown>)[bindingName];
    if (typeof binding !== "object" || binding === null) return undefined;
    const raw = nonEmpty((binding as { timestamp?: unknown }).timestamp);
    const at = raw === undefined ? NaN : Date.parse(raw);
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

/** The version an app pass reports in its first frame, if it reported one. */
export function appCodeVersion(app: string, deploymentId: string | undefined): CodeVersion | undefined {
  const id = nonEmpty(deploymentId);
  return id === undefined ? undefined : { id, source: "app", app };
}

/** True when two observations name the same code, or are both absent. */
export function sameCodeVersion(a: CodeVersion | undefined, b: CodeVersion | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.id === b.id && a.source === b.source && a.tag === b.tag && a.app === b.app;
}
