export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    // Text, whatever a subclass or the thrower set: a run keeps its errors in
    // key-value storage, which refuses a function or a symbol outright.
    const stack = err.stack === undefined ? undefined : String(err.stack);
    return { name: String(err.name), message: String(err.message), ...(stack === undefined ? {} : { stack }) };
  }
  return { name: "Error", message: String(err) };
}

export function deserializeError(se?: SerializedError): Error {
  const e = new Error(se?.message ?? "unknown error");
  e.name = se?.name ?? "Error";
  if (se?.stack) e.stack = se.stack;
  return e;
}
