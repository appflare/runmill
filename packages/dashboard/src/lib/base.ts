/**
 * Mount-path detection: the runmill handler puts the mount path in
 * `<meta name="runmill-base">` when serving index.html, so the SPA works from
 * any basePath. It is a meta tag, not `<base>`, because the dashboard's CSP
 * sets `base-uri 'none'`. In `vite dev` there is no tag and everything
 * resolves from "/".
 */
export function baseHref(): string {
  const mount = document.querySelector('meta[name="runmill-base"]')?.getAttribute("content");
  return new URL(mount ?? "/", window.location.origin).href;
}

/** Absolute mount URL without a trailing slash. For example, https://host/admin/runmill. */
export function baseUrl(): string {
  return baseHref().replace(/\/+$/, "");
}

/** Router basename. Returns "/admin/runmill" for a mounted dashboard or "" at root. */
export function basePathname(): string {
  return new URL(baseHref()).pathname.replace(/\/+$/, "");
}
