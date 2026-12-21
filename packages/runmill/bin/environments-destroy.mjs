/**
 * The body `runmill environments destroy` sends. A pure function, so the
 * flags can be checked without a server.
 */

export const DESTROY_USAGE =
  "usage: runmill environments destroy <name> --confirm <name> [--since 90d] [--full]\n" +
  "                                    [--i-know-this-is-production]\n" +
  "       runmill environments status <name>";

/**
 * The request body for destroying `name`, from the parsed flags. Throws with
 * a message for the user when a flag is missing or malformed.
 *
 * `--confirm` is not filled in from the name: typing the name twice is the
 * check against destroying the wrong environment. `--full` makes the walk
 * visit every index object of the window (see the environments guide).
 */
export function destroyBody(name, flags) {
  if (typeof flags.confirm !== "string") {
    throw new Error(`--confirm ${name} is required: type the environment's name again`);
  }
  const body = { confirm: flags.confirm };
  if (flags.since !== undefined) {
    if (typeof flags.since !== "string") throw new Error("--since needs a duration or datetime, such as 90d");
    body.since = flags.since;
  }
  // The flag parser takes the next word as a flag's value, so a name written
  // after --full would land here.
  for (const key of ["full", "i-know-this-is-production"]) {
    if (flags[key] !== undefined && flags[key] !== true) {
      throw new Error(`--${key} takes no value; put the environment name before the flags`);
    }
  }
  if (flags.full === true) body.full = true;
  if (flags["i-know-this-is-production"] === true) body.iKnowThisIsProduction = true;
  return body;
}
