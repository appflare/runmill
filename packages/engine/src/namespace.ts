import { unwrapBinding } from "./replay/outside";

/**
 * Where a Runmill class finds its own Durable Object namespace, shared by
 * the engine and the SDK so both agree on the order and the error.
 *
 * `env[binding]` comes first, which is every Wrangler setup. Otherwise the
 * Worker's own exports (`ctx.exports`) under `className`, which is how a `cf`
 * project reaches a class it declares in `worker.exports` and binds nothing
 * to. A named binding to the Worker itself would reach the deployed
 * namespace even from a Preview.
 */

export interface NamespaceSource {
  binding: string;
  /**
   * The export to fall back to. Undefined when the caller named a binding
   * without a class: then the default class may be another Runmill's, so
   * there is no fallback.
   */
  className: string | undefined;
}

const isNamespace = (value: unknown): value is DurableObjectNamespace =>
  typeof (value as { idFromName?: unknown } | null | undefined)?.idFromName === "function";

/**
 * The namespace, or undefined. An export that is a class without storage (no
 * namespace declared for it) is a `DurableObjectClass`, not a namespace, and
 * does not count.
 */
export function findRunmillNamespace(
  env: Record<string, unknown> | undefined,
  exports: Record<string, unknown> | undefined,
  source: NamespaceSource
): DurableObjectNamespace | undefined {
  // Runmill's own calls to the engine are never work outside the engine: a
  // task body's `env` hands its bindings out watched (see `watchEnv`), and
  // the namespace found through it is the one it stands for.
  const bound = unwrapBinding(env?.[source.binding]);
  if (bound) return bound as DurableObjectNamespace;
  if (source.className === undefined) return undefined;
  const own = exports?.[source.className];
  return isNamespace(own) ? own : undefined;
}

/** What to say when {@link findRunmillNamespace} finds nothing. */
export function missingNamespaceMessage(source: NamespaceSource): string {
  const wrangler =
    `under Wrangler, bind the class as ${source.binding} (a durable_objects binding, and a ` +
    `migration that creates the class)`;
  if (source.className === undefined) {
    return (
      `missing DO namespace: env has no "${source.binding}" binding. Under cf, pass className, ` +
      `the name the Worker's entry exports this Runmill class under, so it is reached through ` +
      `ctx.exports: a binding name alone does not fall back to the default "Runmill" export, ` +
      `which may be another Runmill class; ${wrangler}`
    );
  }
  return (
    `missing DO namespace: env has no "${source.binding}" binding and ctx.exports has no ` +
    `"${source.className}" namespace. Under cf, declare the class in cloudflare.config.ts's ` +
    `worker.exports through runmill/cf (exports: { ...jobs.exports }), export it as ` +
    `${source.className} from the Worker's entry, and use a compatibility date of 2025-11-17 or ` +
    `later (or the enable_ctx_exports flag); ${wrangler}`
  );
}
