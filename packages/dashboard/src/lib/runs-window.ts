/**
 * The runs list's loaded window, and what keeping it live costs.
 *
 * A listing is sorted by `createdAt`, newest first, and a run's row stays
 * where it was created: a run that changes changes in place. So the rows a
 * poll has not seen are new runs, at the top of the listing. (A row an engine
 * before format 32 left in the bucket of a later update lists with that
 * bucket and says so, `bucketAt`; `listedAt` is where a row lists.) The window is
 * therefore read once, a page at a time from where it stopped (`loadTail`),
 * and kept live by reading the first page again (`refreshWindow`), not the
 * whole loaded range: a window scrolled 2,000 rows deep costs a poll what a
 * first page costs.
 *
 * A burst of more new runs than a first page holds pushes rows below the
 * first page, above the rows the window held: the first page then does not
 * reach the window's newest row, and the rows between were never read. The
 * poll reads on from the first page, a few pages at most, until it reaches
 * them; past that it drops the older rows and the tail resumes from where it
 * stopped, so scrolling reads the gap.
 *
 * What a poll does not read is a loaded row below the first page, and those
 * rows change too. So a row on screen below what the poll read that is not
 * finished is read by itself (`FetchRun`) and updated where it stands; a
 * finished run does not change. A row off screen is corrected when it scrolls
 * into view, and until then it is counted as loaded. A run below the first
 * page that changed into a filter (a `failed` filter, and the run failed) is
 * in no read and in no loaded row: it shows when the list is read again from
 * its start, or when scrolling reaches it.
 *
 * These are plain functions over a `FetchPage` so they can be tested without
 * a browser; `useRunsWindow` drives them.
 */
/**
 * The fields of a run list row these functions read. Kept apart from
 * `RunListRow` so the module needs nothing from the browser-side client.
 */
export interface WindowRow {
  runId: string;
  createdAt: number;
  /** Start of the index bucket that holds the row, when not the one of `createdAt`. */
  bucketAt?: number;
  finishedAt?: number;
}

/**
 * Where a row lists: at its creation time, or for a row an older engine left
 * in a later bucket, at that bucket's start, after the bucket's own rows.
 */
const listedAt = (row: WindowRow) => row.bucketAt ?? row.createdAt;

/** Listing order: newest first, a row at its bucket's start after the ones created there. */
const byListing = (a: WindowRow, b: WindowRow) => listedAt(b) - listedAt(a) || b.createdAt - a.createdAt;

/** The cursor after `row`, as `GET /api/runs` takes it. */
const cursorAfter = (row: WindowRow) => `${row.createdAt}:${row.runId}:${row.bucketAt ?? ""}`;

/** One listing request: the rows after `after`, up to `limit`. */
export type FetchPage<R extends WindowRow> = (opts: {
  after?: string;
  limit: number;
}) => Promise<{ runs: R[]; next?: string }>;

/** What one run's own read says about the fields of its row that change. Undefined for a run that is gone. */
export type FetchRun<R extends WindowRow> = (runId: string) => Promise<Partial<R> | undefined>;

/**
 * Where the loaded rows stop. `full`: the last read filled its page and the
 * window goes on. `cut`: the read budget ran out first, and older rows are
 * read only when asked for. `end`: the window is read to its start.
 */
export type Tail = "full" | "cut" | "end";

export interface RunsWindow<R extends WindowRow = WindowRow> {
  runs: R[];
  /** Cursor after the last loaded row. Undefined at the end of the window. */
  next?: string;
  tail: Tail;
  /** How many rows the window holds at most: what has been asked for so far. */
  size: number;
  /**
   * Set by a poll that could not read down to the rows the window held, and
   * so let them go: how many went. The list says why it moved.
   */
  dropped?: number;
}

/** The part of the listing a read saw: rows in `(lo, hi]`, and `lo` itself when `loInclusive`. */
interface Covered {
  hi: number;
  lo: number;
  loInclusive: boolean;
}

/**
 * How far down a read saw. A page that ends on a row saw every row newer than
 * it, but rows sharing its time may follow it; one the budget cut short ends
 * on a bucket boundary and saw every row at or after it.
 */
function readDownTo(page: { next?: string }): { lo: number; loInclusive: boolean } {
  if (page.next === undefined) return { lo: Number.NEGATIVE_INFINITY, loInclusive: true };
  const [at, runId, bucketAt] = page.next.split(":");
  return { lo: Number(bucketAt ? bucketAt : at), loInclusive: runId === undefined };
}

const covers = (c: Covered, row: WindowRow) =>
  listedAt(row) <= c.hi && (listedAt(row) > c.lo || (c.loInclusive && listedAt(row) === c.lo));

/**
 * Put a fresh read of part of the listing in place of what the window held
 * there. A loaded row the read covered and did not return has left the
 * listing (out of the filters, or gone), and goes; a row it returned
 * replaces the loaded copy wherever that was.
 */
export function mergeRead<R extends WindowRow>(rows: R[], read: R[], covered: Covered): R[] {
  const fresh = new Set(read.map((r) => r.runId));
  const kept = rows.filter((r) => !fresh.has(r.runId) && !covers(covered, r));
  // Stable: rows sharing a time keep the read's order, then the window's.
  return [...read, ...kept].sort(byListing);
}

/** A window of at most `size` rows: past it, the oldest go and the tail resumes after the last kept. */
function bounded<R extends WindowRow>(win: RunsWindow<R>): RunsWindow<R> {
  if (win.runs.length <= win.size) return win;
  const runs = win.runs.slice(0, win.size);
  const last = runs[runs.length - 1]!;
  return { runs, next: cursorAfter(last), tail: "full", size: win.size };
}

/**
 * Read the window's first page, or `limit` more rows after where it stopped.
 * A row the window already holds keeps its copy: that one was read later.
 */
export async function loadTail<R extends WindowRow>(
  win: RunsWindow<R> | undefined,
  fetchPage: FetchPage<R>,
  limit: number
): Promise<RunsWindow<R>> {
  if (win !== undefined && win.tail === "end") return win;
  const page = await fetchPage({ after: win?.next, limit });
  const held = new Set(win?.runs.map((r) => r.runId));
  const runs = [...(win?.runs ?? []), ...page.runs.filter((r) => !held.has(r.runId))];
  const tail: Tail = page.next === undefined ? "end" : page.runs.length >= limit ? "full" : "cut";
  return { runs, next: page.next, tail, size: (win?.runs.length ?? 0) + limit };
}

/** Pages a poll reads past the first to reach the rows the window held. */
const GAP_READS = 2;

/**
 * Keep the window live: read the first page again, and each row in
 * `onScreen` below it that is not finished by itself. Older loaded rows are
 * left as they are.
 *
 * When the first page does not reach the window's newest row, more runs
 * were created than it holds, and they sit between it and the rows the
 * window held. Up to `GAP_READS` pages of three first pages each are read on from
 * it to reach them. Still short, the window keeps only what this poll read,
 * and its tail resumes after that.
 */
export async function refreshWindow<R extends WindowRow>(
  win: RunsWindow<R>,
  fetchPage: FetchPage<R>,
  fetchRun: FetchRun<R>,
  onScreen: readonly string[],
  firstLimit: number
): Promise<RunsWindow<R>> {
  let page = await fetchPage({ limit: firstLimit });
  // The first page is the whole window.
  if (page.next === undefined) return { runs: page.runs, next: undefined, tail: "end", size: win.size };
  const read = [...page.runs];
  let limit = firstLimit;
  let covered: Covered = { hi: Number.POSITIVE_INFINITY, ...readDownTo(page) };
  const newest = win.runs[0];
  // Runs created after the window's newest row are new to it; a read that
  // stops above that row may have missed some of them.
  const reached = () =>
    newest === undefined ||
    covered.lo < listedAt(newest) ||
    (covered.lo === listedAt(newest) && covered.loInclusive);
  for (let gapReads = 0; !reached() && page.next !== undefined && gapReads < GAP_READS; gapReads++) {
    limit = firstLimit * 3;
    page = await fetchPage({ after: page.next, limit });
    const seen = new Set(read.map((r) => r.runId));
    read.push(...page.runs.filter((r) => !seen.has(r.runId)));
    covered = { hi: Number.POSITIVE_INFINITY, ...readDownTo(page) };
  }
  if (!reached()) {
    const tail: Tail = page.next === undefined ? "end" : page.runs.length >= limit ? "full" : "cut";
    const readIds = new Set(read.map((r) => r.runId));
    const dropped = win.runs.filter((r) => !readIds.has(r.runId)).length;
    return { runs: read, next: page.next, tail, size: win.size, ...(dropped > 0 ? { dropped } : {}) };
  }
  let runs = mergeRead(win.runs, read, covered);

  const fresh = new Set(read.map((r) => r.runId));
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const live = onScreen.filter((id) => {
    const row = byId.get(id);
    return row !== undefined && row.finishedAt === undefined && !fresh.has(id);
  });
  if (live.length > 0) {
    const patches = await Promise.all(live.map(async (id) => [id, await fetchRun(id)] as const));
    const patched = new Map(patches);
    runs = runs.flatMap((r) => {
      if (!patched.has(r.runId)) return [r];
      const patch = patched.get(r.runId);
      return patch === undefined ? [] : [{ ...r, ...patch }];
    });
  }
  // A read that reached the list's last row read every row there is, so the
  // tail the window had no longer resumes anything.
  const ended = page.next === undefined;
  return bounded({ runs, next: ended ? undefined : win.next, tail: ended ? "end" : win.tail, size: win.size });
}

/** The fields of a run's list row that a run's own read gives, for `FetchRun`. */
export function rowPatch<S extends string>(run: {
  status: S;
  startedAt?: number;
  finishedAt?: number;
  error?: { name: string };
  attempts: unknown[];
  drift?: unknown[];
  version?: { latest?: { id: string; tag?: string } };
}): {
  status: S;
  startedAt?: number;
  finishedAt?: number;
  errorName?: string;
  attempts: number;
  drifted?: true;
  codeVersion?: string;
  codeTag?: string;
} {
  return {
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    errorName: run.error?.name,
    attempts: run.attempts.length,
    drifted: run.drift !== undefined && run.drift.length > 0 ? true : undefined,
    codeVersion: run.version?.latest?.id,
    codeTag: run.version?.latest?.tag,
  };
}
