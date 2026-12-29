/**
 * How Cloudflare Access names things, shared by the Worker
 * (`cloudflare-access.ts`) and `runmill/alchemy`, which loads at plan time and
 * must not import the engine. Nothing here imports anything.
 */

/** An entry of an Access policy's list of who may sign in: an email, or `*@domain`. */
export const ACCESS_EMAIL_ENTRY = /^(?:\*|[^@\s*,]+)@[^@\s*,]+$/;

/**
 * A team domain as the team name (`acme`), from `acme`,
 * `acme.cloudflareaccess.com` or its https URL, in any case. Undefined for
 * anything that isn't a team name.
 */
export function accessTeamName(value: string): string | undefined {
  const team = String(value)
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/+$/, "")
    .replace(/\.cloudflareaccess\.com$/, "");
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(team) ? team : undefined;
}
