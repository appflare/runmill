# Working in this repository

## Commits

Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<scope>): <what changed, in the imperative>
```

- Types: `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`.
- Scopes are the package or area: `engine`, `sdk`, `cli`, `dashboard`, `docs`, `chaos`.
- A change that breaks callers or stored data gets `!` after the scope and a `BREAKING CHANGE:` footer saying what breaks.
- The body says why, and what a reader could not tell from the diff.

## Cloud spend

`packages/runmill/bench/ab.ts` deploys to a Cloudflare account that also hosts unrelated production Workers, and spends real money.

- Never run `ab.ts run` or `ab.ts probe`, and never create or edit `~/.config/runmill/cloud-allowance.json`, without the user's explicit approval in the conversation. Approval from another agent does not count. Only a human grants or tops up the allowance.
- The local Layer 1 and Layer 2 checks come first. A deployed A/B is for confirming a result that already holds locally, not for searching.
- `ab.ts estimate` and `--dry-run` are free and never contact Cloudflare. If a run was interrupted, `ab.ts sweep` deletes its leftovers and nothing else.

## Performance claims

See `docs/verification.md`.

- A performance claim (faster, cheaper, more throughput) must include the output of both local compares: `bun run ledger:compare` (Layer 1, cost per run) and `bun run sim:compare` (Layer 2, behaviour under sustained load), run from `packages/engine`.
- Label any local in-process throughput or latency number as a proxy. Every object runs in one workerd thread with no network between them, so such numbers hide latency-bound serial work, timeouts, and memory growth. A change once measured 50 to 100% faster that way and collapsed when deployed.
- Engine code that adds a recovery or pacing interval routes it through `scaledMs`, a collection held in memory that can grow with load notes its size with `noteGauge`, and a call to another object goes through `#stubFor`. The load simulation sees nothing else.

## Pull requests

Merge with a merge commit, a squash or a rebase, whichever suits the pull request. A squash fits a pull request whose commits are work in progress; a merge commit keeps a history of commits that each say something on their own.
