/**
 * What keeping the dashboard's runs list live costs.
 *
 * The list used to poll by reading its whole loaded range again: scrolled to
 * 1,900 rows, every 12 seconds it read 1,900 rows' worth of index objects,
 * which a reviewer priced at about 800 to 2,900 Durable Object requests per
 * poll per visible tab. The window now reads a page at a time from where it
 * stopped, and a poll reads one first page and, by itself, each unfinished
 * row on screen below it.
 *
 * The listing here is a stand-in for `GET /api/runs` that counts the index
 * buckets each request reads, which is what the real one pays for. Like the
 * real one it lists runs newest created first, and a run that changes keeps
 * its place.
 */
import { describe, expect, it } from "vitest";
import type { RunStatus } from "@runmill/engine";
import { loadTail, refreshWindow, type RunsWindow, type WindowRow } from "../../dashboard/src/lib/runs-window";

interface Row extends WindowRow {
  taskId: string;
  status: RunStatus;
  updatedAt: number;
}

const BUCKET_MS = 600_000;

/** Where a row lists: its creation time, or the start of the later bucket an older engine left it in. */
const listedAt = (r: Row) => r.bucketAt ?? r.createdAt;
const MINUTE = 60_000;

class Listing {
  rows: Row[] = [];
  buckets = 0;
  pages = 0;
  runReads: string[] = [];
  /** A status filter, as the index applies one. */
  status?: RunStatus;

  constructor(count: number) {
    for (let i = 0; i < count; i++) this.add(`run_${String(i).padStart(5, "0")}`, i * MINUTE, "completed");
  }

  /**
   * A new run, created at `at`. With `bucketAt`, a row an engine before
   * format 32 left in a later bucket: it lists at that bucket's start, after
   * the rows created there.
   */
  add(runId: string, at: number, status: RunStatus, bucketAt?: number): void {
    this.rows.push({
      ...(bucketAt === undefined ? {} : { bucketAt }),
      runId,
      taskId: "t",
      status,
      createdAt: at,
      updatedAt: at,
      ...(status === "completed" ? { finishedAt: at } : {}),
    });
    this.rows.sort((a, b) => listedAt(b) - listedAt(a) || b.createdAt - a.createdAt || (a.runId < b.runId ? 1 : -1));
  }

  /** A run's status changes at `at`: its row stays where it was created. */
  change(runId: string, at: number, status: RunStatus): void {
    // A new object: the window holds the rows it read, as a browser holds a copy.
    const i = this.rows.findIndex((r) => r.runId === runId);
    this.rows[i] = { ...this.rows[i]!, status, updatedAt: at, ...(status === "completed" ? { finishedAt: at } : {}) };
  }

  fetchPage = async ({ after, limit }: { after?: string; limit: number }) => {
    this.pages++;
    const listed = this.status === undefined ? this.rows : this.rows.filter((r) => r.status === this.status);
    let from = 0;
    if (after !== undefined) {
      const [at, runId, bucketAt] = after.split(":");
      const atMs = Number(at);
      const key = bucketAt ? Number(bucketAt) : atMs;
      from =
        runId === undefined
          ? listed.findIndex((r) => listedAt(r) < atMs)
          : listed.findIndex(
              (r) =>
                listedAt(r) < key ||
                (listedAt(r) === key && (r.createdAt < atMs || (r.createdAt === atMs && r.runId < runId)))
            );
      if (from < 0) from = listed.length;
    }
    const runs = listed.slice(from, from + limit);
    // Every bucket from the first row read through the last.
    const seen = new Set(runs.map((r) => Math.floor(listedAt(r) / BUCKET_MS)));
    this.buckets += Math.max(1, seen.size);
    const last = runs[runs.length - 1];
    const more = from + limit < listed.length;
    return {
      runs,
      next: more && last !== undefined ? `${last.createdAt}:${last.runId}:${last.bucketAt ?? ""}` : undefined,
    };
  };

  fetchRun = async (runId: string) => {
    this.runReads.push(runId);
    const row = this.rows.find((r) => r.runId === runId);
    return row === undefined ? undefined : { status: row.status, finishedAt: row.finishedAt };
  };

  cost<T>(work: () => Promise<T>): Promise<{ value: T; buckets: number; pages: number }> {
    const [b, p] = [this.buckets, this.pages];
    return work().then((value) => ({ value, buckets: this.buckets - b, pages: this.pages - p }));
  }
}

async function scrolledTo1900(listing: Listing): Promise<RunsWindow<Row>> {
  let win = await loadTail(undefined, listing.fetchPage, 100);
  for (let i = 0; i < 6; i++) win = await loadTail(win, listing.fetchPage, 300);
  expect(win.runs).toHaveLength(1_900);
  return win;
}

describe("the runs list's poll", () => {
  it("reads what a first page reads, however far the list is scrolled", async () => {
    const listing = new Listing(3_000);
    const first = await listing.cost(() => loadTail(undefined, listing.fetchPage, 100));
    const win = await scrolledTo1900(listing);

    const onScreen = win.runs.slice(1_850, 1_880).map((r) => r.runId);
    const poll = await listing.cost(() => refreshWindow(win, listing.fetchPage, listing.fetchRun, onScreen, 100));
    expect(poll.pages).toBe(1);
    expect(poll.buckets).toBe(first.buckets);
    // What reading the loaded range again, as the list used to, costs.
    const before = await listing.cost(() => listing.fetchPage({ limit: 1_900 }));
    expect(before.buckets).toBeGreaterThan(15 * poll.buckets);
    // Finished rows on screen are not read again.
    expect(listing.runReads).toEqual([]);
  });

  it("reading more starts where the list stopped", async () => {
    const listing = new Listing(3_000);
    const win = await loadTail(undefined, listing.fetchPage, 100);
    const more = await listing.cost(() => loadTail(win, listing.fetchPage, 300));
    expect(more.value.runs).toHaveLength(400);
    expect(more.buckets).toBe(30);
  });

  it("shows new runs above the loaded rows, and a changed run where it was, once", async () => {
    const listing = new Listing(3_000);
    const start = 3_000 * MINUTE;
    listing.add("run_live", start, "running");
    let win = await scrolledTo1900(listing);
    expect(win.runs[0]!.runId).toBe("run_live");

    listing.add("run_new", start + 2 * MINUTE, "running");
    listing.change("run_live", start + 3 * MINUTE, "completed");
    win = await refreshWindow(win, listing.fetchPage, listing.fetchRun, ["run_live"], 100);
    expect(win.runs.slice(0, 2).map((r) => [r.runId, r.status])).toEqual([
      ["run_new", "running"],
      ["run_live", "completed"],
    ]);
    expect(win.runs.filter((r) => r.runId === "run_live")).toHaveLength(1);
    // The window keeps the size it was read to: the oldest row went, and the
    // next read resumes after the new last one.
    expect(win.runs).toHaveLength(1_900);
    const more = await loadTail(win, listing.fetchPage, 300);
    expect(new Set(more.runs.map((r) => r.runId)).size).toBe(2_200);
  });

  it("reads the rows a burst bigger than the first page pushed between it and the loaded rows", async () => {
    const listing = new Listing(3_000);
    let win = await loadTail(undefined, listing.fetchPage, 100);
    win = await loadTail(win, listing.fetchPage, 200);
    expect(win.runs).toHaveLength(300);
    const loaded = win.runs.map((r) => r.runId);

    // 250 runs are created between two polls.
    for (let i = 0; i < 250; i++) listing.add(`run_burst${String(i).padStart(3, "0")}`, 4_000 * MINUTE + i, "running");
    const poll = await listing.cost(() => refreshWindow(win, listing.fetchPage, listing.fetchRun, [], 100));
    win = poll.value;
    // All 250 are there, above every row that was loaded, and the loaded rows stay.
    expect(win.runs.slice(0, 250).every((r) => r.runId.startsWith("run_burst"))).toBe(true);
    expect(win.runs.slice(250).map((r) => r.runId)).toEqual(loaded.slice(0, win.runs.length - 250));
    expect(new Set(win.runs.map((r) => r.runId)).size).toBe(win.runs.length);
    // The first page and one page on from it.
    expect(poll.pages).toBe(2);
  });

  it("drops the loaded rows when a burst is too big to read past, and scrolling reads the gap", async () => {
    const listing = new Listing(3_000);
    let win = await scrolledTo1900(listing);
    for (let i = 0; i < 1_000; i++) listing.add(`run_burst${String(i).padStart(4, "0")}`, 4_000 * MINUTE + i, "running");
    win = await refreshWindow(win, listing.fetchPage, listing.fetchRun, [], 100);
    // The first page and two pages of 300 on from it: nothing older is kept,
    // and the window says how many rows went, for the list to say why it moved.
    expect(win.runs).toHaveLength(700);
    expect(win.tail).toBe("full");
    expect(win.dropped).toBe(1_900);
    // The next poll that reaches the rows held says nothing.
    expect((await refreshWindow(win, listing.fetchPage, listing.fetchRun, [], 100)).dropped).toBeUndefined();
    // Scrolling on reads every row in order, the gap included.
    while (win.tail === "full") win = await loadTail(win, listing.fetchPage, 300);
    expect(win.runs.map((r) => r.runId)).toEqual(listing.rows.map((r) => r.runId));
  });

  it("ends the list when a read past a burst reaches its last row", async () => {
    const listing = new Listing(0);
    for (let i = 0; i < 500; i++) listing.add(`run_wait${String(i).padStart(3, "0")}`, i * MINUTE, "waiting");
    listing.status = "waiting";
    let win = await loadTail(undefined, listing.fetchPage, 100);
    win = await loadTail(win, listing.fetchPage, 300);
    expect(win.runs).toHaveLength(400);
    expect(win.tail).toBe("full");

    // 300 waiting runs finish and leave the filter, and 150 new ones arrive:
    // more than the first page, and the read past it reaches the end.
    for (let i = 0; i < 300; i++) listing.change(`run_wait${String(i).padStart(3, "0")}`, 600 * MINUTE + i, "completed");
    for (let i = 0; i < 150; i++) listing.add(`run_new${String(i).padStart(3, "0")}`, 700 * MINUTE + i, "waiting");
    win = await refreshWindow(win, listing.fetchPage, listing.fetchRun, [], 100);
    expect(win.runs.map((r) => r.runId)).toEqual(
      listing.rows.filter((r) => r.status === "waiting").map((r) => r.runId)
    );
    // Nothing is left to read, so the footer offers no more.
    expect(win.tail).toBe("end");
    expect(win.next).toBeUndefined();
  });

  it("keeps every run once, in listing order, past rows an older engine left in later buckets", async () => {
    // Every fifth run was created long before the bucket that holds its row.
    const listing = new Listing(0);
    for (let i = 0; i < 1_000; i++) {
      const at = i * MINUTE;
      if (i % 5 === 0 && i >= 200) listing.add(`run_old${String(i).padStart(4, "0")}`, at - 150 * MINUTE, "completed", Math.floor(at / BUCKET_MS) * BUCKET_MS);
      else listing.add(`run_${String(i).padStart(4, "0")}`, at, "completed");
    }
    // Read down the list while new runs arrive between reads, so each poll
    // lets the oldest loaded rows go and the tail resumes after the last kept.
    let win = await loadTail(undefined, listing.fetchPage, 100);
    for (let k = 0; win.tail === "full"; k++) {
      expect(k).toBeLessThan(100);
      listing.add(`run_new${String(k).padStart(3, "0")}`, 2_000 * MINUTE + k, "completed");
      listing.add(`run_new${String(k).padStart(3, "0")}b`, 2_000 * MINUTE + k, "completed");
      win = await refreshWindow(win, listing.fetchPage, listing.fetchRun, [], 100);
      win = await loadTail(win, listing.fetchPage, 37);
    }
    expect(win.runs.map((r) => r.runId)).toEqual(listing.rows.map((r) => r.runId));
  });

  it("updates an unfinished run on screen below the first page that left the filter", async () => {
    const listing = new Listing(3_000);
    for (let i = 0; i < 600; i++) listing.add(`run_wait${String(i).padStart(3, "0")}`, 3_000 * MINUTE + i, "waiting");
    listing.status = "waiting";
    let win = await loadTail(undefined, listing.fetchPage, 100);
    win = await loadTail(win, listing.fetchPage, 300);
    const onScreen = win.runs.slice(300, 320).map((r) => r.runId);
    const deep = onScreen[5]!;

    // It finishes, and so leaves a listing of waiting runs: no read returns it.
    const place = win.runs.findIndex((r) => r.runId === deep);
    listing.change(deep, 4_000 * MINUTE, "completed");
    const after = await refreshWindow(win, listing.fetchPage, listing.fetchRun, onScreen, 100);
    expect(after.runs.find((r) => r.runId === deep)?.status).toBe("completed");
    // It keeps its place: the list is in the order runs were created.
    expect(after.runs.findIndex((r) => r.runId === deep)).toBe(place);
    // The unfinished rows on screen were read by themselves, and no others.
    expect(listing.runReads).toEqual(onScreen);
  });
});
