export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
  /**
   * Text an SDK adapter attached to the error for itself (see
   * `withErrorDetail`), kept whole or not at all.
   */
  detail?: string;
}

/**
 * The most characters of an error's name, message and stack a run keeps
 * (see `boundError`). Documented in the limits reference.
 */
export const MAX_ERROR_NAME = 256;
export const MAX_ERROR_MESSAGE = 8_192;
export const MAX_ERROR_STACK = 16_384;
/**
 * The most characters of an error's `detail` a run keeps. A longer one is
 * dropped whole, never cut: an adapter stores structured text there, which
 * a cut would make unreadable. Documented in the limits reference.
 */
export const MAX_ERROR_DETAIL = 16_384;

/** Where a thrown error carries its detail: a registered symbol, off the `Error` type. */
const ERROR_DETAIL = Symbol.for("runmill.errorDetail");

/**
 * `err` carrying `detail`, text the engine stores with the error and puts
 * back on the error it rebuilds on replay (`deserializeError`), up to
 * `MAX_ERROR_DETAIL` characters. For SDK adapters that keep more of a
 * failure than its name and message. Returns `err`.
 */
export function withErrorDetail<E extends Error>(err: E, detail: string): E {
  Object.defineProperty(err, ERROR_DETAIL, { value: detail, configurable: true, enumerable: false, writable: true });
  return err;
}

/**
 * `se` as readers get it, without its detail: a trace, a snapshot or the
 * dashboard shows an error's name, message and stack, and the detail stays
 * with the step's memo entry, where the SDK that wrote it reads it back.
 */
export function withoutDetail<E extends SerializedError | undefined>(se: E): E {
  if (se === undefined || se.detail === undefined) return se;
  const { detail: _detail, ...rest } = se;
  return rest as E;
}

/** The detail `err` carries (see `withErrorDetail`), or undefined. */
export function errorDetailOf(err: unknown): string | undefined {
  if (err === null || (typeof err !== "object" && typeof err !== "function")) return undefined;
  try {
    const detail = (err as { [ERROR_DETAIL]?: unknown })[ERROR_DETAIL];
    return typeof detail === "string" ? detail : undefined;
  } catch {
    return undefined;
  }
}

/** `text` cut to `max` characters, with a mark saying how many were cut. */
function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more characters cut]`;
}

/**
 * An error as a run keeps it: each part cut to its limit. A run stores its
 * error with its record and a step's with the step, each a value of bounded
 * size, so an error is never what makes a settle too large to store.
 */
export function boundError(se: SerializedError): SerializedError {
  const out: SerializedError = {
    name: cut(String(se.name), MAX_ERROR_NAME),
    message: cut(String(se.message), MAX_ERROR_MESSAGE),
  };
  if (se.stack !== undefined && se.stack !== null) out.stack = cut(String(se.stack), MAX_ERROR_STACK);
  if (typeof se.detail === "string" && se.detail.length <= MAX_ERROR_DETAIL) out.detail = se.detail;
  return out;
}

/**
 * What `read` gives, as text, or `fallback` when reading or converting it
 * throws. A task can throw anything: an object with no prototype, which
 * `String` refuses, or an error whose getters throw. Reading one must never
 * throw, or the run that threw it never settles.
 */
export function thrownText(read: () => unknown, fallback: string): string {
  let value: unknown;
  try {
    value = read();
  } catch {
    return fallback;
  }
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return fallback;
    }
  }
}

export function serializeError(err: unknown): SerializedError {
  let isError = false;
  try {
    isError = err instanceof Error;
  } catch {
    // A proxy whose prototype trap throws is no Error.
  }
  if (isError) {
    // Text, whatever a subclass or the thrower set: a run keeps its errors in
    // key-value storage, which refuses a function or a symbol outright.
    const e = err as Error;
    const unread = "(could not be read)";
    let stack: string | undefined;
    try {
      if (e.stack !== undefined) stack = thrownText(() => e.stack, unread);
    } catch {
      stack = unread;
    }
    const detail = errorDetailOf(e);
    return boundError({
      name: thrownText(() => e.name, "Error"),
      message: thrownText(() => e.message, unread),
      ...(stack === undefined ? {} : { stack }),
      ...(detail === undefined ? {} : { detail }),
    });
  }
  return boundError({ name: "Error", message: thrownText(() => err, "(a thrown value that could not be read)") });
}

export function deserializeError(se?: SerializedError): Error {
  const e = new Error(se?.message ?? "unknown error");
  e.name = se?.name ?? "Error";
  if (se?.stack) e.stack = se.stack;
  if (typeof se?.detail === "string") withErrorDetail(e, se.detail);
  return e;
}
