/**
 * The `runmill runs` query and table. Pure functions, so the CLI tests can
 * check them without a server.
 */

/**
 * Query string for `GET /api/runs` from the command's flags. `--code-version`
 * is the exact id the run's latest pass ran on (a Worker version id or an
 * app's deployment id), sent as `codeVersion`; `--drifted` keeps only runs a
 * replay pass recorded drift on.
 */
export function runsQuery(flags) {
  const params = new URLSearchParams();
  for (const key of ["task", "status", "since", "tag", "limit"]) {
    if (flags[key] === undefined) continue;
    // The list filters on one task and one tag. The flag parser collects a
    // repeated `--task` or `--tag` for the commands that take several, so the
    // last one wins here, as it does for every other repeated flag.
    const value = Array.isArray(flags[key]) ? flags[key][flags[key].length - 1] : flags[key];
    params.set(key, String(value));
  }
  if (flags["code-version"] !== undefined) {
    if (flags["code-version"] === true) throw new Error("--code-version needs a version id");
    params.set("codeVersion", String(flags["code-version"]));
  }
  if (flags.drifted !== undefined && flags.drifted !== false && flags.drifted !== "false") {
    params.set("drifted", "1");
  }
  return params.size > 0 ? `?${params}` : "";
}

/**
 * A version as one short cell: the tag a deploy set, else the start of the
 * id. Ids are opaque; `--code-version` needs the full one, which the run's
 * snapshot and the dashboard show.
 */
export function versionCell(run) {
  if (run.codeVersion === undefined) return "";
  if (run.codeTag !== undefined) return run.codeTag;
  return run.codeVersion.length <= 12 ? run.codeVersion : run.codeVersion.slice(0, 8);
}

/** Header and rows of the runs table. */
export function runsTable(runs) {
  // Runs come newest listed first, by when each first entered the listing
  // (when it started, for a run that waited), and the table shows that
  // beside when each was created.
  const headers = ["run", "task", "status", "version", "error", "listed", "created"];
  const rows = runs.map((r) => [
    r.runId.slice(0, 8),
    r.taskId,
    r.drifted ? `${r.status} (drifted)` : r.status,
    versionCell(r),
    r.errorName ?? "",
    new Date(r.listedAt).toISOString(),
    new Date(r.createdAt).toISOString(),
  ]);
  return { headers, rows };
}
