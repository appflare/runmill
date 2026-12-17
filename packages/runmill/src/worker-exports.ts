/**
 * Registers how the Worker's own exports are read, where the Runmill class is
 * found when env binds no namespace to it. Imported for its effect by
 * `runmill/worker` and `runmill/test`, both of which run only in the Workers
 * runtime; `runmill` itself never imports a `cloudflare:` module.
 *
 * Read off the namespace object, not imported by name: a runtime older than
 * the `exports` export would refuse a named import of it when linking.
 */
import * as workers from "cloudflare:workers";
import { registerWorkerExports } from "./env";

registerWorkerExports(() => (workers as unknown as { exports?: Record<string, unknown> }).exports);
