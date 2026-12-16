/**
 * The Worker-side entry: everything in `runmill` plus the Durable Object class
 * and the HTTP handler, which depend on `cloudflare:workers`. Import from
 * `runmill/worker` in the Worker that hosts the engine, and from `runmill` in
 * any other runtime, such as a Next.js app that defines and triggers tasks.
 */
import * as workers from "cloudflare:workers";
import { registerWorkerExports } from "./env";

// The Worker's own exports, where the Runmill class is found when env binds
// no namespace to it. Read off the namespace object, not imported by name:
// a runtime older than the `exports` export would refuse a named import of
// it when linking the module.
registerWorkerExports(() => (workers as unknown as { exports?: Record<string, unknown> }).exports);

export * from "./index";
export { createRunmill, type RunmillClass, type RunmillConfig } from "./runmill";
export { createRunmillHandler, type HandlerOptions } from "./handler";
export { registerApp, listApps, removeApp, refreshApp, listRunners } from "./apps";
