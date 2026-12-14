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

## Pull requests

Merge with a merge commit. Do not squash and do not rebase away commits: the history of a pull request is kept.
