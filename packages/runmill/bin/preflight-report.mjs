/**
 * Text rendering for `runmill preflight`, and the merge of its pages. Kept
 * apart from the command so both can be tested without a server, the same way
 * `trace-tree.mjs` is.
 */

import { versionCell } from "./runs-list.mjs";

/** A wait as days, hours, and minutes: `3d4h`, `5h12m`, `40m`. */
export function formatWait(ms) {
  if (!Number.isFinite(ms)) return "-";
  if (ms <= 0) return "due now";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? `${hours % 24}h` : ""}`;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Rows padded to the widest cell of each column, under their headers. */
function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(headers), ...rows.map(line)];
}

/**
 * How long the longest wait among a task's runs in flight has to go: the
 * latest timed wait, and the untimed ones with how long the oldest has
 * already waited, since nothing says when they end.
 */
function longestWait(task, checkedAt) {
  const timed = task.lastResumeAt === undefined ? undefined : formatWait(task.lastResumeAt - checkedAt);
  let open;
  if (task.openWaits > 0) {
    open = `${task.openWaits} untimed`;
    if (task.oldestOpenWaitAt !== undefined) open += `, oldest ${formatWait(checkedAt - task.oldestOpenWaitAt)} in`;
  }
  if (timed && open) return `${timed} (+${open})`;
  return timed ?? open ?? "-";
}

/** A version the way `runmill runs` shows one: the tag, else a short id. `--json` has the full id. */
function versionLabel(v) {
  if (v.codeVersion === undefined) return "(not reported)";
  return versionCell(v);
}

/**
 * Combine the pages of one check into one report. Every count is a sum and
 * every time an extreme, so the result does not depend on how the shards were
 * paged.
 *
 * This is a copy of `mergePreflightReports` in the engine, because this file
 * has to run under plain Node with no dependencies and the engine is
 * TypeScript. `test-cli/preflight.test.ts` feeds both the same pages in
 * several orders and requires the same answer, so a change to one fails
 * until the other matches.
 */
export function mergePreflightPages(pages) {
  const byTask = new Map();
  for (const page of pages) {
    for (const t of page.tasks) {
      let task = byTask.get(t.taskId);
      if (!task) {
        task = {
          taskId: t.taskId,
          inFlight: 0,
          running: 0,
          waiting: 0,
          pendingVersion: 0,
          drifted: 0,
          versions: [],
          openWaits: 0,
          notStarted: 0,
        };
        byTask.set(t.taskId, task);
      }
      for (const key of ["inFlight", "running", "waiting", "pendingVersion", "drifted", "openWaits", "notStarted"]) {
        task[key] += t[key];
      }
      if (t.lastResumeAt !== undefined) task.lastResumeAt = Math.max(task.lastResumeAt ?? t.lastResumeAt, t.lastResumeAt);
      if (t.oldestOpenWaitAt !== undefined) {
        task.oldestOpenWaitAt = Math.min(task.oldestOpenWaitAt ?? t.oldestOpenWaitAt, t.oldestOpenWaitAt);
      }
      for (const v of t.versions) {
        const same = task.versions.find((e) => e.codeVersion === v.codeVersion && e.codeTag === v.codeTag);
        if (same) {
          same.runs += v.runs;
          same.drifted += v.drifted;
        } else {
          task.versions.push({ ...v });
        }
      }
    }
  }
  const tasks = [...byTask.values()];
  for (const task of tasks) {
    task.versions.sort((a, b) => b.runs - a.runs || (a.codeVersion ?? "").localeCompare(b.codeVersion ?? ""));
  }
  tasks.sort((a, b) => b.inFlight - a.inFlight || b.notStarted - a.notStarted || a.taskId.localeCompare(b.taskId));
  const sum = (key) => tasks.reduce((n, t) => n + t[key], 0);
  const last = pages[pages.length - 1];
  const merged = {
    env: last.env,
    checkedAt: Math.min(...pages.map((p) => p.checkedAt)),
    tasks,
    totals: { inFlight: sum("inFlight"), drifted: sum("drifted"), notStarted: sum("notStarted") },
    shards: pages.reduce((n, p) => n + p.shards, 0),
  };
  const known = pages.filter((p) => p.knownTasks !== undefined);
  if (known.length > 0) merged.knownTasks = [...new Set(known.flatMap((p) => p.knownTasks))].sort();
  if (last.next !== undefined) merged.next = last.next;
  if (last.storageFormat !== undefined) merged.storageFormat = last.storageFormat;
  return merged;
}

/**
 * Requested task ids the deployment does not serve and that have no runs:
 * almost always a misspelled id, for which the check counted nothing. A task
 * that was removed but still has runs is not here; that is a task draining.
 * Empty when the server did not say which tasks it knows.
 */
export function unknownTasks(report, requested) {
  if (report.knownTasks === undefined) return [];
  const known = new Set(report.knownTasks);
  const withRuns = new Set(report.tasks.filter((t) => t.inFlight + t.notStarted > 0).map((t) => t.taskId));
  return [...new Set(requested)].filter((id) => !known.has(id) && !withRuns.has(id));
}

/**
 * Render a `PreflightReport` for a terminal: one row per task with runs in
 * flight, then the code versions those runs last ran on, then the runs that
 * have not started and what the check read.
 */
export function formatPreflight(report, opts = {}) {
  const lines = [];
  const tasks = report.tasks.filter((t) => t.inFlight > 0);
  const scope = opts.tasks && opts.tasks.length > 0 ? ` for ${opts.tasks.join(", ")}` : "";
  if (tasks.length === 0) {
    lines.push(`no runs in flight${scope}`);
  } else {
    lines.push(
      ...table(
        ["task", "in flight", "waiting", "running", "pending-version", "drifted", "longest wait"],
        tasks.map((t) => [
          t.taskId,
          String(t.inFlight),
          String(t.waiting),
          String(t.running),
          String(t.pendingVersion),
          String(t.drifted),
          longestWait(t, report.checkedAt),
        ])
      )
    );
    lines.push("");
    lines.push(
      ...table(
        ["task", "last ran on", "runs", "drifted"],
        tasks.flatMap((t) => t.versions.map((v) => [t.taskId, versionLabel(v), String(v.runs), String(v.drifted)]))
      )
    );
  }
  const waiting = report.tasks.filter((t) => t.notStarted > 0);
  if (waiting.length > 0) {
    lines.push("");
    lines.push(
      `not started (nothing recorded yet; they run on whatever is deployed when they start): ` +
        waiting.map((t) => `${t.taskId} ${t.notStarted}`).join(", ")
    );
  }
  lines.push("");
  lines.push(`checked ${plural(report.shards, "queue shard")} in ${report.env}`);
  // A deploy whose engine writes a higher format migrates every object it
  // wakes, and the Worker cannot then be rolled back past it.
  if (report.storageFormat !== undefined) {
    lines.push(`deployed engine storage format: v${report.storageFormat}`);
  }
  if (report.next !== undefined) {
    lines.push(`more queue shards remain after ${report.next}; this is not the whole environment`);
  }
  return lines.join("\n");
}
