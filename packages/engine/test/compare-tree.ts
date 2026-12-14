/**
 * Shared plumbing for the local base-to-candidate compares (the cost ledger,
 * `ledger/cli.ts`, and the load simulation, `sim/cli.ts`): check the base
 * commit out into a worktree, install its dependencies, and copy the
 * candidate's measuring code over the base's, so both sides are measured by
 * the same harness and only the engine under it differs.
 *
 * Runs under Bun; nothing here talks to Cloudflare.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

export function sh(cmd: string, argv: string[], cwd: string, env: Record<string, string> = {}): string {
  const r = spawnSync(cmd, argv, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0) {
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").slice(-60).join("\n");
    throw new Error(`${cmd} ${argv.join(" ")} (in ${cwd}) exited ${r.status}\n${out}`);
  }
  return r.stdout;
}

export const git = (cwd: string, ...argv: string[]) => sh("git", argv, cwd).trim();

export interface BaseTreeOptions {
  /** The candidate checkout's root. */
  root: string;
  /** Base commit. Default `git merge-base HEAD origin/main`: local `main` can lag far behind. */
  ref?: string;
  /** Where the base is checked out: a temporary worktree when unset, kept there with `keep`. */
  baseDir?: string;
  keep?: boolean;
  /** Measuring code, relative to the root, copied from the candidate into the base. */
  harness: string[];
  /** Prefix of the temporary directories. */
  tag: string;
  /** Throws when the base cannot be measured with this harness, before anything is copied. */
  check?: (base: string) => void;
}

/**
 * Run `fn` on a checkout of the base carrying the candidate's harness, and
 * undo it afterwards: a worktree this made is removed (unless `keep`), and
 * a checkout it did not make gets its own copies of the harness back.
 */
export function withBaseTree<T>(o: BaseTreeOptions, fn: (base: string, ref: string) => T): T {
  const ref = o.ref ?? git(o.root, "merge-base", "HEAD", "origin/main");
  const sha = git(o.root, "rev-parse", ref);
  // Without a base dir, a temporary worktree; with one that does not exist,
  // a worktree there; with one that does, that checkout as it is.
  const tempParent = o.baseDir ? undefined : mkdtempSync(join(tmpdir(), `${o.tag}-base-`));
  const base = o.baseDir ?? join(tempParent!, "tree");
  const made = !existsSync(base);
  if (made) {
    process.stderr.write(`checking out ${ref} (${sha.slice(0, 10)}) into ${base}\n`);
    git(o.root, "worktree", "add", "--detach", base, sha);
  } else if (git(base, "rev-parse", "HEAD") !== sha) {
    throw new Error(`${base} is at ${git(base, "rev-parse", "HEAD")}, not ${sha}: check out ${ref} there or omit --base-dir`);
  }
  // The base's own copies of the harness, put back afterwards in a checkout we did not make.
  const backup = mkdtempSync(join(tmpdir(), `${o.tag}-harness-`));
  const replaced: string[] = [];
  try {
    o.check?.(base);
    if (!existsSync(join(base, "node_modules/.bin/vitest"))) {
      process.stderr.write(`installing dependencies in ${base}\n`);
      sh("bun", ["install", "--frozen-lockfile"], base);
    }
    for (const path of o.harness) {
      const to = join(base, path);
      if (existsSync(to)) {
        replaced.push(path);
        mkdirSync(dirname(join(backup, path)), { recursive: true });
        cpSync(to, join(backup, path), { recursive: true });
      }
      rmSync(to, { recursive: true, force: true });
      mkdirSync(dirname(to), { recursive: true });
      cpSync(join(o.root, path), to, { recursive: true });
    }
    process.stderr.write(
      `measuring both with this checkout's harness: ${o.harness.join(", ")}` +
        (replaced.length ? ` (in place of the base's ${replaced.map((p) => relative("packages/engine", p)).join(", ")})` : "") +
        "\n"
    );
    return fn(base, ref);
  } finally {
    if (made && !o.keep) {
      git(o.root, "worktree", "remove", "--force", base);
      if (tempParent) rmSync(tempParent, { recursive: true, force: true });
    } else {
      for (const path of o.harness) rmSync(join(base, path), { recursive: true, force: true });
      for (const path of replaced) cpSync(join(backup, path), join(base, path), { recursive: true });
      if (made) process.stderr.write(`kept the base checkout at ${base}\n`);
    }
    rmSync(backup, { recursive: true, force: true });
  }
}
