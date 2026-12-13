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

export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    // Text, whatever a subclass or the thrower set: a run keeps its errors in
    // key-value storage, which refuses a function or a symbol outright.
    const stack = err.stack === undefined ? undefined : String(err.stack);
    return boundError({ name: String(err.name), message: String(err.message), ...(stack === undefined ? {} : { stack }) });
  }
  return boundError({ name: "Error", message: String(err) });
}

export function deserializeError(se?: SerializedError): Error {
  const e = new Error(se?.message ?? "unknown error");
  e.name = se?.name ?? "Error";
  if (se?.stack) e.stack = se.stack;
  return e;
}
