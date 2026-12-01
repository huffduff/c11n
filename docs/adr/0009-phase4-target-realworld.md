# ADR 0009: The Phase 4 target is vue3-realworld-example-app in Vite dev, API mocked in the browser

**Status:** Accepted 2026-11-27 (Tom)

## Context

ADR 0001 says success means dogfooding c11n on one real project, and
Phase 4 proves the proxy against a real app instead of our demo. Tom picked
the public `mutoe/vue3-realworld-example-app` (MIT) on 2026-11-27. What the
repo shows at `741c215`:

- **Stack:** Vue 3, Pinia, vue-router 5, Vite; pnpm (`packageManager:
  pnpm@10.33.0`, `pnpm-lock.yaml`). `pnpm dev` serves plain HTTP on 4173.
- **Routing: hash history** (`createWebHashHistory`). Every route is
  `/#/...`; the URL path is always `/`.
- **API: cross-origin.** `VITE_API_HOST=https://api.realworld.show`. The
  app calls it directly, so API traffic never passes through c11n's proxy.
  The API answers CORS for an arbitrary origin with credentials (checked by
  hand from `http://127.0.0.1:18080`).
- **Own auth:** register / sign-in against that API; the JWT is kept in
  `localStorage` and sent as `Authorization: Token ...`.
- **Service worker:** none.
- **Its own Playwright suite mocks the API in the browser** (`page.route`)
  from JSON fixtures in `playwright/fixtures/` (`user.json`, `articles.json`,
  `article.json`, `article-comments.json`, `tags.json`, `profile.json`,
  ...), including sign-in, sign-up and their error paths.

## Decision

- **Target:** the app's Vite dev server, at a **pinned commit**, from an
  **unmodified** checkout (enforced).
- **API mocked in the browser** with the app's own fixture files, read from
  the pinned checkout (not copied). A catch-all route **fails the test** on
  any request to the API host that no mock answers, so the suite is
  offline and a missing mock can't silently hit the live service.
- **App auth is in scope**, mocked: sign-in, the signed-in UI, sign-out.
  No live accounts on the public demo API.
- c11n's own identity gate (ADR 0006) still applies in front of the app.

## Consequences

- Mocking costs no proxy coverage: the API is cross-origin and never goes
  through the proxy anyway. What it skips is real CORS from the review
  host; that was checked once by hand and is not in CI.
- **Hash routing is a finding, fixed:** the probe found that c11n keyed
  pages by URL path, so every page of this app shared one comment list.
  ADR 0010 now makes `#/...` fragments part of page identity (task 4.3),
  and the probe's expected-fail test is green.
- The repo is public, so CI needs no credential to check it out.
- CI needs pnpm (corepack / pinned version) for the app's install.
- The Go-served topology stays covered by the generic `go` fixture.
