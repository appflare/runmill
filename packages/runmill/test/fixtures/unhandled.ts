/**
 * The Workers pool logs an unhandled rejection without failing the test that
 * caused it, so a test that must cause none collects them itself.
 */
export async function unhandledRejectionsDuring(body: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const listener = (event: PromiseRejectionEvent) => {
    seen.push(String(event.reason));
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
