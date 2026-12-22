/**
 * Short-lived HS256 JWTs for browser access. Each token may read one run,
 * read one tag's live list, trigger one task, or complete one waitpoint in
 * one environment. Signing uses `RUNMILL_SIGNING_KEY` and falls back to
 * `RUNMILL_API_KEY`.
 */
import { OPEN_MODE_SECRET, parseDuration, type DurationInput } from "@runmill/engine";
import { sdkConfig } from "./config";
import { ambientContext } from "./context";
import { resolveEnvInfo } from "./env";

export type PublicScope =
  | { run: string }
  | { tag: string }
  | { trigger: string }
  | { waitpoint: string }
  /** Connect as a runner of the named app. */
  | { runner: string };

export interface PublicTokenOptions {
  expiresIn?: DurationInput;
  /** Worker bindings. Defaults to the current `withRunmill` context. */
  env?: unknown;
}

export interface PublicClaims {
  /** "run:<id>" | "tag:<tag>" | "trigger:<taskId>" | "waitpoint:<id>" */
  scope: string;
  /** Environment in which the token is valid. */
  env: string;
  /** JWT NumericDate in seconds since the Unix epoch. */
  iat: number;
  exp: number;
}

const encoder = new TextEncoder();
const JWT_HEADER = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
const HMAC_KEY_CACHE_MAX = 16;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const b64urlDecode = (s: string): Uint8Array => {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

function hmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret);
  if (cached !== undefined) return cached;
  if (hmacKeyCache.size >= HMAC_KEY_CACHE_MAX) {
    hmacKeyCache.delete(hmacKeyCache.keys().next().value!);
  }
  cached = crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
  hmacKeyCache.set(secret, cached);
  cached.catch(() => {
    if (hmacKeyCache.get(secret) === cached) hmacKeyCache.delete(secret);
  });
  return cached;
}

export function signingSecret(vars: Record<string, unknown>): string | undefined {
  const explicit = vars.RUNMILL_SIGNING_KEY;
  // With `auth.envKey: false` the env key neither signs people in nor signs
  // anything (design §3.5), under its own name or as RUNMILL_SIGNING_KEY.
  const off = envKeyOff();
  if (off && typeof explicit === "string" && explicit === vars.RUNMILL_API_KEY) return undefined;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  if (off) return undefined;
  const apiKey = vars.RUNMILL_API_KEY;
  if (typeof apiKey === "string" && apiKey.length > 0) return apiKey;
  return undefined;
}

/**
 * Automatic tokens still have a string value in keyless open mode. The
 * handler never verifies the fallback secret, so the fallback token grants
 * no access in a deployment that enforces authentication.
 */
/** Whether `createRunmill({ auth: { envKey: false } })` took `RUNMILL_API_KEY` out of signing in and signing. */
export const envKeyOff = (): boolean => sdkConfig().auth?.envKey === false;

export function signingSecretOrFallback(vars: Record<string, unknown>): string {
  const secret = signingSecret(vars);
  if (secret !== undefined) return secret;
  // Never the placeholder once the env key is turned off: a deployment that
  // did that is not a keyless local one.
  if (envKeyOff()) {
    throw new Error(
      "Set RUNMILL_SIGNING_KEY to a secret of its own, different from RUNMILL_API_KEY: with auth.envKey false, public tokens are signed with it alone."
    );
  }
  return OPEN_MODE_SECRET;
}

export function scopeString(scope: PublicScope): string {
  if ("run" in scope) return `run:${scope.run}`;
  if ("tag" in scope) return `tag:${scope.tag}`;
  if ("waitpoint" in scope) return `waitpoint:${scope.waitpoint}`;
  if ("runner" in scope) return `runner:${scope.runner}`;
  return `trigger:${scope.trigger}`;
}

/**
 * Parse a scope string such as `"run:9f2c"` back into a scope object.
 * Returns `undefined` for an unknown prefix or an empty resource id. Only the
 * first colon separates the prefix, so tags may contain colons.
 */
export function parseScopeString(value: string): PublicScope | undefined {
  const sep = value.indexOf(":");
  if (sep <= 0) return undefined;
  const id = value.slice(sep + 1);
  if (id === "") return undefined;
  switch (value.slice(0, sep)) {
    case "run":
      return { run: id };
    case "tag":
      return { tag: id };
    case "trigger":
      return { trigger: id };
    case "waitpoint":
      return { waitpoint: id };
    case "runner":
      return { runner: id };
    default:
      return undefined;
  }
}

async function sign(claims: PublicClaims, secret: string): Promise<string> {
  const body = b64url(encoder.encode(JSON.stringify(claims)));
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`${JWT_HEADER}.${body}`));
  return `${JWT_HEADER}.${body}.${b64url(new Uint8Array(sig))}`;
}

/** Mint a token from an explicit secret and environment. */
export async function mintPublicToken(
  scope: PublicScope,
  args: {
    secret: string;
    env: string;
    /** JWT NumericDate in seconds since the Unix epoch. */
    expiresAt?: number;
    expiresIn?: DurationInput;
  }
): Promise<string> {
  // RFC 7519 defines iat and exp as seconds since the Unix epoch.
  const iat = Math.floor(Date.now() / 1000);
  const exp = args.expiresAt ?? iat + Math.ceil(parseDuration(args.expiresIn ?? "15m") / 1000);
  return sign({ scope: scopeString(scope), env: args.env, iat, exp }, args.secret);
}

/**
 * Mint a public token using the current Runmill environment. Pass `opts.env`
 * when calling outside `withRunmill`. Throws if neither signing secret is
 * configured.
 */
export async function publicToken(
  scope: PublicScope,
  opts: PublicTokenOptions = {}
): Promise<string> {
  const vars = (opts.env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  if (!vars) throw new Error("publicToken: no ambient runmill context and no { env } option");
  const secret = signingSecret(vars);
  if (!secret) {
    throw new Error(
      "publicToken: set the RUNMILL_SIGNING_KEY secret or RUNMILL_API_KEY. " +
        "public tokens are signed on a Worker secret"
    );
  }
  return mintPublicToken(scope, {
    secret,
    env: resolveEnvInfo(vars).name,
    expiresIn: opts.expiresIn,
  });
}

/** The scope prefixes a public token may carry. */
const SCOPE_PREFIXES = new Set(["run", "tag", "trigger", "waitpoint", "runner"]);

/**
 * Whether `token` has the shape of a Runmill public token, without checking
 * its signature: exactly three dot-separated parts, Runmill's own fixed
 * HS256 header, and claims with a `scope` of a known prefix, an `env` and an
 * `exp`. Another issuer's HS256 token, which lacks those claims or carries
 * another header, is not one, and neither is a token with a fourth part.
 */
function readPublicToken(token: string): { signed: string; sig: string; claims: PublicClaims } | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [header, body, sig] = parts as [string, string, string];
  if (header !== JWT_HEADER || body === "" || sig === "") return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
  } catch {
    return undefined;
  }
  if (typeof claims !== "object" || claims === null) return undefined;
  const { scope, env, exp } = claims as Record<string, unknown>;
  if (typeof scope !== "string" || typeof env !== "string" || typeof exp !== "number") return undefined;
  const sep = scope.indexOf(":");
  if (sep <= 0 || !SCOPE_PREFIXES.has(scope.slice(0, sep))) return undefined;
  return { signed: `${header}.${body}`, sig, claims: claims as PublicClaims };
}

/** Whether `token` has the shape of a Runmill public token; see {@link verifyPublicToken}. */
export function isPublicTokenShaped(token: string): boolean {
  return readPublicToken(token) !== undefined;
}

/**
 * Verify a Runmill public token's shape, signature and expiry. Returns
 * `undefined` for an invalid token, including one that is not of Runmill's
 * shape (see {@link isPublicTokenShaped}).
 */
export async function verifyPublicToken(
  token: string,
  secret: string
): Promise<PublicClaims | undefined> {
  const read = readPublicToken(token);
  if (read === undefined) return undefined;
  try {
    const key = await hmacKey(secret);
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      b64urlDecode(read.sig) as unknown as ArrayBuffer,
      encoder.encode(read.signed)
    );
    if (!ok) return undefined;
  } catch {
    return undefined;
  }
  if (read.claims.exp <= Date.now() / 1000) return undefined;
  return read.claims;
}
