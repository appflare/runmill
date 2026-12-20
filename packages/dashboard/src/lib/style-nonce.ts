/**
 * The nonce the dashboard's CSP allows in style-src. Some components create a
 * <style> element at runtime: Radix Select and ScrollArea render one and take
 * it as a `nonce` prop, and Radix dialogs lock scrolling with one made by
 * react-style-singleton, which reads `__webpack_nonce__`. The handler puts a
 * fresh nonce in the page on every load. Undefined under `vite dev`.
 */
export const styleNonce: string | undefined =
  document.querySelector('meta[name="runmill-nonce"]')?.getAttribute("content") ?? undefined;

if (styleNonce !== undefined) {
  (globalThis as { __webpack_nonce__?: string }).__webpack_nonce__ = styleNonce;
}
