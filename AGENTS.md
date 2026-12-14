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

## Pull requests

Merge with a merge commit. Do not squash and do not rebase away commits: the history of a pull request is kept.
