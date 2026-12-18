/**
 * Type only: what the typed HTTP client sends for an Effect task's payload
 * and gets back as its output. Nothing here imports Effect, so the client's
 * types stay free of it.
 */

/** A JSON value. */
export type Json = string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json };

/**
 * What the client sends and gets back for a value of type `T` whose schema
 * encodes to `Encoded`. Without a schema (`Encoded` is `never`) the value
 * goes through SuperJSON as it is, so the client takes `T`. With one, the
 * run stores `Schema.toCodecJson`'s form, so the client takes `JsonForm`
 * of the schema's `Encoded` side.
 */
export type ClientForm<T, Encoded> = [Encoded] extends [never] ? T : JsonForm<Encoded>;

/**
 * The JSON form of a schema's `Encoded` type, as far as types can tell it.
 * Primitives, arrays and plain objects keep their shape. Anything else (a
 * `DateTime`, an `Option`, a `Date`, a `bigint`: what a declared schema
 * such as `Schema.DateTimeUtc` or `Schema.Option` encodes to) has a JSON
 * form only its schema knows at run time (Effect types `toCodecJson`'s
 * encoded side as `Json` for the same reason), so it becomes `Json`. That
 * takes the JSON form, an ISO string or `{ _tag: "Some", value }`, and
 * refuses the value itself, which would fail the trigger.
 */
export type JsonForm<T> = 0 extends 1 & T
  ? T
  : unknown extends T
    ? T
    : T extends string | number | boolean | null | undefined
      ? T
      : T extends ReadonlyArray<unknown>
        ? { [K in keyof T]: JsonForm<T[K]> }
        : T extends object
          ? IsPlain<T> extends true
            ? { [K in keyof T]: JsonForm<T[K]> }
            : Json
          : Json;

/** An object with no methods and no symbol keys: one JSON keeps as it is. */
type IsPlain<T> = [Extract<keyof T, symbol>] extends [never]
  ? [{ [K in keyof T]-?: T[K] extends (...args: never) => unknown ? K : never }[keyof T]] extends [never]
    ? true
    : false
  : false;
