# Runmill logo

The mark is an "r" built from mill paddles. The orange paddle is the step
running now.

| File | Use it for |
| --- | --- |
| `logo-light.svg`, `logo-dark.svg` | Mark and wordmark, on a light or a dark background |
| `mark-light`, `mark-dark` (`.svg`, `.png`) | The mark alone |
| `mark.svg` | Inline in HTML: takes the surrounding text color |
| `app-icon.svg`, `avatar.png` | Square tile, 1024px, for profile pictures. Safe in a circular crop |
| `social-preview.svg`, `social-preview.png` | GitHub's link preview, 1280 by 640 |

Colors: orange `#ff5c00`, ink `#171717`, paper `#fafafa`, tile `#0a0a0a`. The
orange stays the same on every background.

## Copies in the code

A change to the mark has to reach these too:

- `packages/dashboard/src/components/shared/runmill-mark.tsx` and
  `packages/dashboard/public/favicon-*.svg`. Then run `bun run build` in
  `packages/dashboard`, which embeds them in `packages/runmill`.
- `apps/web/components/runmill-mark.tsx`, and `icon.svg`, `favicon.ico`,
  `apple-icon.png` and `opengraph-image.png` in `apps/web/app`.

## Set by hand on GitHub

- **Link preview:** repository **Settings**, **General**, **Social preview**,
  **Edit**, **Upload an image**, `social-preview.png`.
- **Profile picture:** a repository has no icon of its own. GitHub shows its
  owner's picture, so `avatar.png` only fits an organization that is just for
  Runmill: organization **Settings**, **General**, **Profile picture**.
