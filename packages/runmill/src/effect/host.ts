/**
 * Services a host adds to every pass of the Effect tasks it runs: internal,
 * for `runmill/alchemy`'s `engine()`, which gives Alchemy's
 * `WorkerEnvironment`. A module of its own, with no imports at run time, so
 * a host that loads at plan time pulls in nothing else.
 */
import type * as Context from "effect/Context";
import type { TaskHandle } from "../task";

/**
 * What a host gives each pass, from the pass's `env`. The layer or runtime
 * given to `provide` builds with it, and a service it provides itself
 * replaces the host's.
 */
export type HostServices = (env: unknown) => Context.Context<any>;

/** Each handle `provide` made, to the same handle with a host's services added. */
const hostable = new WeakMap<TaskHandle<any, any>, (host: HostServices) => TaskHandle<any, any>>();

/** Record how to remake `handle`, which `provide` made, with a host's services. */
export function registerHostable(handle: TaskHandle<any, any>, remake: (host: HostServices) => TaskHandle<any, any>): void {
  hostable.set(handle, remake);
}

/**
 * `tasks`, with every handle `provide` made giving its passes `host`'s
 * services as well, under the ones its layer or runtime provides. Other
 * handles are returned as they are.
 */
export function withHostServices(
  tasks: ReadonlyArray<TaskHandle<any, any>>,
  host: HostServices
): Array<TaskHandle<any, any>> {
  return tasks.map((t) => hostable.get(t)?.(host) ?? t);
}
