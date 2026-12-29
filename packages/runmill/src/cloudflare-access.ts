/**
 * Cloudflare Access as a `jwt` configuration (design §4.3): the team's
 * issuer and keys, the assertion header Access attaches, and Runmill's
 * sign-in path, which an Access application covers on its own so WebSockets
 * and machine callers elsewhere under the mount never meet Access.
 *
 * Who may sign in is the Access policy's to say; what each person may do here
 * is `role`'s, in code. Runmill names no groups and keeps no role lists of its
 * own. `identity()` asks Access's `get-identity` for what the identity
 * provider sent (groups, and whatever else it was configured to pass), with
 * the person's application token: at sign-in, and again at every recheck of
 * the session, since `role` is asked again then.
 */
import type { Role } from "@runmill/engine";
import type { JWTPayload } from "jose";
import { accessTeamName } from "./access-names";
import { JwtConfigError, RoleUnavailable, type JwtConfig } from "./jwt";

/** The claims of an Access application token. */
export interface AccessClaims extends JWTPayload {
  /** The person's email. An Access service token has none. */
  email?: string;
  /** `"app"` for a person's application token. */
  type?: string;
  /** A service token's client id. */
  common_name?: string;
  [claim: string]: unknown;
}

/** A group as the identity provider sent it: a name, or `{ id, name, email }`, depending on the provider. */
export type AccessGroup = string | { id?: string; name?: string; email?: string; [field: string]: unknown };

/**
 * What Access's `get-identity` says about a person: what the identity
 * provider sent at their Access login. Which fields there are depends on the
 * provider and how it is set up in Zero Trust.
 */
export interface AccessIdentity {
  email?: string;
  name?: string;
  groups?: AccessGroup[];
  idp?: { id?: string; type?: string };
  /** SAML attributes and OIDC claims Access was configured to pass on. */
  custom?: Record<string, unknown>;
  [field: string]: unknown;
}

export interface CloudflareAccessOptions {
  /** The Zero Trust team: `"acme"` or `"acme.cloudflareaccess.com"`. */
  teamDomain: string;
  /** The Access application's audience tag (64 hexadecimal digits), or several. */
  aud: string | string[];
  /**
   * The role this person has here, or `null` for none (a 403 at sign-in,
   * and the end of their session at a recheck). Asked at sign-in and at
   * every recheck of the session, once a minute per isolate.
   *
   * `identity()` asks Access for the person's identity-provider groups and
   * attributes, once per call however often it is called. When Access no
   * longer accepts their token (their Access session was revoked), the answer
   * is `null`, whatever `role` returns. When Access can't be reached, the
   * request is answered 503 and a session is kept for the next recheck.
   */
  role: (claims: AccessClaims, context: { identity: () => Promise<AccessIdentity> }) => Role | null | Promise<Role | null>;
}

/** The header Access attaches to every request it lets through, signed by the team. */
export const ASSERTION_HEADER = "Cf-Access-Jwt-Assertion";

/**
 * Sign people in with Cloudflare Access, for `auth.jwt`. The Access
 * application covers `{mount}/auth/sign-in` (`npx runmill access setup`
 * creates one), and its policy says who may sign in; `role` says what each
 * person may do here.
 *
 * ```ts
 * auth: {
 *   jwt: cloudflareAccess({
 *     teamDomain: "acme",
 *     aud: env.RUNMILL_ACCESS_AUD,
 *     role: async (claims, { identity }) => {
 *       const { groups = [] } = await identity();
 *       return groups.some((g) => (typeof g === "string" ? g : g.name) === "eng-leads") ? "admin" : null;
 *     },
 *   }),
 * }
 * ```
 */
export function cloudflareAccess(options: CloudflareAccessOptions): JwtConfig {
  const fail = (rule: string): never => {
    throw new JwtConfigError(`cloudflareAccess: ${rule}`);
  };
  if (options === null || typeof options !== "object") fail("takes { teamDomain, aud, role }");
  const team = typeof options.teamDomain === "string" ? accessTeamName(options.teamDomain) : undefined;
  if (team === undefined) fail(`teamDomain ${JSON.stringify(options.teamDomain)} is not a team, such as "acme" or "acme.cloudflareaccess.com"`);
  const raw = typeof options.aud === "string" ? options.aud.split(",") : options.aud;
  const aud = Array.isArray(raw) ? raw.map((a) => (typeof a === "string" ? a.trim().toLowerCase() : "")).filter((a) => a !== "") : [];
  if (aud.length === 0 || aud.some((a) => !/^[0-9a-f]{64}$/.test(a))) {
    fail("aud must be the Access application's audience tag (64 hexadecimal digits), or several");
  }
  if (typeof options.role !== "function") fail("role must be a function that returns this person's role, or null");
  const role = options.role;
  const issuer = `https://${team}.cloudflareaccess.com`;
  return {
    issuer,
    audience: aud,
    jwksUrl: `${issuer}/cdn-cgi/access/certs`,
    from: { header: ASSERTION_HEADER },
    algorithms: ["RS256"],
    nameClaim: "email",
    signIn: { label: "Cloudflare Access", logoutUrl: "/cdn-cgi/access/logout" },
    role: async (claims, { token }) => {
      let asked: Promise<AccessIdentity> | undefined;
      let signedOut = false;
      const identity = () =>
        (asked ??= getIdentity(team!, token, claims).then((answer) => {
          if ("gone" in answer) {
            signedOut = true;
            throw new AccessSignedOut();
          }
          return answer.identity;
        }));
      let answer: Role | null;
      try {
        answer = await role(claims as AccessClaims, { identity });
      } catch (err) {
        if (err instanceof AccessSignedOut) return null;
        throw err;
      }
      // Access no longer accepts the token: no role, even when `role`
      // caught the error and answered anyway.
      return signedOut ? null : answer;
    },
  };
}

/** Thrown by `identity()` when Access no longer accepts the token. */
class AccessSignedOut extends Error {
  override readonly name = "AccessSignedOut";
  constructor() {
    super("Cloudflare Access no longer accepts this sign-in");
  }
}

// get-identity

let identityFetch: typeof fetch | undefined;

/** Replace the fetch `get-identity` is asked with, for tests. Returns a function that restores it. */
export function setAccessIdentityFetch(fn: typeof fetch | undefined): () => void {
  const previous = identityFetch;
  identityFetch = fn;
  return () => {
    identityFetch = previous;
  };
}

/** How long `get-identity` may take. */
const IDENTITY_TIMEOUT_MS = 5_000;
/** The largest identity read. */
const MAX_IDENTITY_BYTES = 256 * 1024;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * The identity Access holds for an application token, from
 * `https://<team>.cloudflareaccess.com/cdn-cgi/access/get-identity`. `gone`
 * when Access refuses the token (a revoked or ended Access session), or
 * answers for someone else than the token's email; throws
 * {@link RoleUnavailable} when it can't be asked.
 */
async function getIdentity(team: string, token: string, claims: JWTPayload): Promise<{ identity: AccessIdentity } | { gone: true }> {
  if (!JWT_SHAPE.test(token)) return { gone: true };
  const url = `https://${team}.cloudflareaccess.com/cdn-cgi/access/get-identity`;
  let res: Response;
  try {
    res = await (identityFetch ?? fetch)(url, {
      headers: { Cookie: `CF_Authorization=${token}`, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn(`[runmill] could not reach ${url}`, err);
    throw new RoleUnavailable("could not reach Cloudflare Access to read this person's identity; try again shortly");
  }
  // A redirect to the login page, or a refusal: Access no longer accepts the token.
  if ((res.status >= 300 && res.status < 400) || res.status === 400 || res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    return { gone: true };
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    console.warn(`[runmill] ${url} answered ${res.status}`);
    throw new RoleUnavailable(`Cloudflare Access answered ${res.status} for this person's identity; try again shortly`);
  }
  const text = await res.text();
  let identity: unknown;
  try {
    identity = text.length > MAX_IDENTITY_BYTES ? undefined : JSON.parse(text);
  } catch {
    identity = undefined;
  }
  if (identity === null || typeof identity !== "object" || Array.isArray(identity)) {
    throw new RoleUnavailable("Cloudflare Access answered with something that isn't an identity; try again shortly");
  }
  // The identity must be the token's: an answer for anyone else is no answer.
  const email = typeof claims.email === "string" ? claims.email.toLowerCase() : undefined;
  const said = (identity as AccessIdentity).email;
  if (email !== undefined && (typeof said !== "string" || said.toLowerCase() !== email)) return { gone: true };
  return { identity: identity as AccessIdentity };
}
