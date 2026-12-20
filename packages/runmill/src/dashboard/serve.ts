/**
 * Serve the dashboard SPA from assets embedded in `assets.gen.ts`. Workers
 * have no runtime filesystem, so the dashboard build stores each asset in a
 * generated TypeScript module. The handler does not authenticate dashboard
 * HTML. Protect the mount with application middleware or Cloudflare Access.
 * API routes still enforce `RUNMILL_API_KEY`.
 */
import { DASHBOARD_ASSETS, DASHBOARD_BUILD } from "./assets.gen";

export interface EmbeddedAsset {
  contentType: string;
  /** Text assets set `text`. Binary assets set `base64`. */
  text?: string;
  base64?: string;
}

function body(asset: EmbeddedAsset): BodyInit {
  if (asset.text !== undefined) return asset.text;
  const raw = atob(asset.base64 ?? "");
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/**
 * Resolve a GET under the mount path (already stripped of basePath) to an
 * asset response, or undefined for /api paths. Unknown paths fall back to
 * `index.html` because paths such as `/runs/:id` are client routes. `build`
 * is the request's `?v=`, which the page puts on every asset URL.
 */
export function serveDashboard(rest: string, basePath: string, build?: string | null): Response | undefined {
  if (rest === "/api" || rest.startsWith("/api/")) return undefined;
  const path = rest.replace(/^\/+/, "");
  const asset = path !== "" ? DASHBOARD_ASSETS[path] : undefined;
  if (asset && path !== "index.html") {
    return new Response(body(asset), {
      headers: {
        "Content-Type": asset.contentType,
        // Asset names are fixed, so only a URL that names this build may be
        // cached for long. During a rollout, a page from the new version can
        // reach an isolate on the old one: that answer must not be cached
        // under the new URL.
        "Cache-Control":
          build === DASHBOARD_BUILD
            ? "public, max-age=31536000, immutable"
            : build
              ? "no-store"
              : "no-cache",
      },
    });
  }
  const index = DASHBOARD_ASSETS["index.html"];
  if (!index?.text) return new Response("dashboard assets missing", { status: 500 });
  const nonce = styleNonce();
  // The SPA reads the mount path for its router base and API base URL. The
  // build writes asset references relative to index.html, and this page is
  // also served at client routes such as /runs/:id, so they are made absolute
  // here: the CSP's `base-uri 'none'` rules out a <base> tag. The build id
  // keeps a browser from pairing this page with a cached older bundle.
  const base = escapeAttr(basePath);
  const html = index.text
    .replace(
      /<\/head>/i,
      () => `<meta name="runmill-base" content="${base}/"><meta name="runmill-nonce" content="${nonce}"></head>`
    )
    .replaceAll(
      /(src|href)="\.\/([^"]*)"/g,
      (_, attr: string, file: string) => `${attr}="${base}/${file}?v=${DASHBOARD_BUILD}"`
    );
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // private: a shared cache would hand every viewer the same nonce.
      "Cache-Control": "private, no-cache",
      "Content-Security-Policy": dashboardCsp(nonce),
    },
  });
}

/**
 * The dashboard's CSP. Everything it loads comes from its own origin: the
 * build leaves no inline script or style in index.html, and loads no external
 * fonts or CDNs. `'self'` in connect-src covers the same-origin WebSocket
 * (wss:) in current browsers. The one exception is the <style> element Radix
 * dialogs create at runtime to lock scrolling, whose content changes with the
 * scrollbar width, so it carries a per-response nonce instead of a hash.
 */
export function dashboardCsp(nonce: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    `style-src 'self' 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function styleNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}
