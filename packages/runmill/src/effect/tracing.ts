/**
 * The spans Runmill's Effect operations make: one per pass, step call,
 * step attempt, wait and trigger, through whatever `Tracer` the fiber has.
 * With only Effect's built-in tracer, which exports nothing, none are made.
 */
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Tracer from "effect/Tracer";

/** Options of `span`. */
export interface SpanOptions<A, E> {
  readonly kind?: Tracer.SpanKind | undefined;
  /** Attributes known only once the effect ends, set just before the span does. */
  readonly end?: ((exit: Exit.Exit<A, E>) => Record<string, unknown> | undefined) | undefined;
}

/**
 * `effect` in a span named `name`, the parent of the spans made inside it,
 * when the fiber's tracer is one the app provided; `effect` as it is
 * otherwise, at the cost of one reference lookup.
 */
export const span = <A, E, R>(
  name: string,
  attributes: Record<string, unknown>,
  effect: Effect.Effect<A, E, R>,
  options: SpanOptions<A, E> = {}
): Effect.Effect<A, E, R> =>
  Effect.withFiber((fiber) => {
    if (fiber.getRef(Tracer.Tracer) === Tracer.nativeTracer) return effect;
    return Effect.useSpan(name, { attributes, kind: options.kind }, (s) => {
      const end = options.end;
      const traced =
        end === undefined
          ? effect
          : Effect.onExit(effect, (exit) =>
              Effect.sync(() => {
                const more = end(exit);
                if (more !== undefined) for (const key in more) s.attribute(key, more[key]);
              })
            );
      return Effect.withParentSpan(traced, s) as Effect.Effect<A, E, R>;
    });
  });

/** Attributes without the keys whose value is undefined. */
export const defined = (attributes: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const key in attributes) if (attributes[key] !== undefined) out[key] = attributes[key];
  return out;
};
