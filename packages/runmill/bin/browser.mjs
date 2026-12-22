/**
 * The sign-in link `runmill login` gets back, and how it is opened.
 *
 * The link comes from the server, so it is checked to be exactly the mount's
 * own `/login` page with an `rml_` fragment before it is stored, printed or
 * opened, and the browser is started without a shell: on Windows `cmd /c
 * start` would read `&`, `|`, `^` and `%VAR%` in it as commands.
 */
import { spawn } from "node:child_process";
import process from "node:process";

/** `#rml_` and 32 random bytes in base64url, as the handler mints them. */
const LINK_FRAGMENT = /^#rml_[A-Za-z0-9_-]{43}$/;

/**
 * The sign-in link as the canonical URL to open, or `{ error }` when it is
 * anything but `<mount>/login#rml_…` on the mount's own origin: an `http:` or
 * `https:` URL with no credentials, no query, and exactly that path.
 */
export function checkSignInLink(link, mount) {
  let target;
  let base;
  try {
    target = new URL(String(link));
    base = new URL(mount);
  } catch {
    return { error: "the server answered with a sign-in link that is not a URL" };
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return { error: `the server answered with a sign-in link that is not http or https; not opening it` };
  }
  if (target.origin !== base.origin) {
    return {
      error:
        `the server answered with a sign-in link for ${target.origin}, not ${base.origin}; not opening it.\n` +
        `If ${base.origin} is right (wrangler dev with a routes entry shows the Worker the route's host), ` +
        `set RUNMILL_PUBLIC_URL=${base.origin} where the Worker reads its variables, such as .dev.vars.`,
    };
  }
  const path = `${base.pathname.replace(/\/+$/, "")}/login`;
  if (
    target.username !== "" ||
    target.password !== "" ||
    target.pathname !== path ||
    target.search !== "" ||
    !LINK_FRAGMENT.test(target.hash)
  ) {
    return { error: `the server answered with a sign-in link that is not ${base.origin}${path}#rml_…; not opening it` };
  }
  return { href: `${base.origin}${path}${target.hash}` };
}

/** The program and arguments that open `href` in the default browser, with no shell in between. */
export function browserCommand(href, platform = process.platform) {
  if (platform === "darwin") return ["open", [href]];
  if (platform === "win32") return ["rundll32.exe", ["url.dll,FileProtocolHandler", href]];
  return ["xdg-open", [href]];
}

/**
 * How long to wait for the opener to exit. `open`, `xdg-open` and `rundll32`
 * hand the URL to the browser and exit at once; one still running after this
 * is the browser itself (`xdg-open` runs one that wasn't open in its place),
 * so it has opened the link.
 */
export const OPENER_WAIT_MS = 5_000;

/**
 * Open `href` in the default browser. Resolves true when the opener exits
 * with status 0, or is still running after `waitMs`; false when it could not
 * start (no `xdg-open`, say) or exited with any other status or a signal
 * (`xdg-open` with no browser configured), so the caller prints the link.
 */
export function openInBrowser(href, platform = process.platform, run = spawn, waitMs = OPENER_WAIT_MS) {
  const [cmd, args] = browserCommand(href, platform);
  return new Promise((resolve) => {
    let child;
    try {
      child = run(cmd, args, { stdio: "ignore", detached: true, shell: false });
    } catch {
      resolve(false);
      return;
    }
    let timer;
    const settle = (opened) => {
      clearTimeout(timer);
      // The CLI exits without waiting for a browser it started.
      child.unref?.();
      resolve(opened);
    };
    timer = setTimeout(() => settle(true), waitMs);
    child.once("error", () => settle(false));
    child.once("exit", (code) => settle(code === 0));
  });
}
