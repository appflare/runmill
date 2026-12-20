/**
 * The Workers pool logs an unhandled rejection without failing the test that
 * caused it, so a test that must cause none collects them itself.
 *
 * Only rejections whose reason includes `match` are kept: a rejection an
 * earlier test scheduled can land in this window, and must not fail this one.
 */
export async function unhandledRejectionsDuring(
  match: string,
  body: () => Promise<unknown>
): Promise<string[]> {
  const seen: string[] = [];
  const listener = (event: PromiseRejectionEvent) => {
    const reason = String(event.reason);
    if (reason.includes(match)) seen.push(reason);
  };
  globalThis.addEventListener("unhandledrejection", listener);
  try {
    await body();
    // Rejections are reported after the microtask queue drains.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    globalThis.removeEventListener("unhandledrejection", listener);
  }
  return seen;
}
