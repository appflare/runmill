export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

/**
 * The most characters of an error's name, message and stack a run keeps
 * (see `boundError`). Documented in the limits reference.
 */
export const MAX_ERROR_NAME = 256;
export const MAX_ERROR_MESSAGE = 8_192;
export const MAX_ERROR_STACK = 16_384;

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
    return boundError({
      name: thrownText(() => e.name, "Error"),
      message: thrownText(() => e.message, unread),
      ...(stack === undefined ? {} : { stack }),
    });
  }
  return boundError({ name: "Error", message: thrownText(() => err, "(a thrown value that could not be read)") });
}

export function deserializeError(se?: SerializedError): Error {
  const e = new Error(se?.message ?? "unknown error");
  e.name = se?.name ?? "Error";
  if (se?.stack) e.stack = se.stack;
  return e;
}
