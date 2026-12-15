/**
 * Teardown that happens however the process ends: normal return, a thrown
 * error, SIGINT/SIGTERM/SIGHUP, an uncaught exception, or the wall ceiling.
 *
 * Cleanup actions are registered before the resource exists (a delete of a
 * Worker that was never deployed is harmless; a deployed Worker with no
 * registered delete is not) and run once, newest first. Then the finalizer
 * settles the allowance and releases the lock. Only SIGKILL skips all of
 * this, and that case is what the fixture's expiry and `sweep` are for.
 *
 * A teardown step that throws, or reports something left behind with
 * `leftover`, is collected in `problems`; teardown ends with a loud banner
 * naming them, and the command exits non-zero.
 */
import type { Subprocess } from "bun";

export class Session {
  readonly children = new Set<Subprocess>();
  /** Why driving stopped early, if it did. */
  stopped: string | undefined;
  /** What teardown could not delete or could not verify as deleted. */
  readonly problems: string[] = [];
  private readonly actions: Array<{ name: string; fn: () => Promise<void> | void }> = [];
  private teardownPromise: Promise<void> | undefined;
  private finalized = false;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  /** Settles money and releases the lock; given the reason when the run did not end normally. */
  finalizer: ((interrupted: string | undefined) => void) | undefined;

  constructor(private readonly log: (m: string) => void) {}

  /** True once teardown has begun; nothing new may be deployed after that. */
  get tearingDown(): boolean {
    return this.teardownPromise !== undefined;
  }

  onTeardown(name: string, fn: () => Promise<void> | void): void {
    this.actions.push({ name, fn });
  }

  /** Record something teardown left behind (or could not confirm gone). */
  leftover(what: string): void {
    this.problems.push(what);
    this.log(`LEFTOVER: ${what}`);
  }

  /** Stop driving: kill every driver subprocess. Teardown still has to be awaited. */
  stop(reason: string): void {
    if (this.stopped === undefined) {
      this.stopped = reason;
      this.log(`stopping: ${reason}`);
    }
    for (const c of this.children) c.kill("SIGTERM");
  }

  armDeadline(ms: number): void {
    this.deadlineTimer = setTimeout(() => this.stop("wall-time ceiling reached"), Math.max(0, ms));
  }

  teardown(): Promise<void> {
    this.teardownPromise ??= (async () => {
      if (this.deadlineTimer !== undefined) clearTimeout(this.deadlineTimer);
      // A deploy killed here must be gone before its Worker is deleted, or
      // it could finish after the delete.
      // SIGTERM first and wait: `node_modules/.bin/wrangler` is a launcher
      // that forwards SIGTERM to the real CLI, but a SIGKILL would take only
      // the launcher and leave the deploy running underneath it.
      const killed = [...this.children];
      const waitExit = (ms: number) =>
        Promise.race([Promise.all(killed.map((c) => c.exited)), new Promise((r) => setTimeout(r, ms))]);
      for (const c of killed) c.kill("SIGTERM");
      await waitExit(10_000);
      const alive = killed.filter((c) => c.exitCode === null && c.signalCode === null);
      for (const c of alive) c.kill("SIGKILL");
      if (alive.length > 0) await waitExit(5_000);
      // Newest first, and until none are left: a step the main flow registers
      // after teardown began (a delete racing a signal) still runs.
      for (let a = this.actions.pop(); a !== undefined; a = this.actions.pop()) {
        try {
          await a.fn();
        } catch (err) {
          this.leftover(`teardown step "${a.name}" failed: ${String(err)}`);
        }
      }
      if (this.problems.length > 0) {
        const bar = "!".repeat(72);
        this.log(bar);
        this.log(`TEARDOWN INCOMPLETE: ${this.problems.length} problem(s). Resources may still be deployed and billing.`);
        for (const p of this.problems) this.log(`  - ${p}`);
        this.log("Run `bun packages/runmill/bench/ab.ts sweep` now, and check its output.");
        this.log(bar);
      }
    })();
    return this.teardownPromise;
  }

  finalize(interrupted: string | undefined): void {
    if (this.finalized) return;
    this.finalized = true;
    try {
      this.finalizer?.(interrupted);
    } catch (err) {
      this.log(`finalize failed: ${String(err)}`);
    }
  }

  /** Signals and uncaught errors tear down, finalize, and exit. */
  installHandlers(): void {
    let exiting = false;
    const bail = (reason: string, code: number): void => {
      if (exiting) {
        this.log(`${reason} again: teardown is still running. SIGKILL abandons it; then run \`ab.ts sweep\`.`);
        return;
      }
      exiting = true;
      this.stop(reason);
      void this.teardown().finally(() => {
        this.finalize(reason);
        // Exit 3 when teardown left something behind, as a normal end does.
        process.exit(this.problems.length > 0 ? 3 : code);
      });
    };
    process.on("SIGINT", () => bail("SIGINT", 130));
    process.on("SIGTERM", () => bail("SIGTERM", 143));
    process.on("SIGHUP", () => bail("SIGHUP", 129));
    process.on("uncaughtException", (err) => {
      this.log(`uncaught: ${String(err)}`);
      bail("uncaught exception", 1);
    });
    process.on("unhandledRejection", (err) => {
      this.log(`unhandled rejection: ${String(err)}`);
      bail("unhandled rejection", 1);
    });
  }
}
