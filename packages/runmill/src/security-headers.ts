/**
 * Headers on every response under the mount. Apps mount Runmill outside their
 * own middleware, so Runmill sends them itself. The dashboard HTML sets its
 * own CSP; everything else, JSON and assets alike, gets one that lets it run
 * nothing if a browser ever renders it as a page. API answers carry run data
 * and credentials, so no cache may keep them: `no-store` applies to every
 * response that does not set its own `Cache-Control`, which the dashboard's
 * HTML and assets do.
 *
 * A module of its own so `runmill/alchemy` can send them on the 503 it answers
 * when the engine (and with it the handler) failed to load.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
  "Cache-Control": "no-store",
};
