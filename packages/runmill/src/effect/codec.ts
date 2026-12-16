/**
 * How Effect values cross into what the engine stores: JSON codecs derived
 * from Effect schemas, a check that a value SuperJSON stores as itself, and
 * durations in the engine's units.
 */
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { parseDuration, type DurationInput } from "@runmill/engine";
import type { StandardSchemaV1 } from "../types/standard-schema";

/**
 * An Effect schema Runmill can store values of: one that needs no services
 * to decode or encode. Its JSON form comes from `Schema.toCodecJson`.
 */
export type AnySchema = Schema.Codec<any, any, never, never>;

/** `Schema.toCodecJson(schema)`, made once per schema. */
const codecs = new WeakMap<AnySchema, AnySchema>();
export function jsonCodec(schema: AnySchema): AnySchema {
  let codec = codecs.get(schema);
  if (!codec) {
    codec = Schema.toCodecJson(schema) as unknown as AnySchema;
    codecs.set(schema, codec);
  }
  return codec;
}

/** Encode `value` to the schema's JSON form, or return the error message. */
export function encodeJson(
  schema: AnySchema,
  value: unknown
): { ok: true; value: unknown } | { ok: false; message: string } {
  const exit = Schema.encodeUnknownExit(jsonCodec(schema))(value);
  return Exit.isSuccess(exit) ? { ok: true, value: exit.value } : { ok: false, message: causeMessage(exit.cause) };
}

/** Decode the schema's JSON form, or return the error message. */
export function decodeJson(
  schema: AnySchema,
  value: unknown
): { ok: true; value: unknown } | { ok: false; message: string } {
  const exit = Schema.decodeUnknownExit(jsonCodec(schema))(value);
  return Exit.isSuccess(exit) ? { ok: true, value: exit.value } : { ok: false, message: causeMessage(exit.cause) };
}

function causeMessage(cause: unknown): string {
  const reasons = (cause as { reasons?: ReadonlyArray<{ error?: unknown; defect?: unknown }> }).reasons ?? [];
  for (const reason of reasons) {
    const err = reason.error ?? reason.defect;
    if (err instanceof Error) return err.message;
    if (err !== undefined) return String(err);
  }
  return "the value does not match the schema";
}

/**
 * The Standard Schema a task handle validates its payload with. It decodes
 * with the schema's JSON codec, which is the check, and hands back the
 * payload in its encoded JSON form, which is what the engine stores. The
 * core SDK stores what `validate` returns through SuperJSON, which would not
 * keep an `Option` or a `Schema.Class` instance as itself; the JSON form
 * survives anything, and the task body decodes it again on every pass.
 */
export function payloadStandardSchema(schema: AnySchema): StandardSchemaV1<unknown, unknown> {
  const codec = jsonCodec(schema);
  const standard = Schema.toStandardSchemaV1(codec as Schema.Codec<unknown, unknown>) as unknown as StandardSchemaV1<
    unknown,
    unknown
  >;
  const reencode = (result: StandardSchemaV1.Result<unknown>): StandardSchemaV1.Result<unknown> => {
    if (result.issues) return result;
    const encoded = encodeJson(schema, result.value);
    return encoded.ok ? { value: encoded.value } : { issues: [{ message: encoded.message }] };
  };
  return {
    "~standard": {
      version: 1,
      vendor: "runmill/effect",
      validate: (value) => {
        const result = standard["~standard"].validate(value);
        return result instanceof Promise ? result.then(reencode) : reencode(result);
      },
    },
  };
}

/**
 * Where in `value` SuperJSON would store something it does not read back
 * as itself, and what that is. Undefined when everything round-trips:
 * primitives, plain objects and arrays, `Date`, `Map`, `Set`, `RegExp`,
 * `URL`, a plain `Error` (as `name`, `message` and `cause`), typed arrays,
 * `bigint` and `undefined`. A class instance does not: SuperJSON stores its
 * fields and reads back a plain object, so an `Option`, a `DateTime`, a
 * `Chunk`, a `Data` class or a `Schema.Class` instance loses its type.
 */
export function unserializablePart(value: unknown): { path: string; what: string } | undefined {
  const seen = new Set<object>();
  const visit = (v: unknown, path: string): { path: string; what: string } | undefined => {
    switch (typeof v) {
      case "string":
      case "number":
      case "boolean":
      case "bigint":
      case "undefined":
        return undefined;
      case "function":
        return { path, what: `a function (${v.name || "anonymous"})` };
      case "symbol":
        return { path, what: "a symbol" };
    }
    if (v === null) return undefined;
    const obj = v as object;
    if (seen.has(obj)) return undefined;
    seen.add(obj);
    if (obj instanceof Date || obj instanceof RegExp || obj instanceof URL) return undefined;
    if (ArrayBuffer.isView(obj) && !(obj instanceof DataView)) return undefined;
    if (obj instanceof Error) {
      if (!BUILTIN_ERRORS.has(Object.getPrototypeOf(obj))) return { path, what: constructorName(obj) };
      return "cause" in obj ? visit((obj as { cause?: unknown }).cause, `${path}.cause`) : undefined;
    }
    if (obj instanceof Map) {
      let i = 0;
      for (const [k, item] of obj) {
        const found = visit(k, `${path}[key ${i}]`) ?? visit(item, `${path}[${i}]`);
        if (found) return found;
        i++;
      }
      return undefined;
    }
    if (obj instanceof Set) {
      let i = 0;
      for (const item of obj) {
        const found = visit(item, `${path}[${i++}]`);
        if (found) return found;
      }
      return undefined;
    }
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const found = visit(obj[i], `${path}[${i}]`);
        if (found) return found;
      }
      return undefined;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return { path, what: constructorName(obj) };
    for (const key of Object.keys(obj)) {
      const found = visit((obj as Record<string, unknown>)[key], `${path}.${key}`);
      if (found) return found;
    }
    return undefined;
  };
  return visit(value, "value");
}

const BUILTIN_ERRORS = new Set<unknown>(
  [Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError].map((c) => c.prototype)
);

const GENERIC_TYPE_IDS = new Set(["Equal", "Hash", "Pipeable", "Inspectable"]);

function effectTypeOf(obj: object): string | undefined {
  for (let proto = Object.getPrototypeOf(obj); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (!key.startsWith("~effect/")) continue;
      const type = key.slice("~effect/".length).split("/").pop();
      if (type && !GENERIC_TYPE_IDS.has(type)) return type;
    }
  }
  return undefined;
}

function constructorName(obj: object): string {
  const tag = (obj as { _tag?: unknown })._tag;
  const name = (obj as { constructor?: { name?: unknown } }).constructor?.name;
  // Effect's data types (Chunk, for one) are made on prototypes whose
  // constructor is plain Object: their type id says what they are.
  const effectType = name === "Object" || !name ? effectTypeOf(obj) : undefined;
  const label =
    effectType ?? (typeof name === "string" && name.length > 0 ? name : "an object with a custom prototype");
  return typeof tag === "string" ? `${label} (_tag "${tag}")` : label;
}

/**
 * What Runmill accepts as a duration: an Effect `Duration.Input` or one of
 * Runmill's own strings (`"2 days"`, `"30s"`, `"10m"`).
 */
export type DurationLike = Duration.Input | DurationInput;

/** A duration in whole milliseconds, as the engine takes it. */
export function toMillis(input: DurationLike): number {
  if (typeof input === "number") return parseDuration(input);
  if (typeof input === "string") {
    try {
      return parseDuration(input);
    } catch {
      // Not one of Runmill's spellings: try Effect's.
    }
  }
  const duration = Duration.fromInput(input as Duration.Input);
  if (duration._tag === "None") throw new TypeError(`invalid duration: ${String(input)}`);
  const ms = Duration.toMillis(duration.value);
  if (!Number.isFinite(ms) || ms < 0) throw new TypeError(`invalid duration: ${String(input)}`);
  return Math.round(ms);
}

/** A point in time as a `Date`. */
export function toDate(input: Date | DateTime.DateTime): Date {
  return DateTime.isDateTime(input) ? new Date(DateTime.toEpochMillis(input)) : input;
}
