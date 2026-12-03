# ADR 0010: Page identity includes hash-router paths

**Status:** Accepted 2026-12-01 (Tom)

## Context

The overlay keys comments by page. `normalizePath()`
(`packages/overlay/src/lib/url.ts`) used `pathname + search` and dropped the
fragment. Apps that route with the URL hash (vue-router
`createWebHashHistory`, Angular's hash strategy, older `#!` apps) have
`pathname = /` on every page, so all their comments landed on one page.
The Phase 4 compat probe found this on `vue3-realworld-example-app`
(ADR 0009).

Ordinary sites use the hash for in-page anchors (`#pricing`). Counting
those would split one page's comments across its anchors.

## Decision

- A fragment is part of page identity **only when it looks like a router
  path**: it starts with `#/` or `#!/`. Any other fragment (anchors) is
  ignored, as before.
- The router part is normalized the same way as the real path and query:
  tracking params dropped, remaining params sorted, `#!/` and `#/` treated
  as the same route.
- Detection is automatic; there is no per-site setting.
- Navigation tracking emits when the normalized key changes, including
  hash-only changes (`hashchange` / `popstate`).

## Consequences

- Hash-routed apps get one comment list per route with no configuration.
- A site that uses `#/...` fragments for something other than routing
  would get per-fragment pages. We accept that; if it ever shows up, a
  per-site override is the escape hatch.
- A cold deep link to a hash route while signed out lands back on `/` after
  signing in. The fragment never reaches the server (Caddy's
  `X-Forwarded-Uri` carries the request URI, and browsers do not send the
  fragment), so the gate cannot put it in `next`; the in-page path — an
  overlay request 401ing while the reviewer is already on the route — does
  keep it (`goToSignIn` now includes `location.hash`). Known limit.
- Anything a hash app puts after `?` in its router part (`#/reset?token=…`)
  is part of the stored page key, exactly like a query on a normal URL, so
  it is visible in the project sidebar's page list. Same class of exposure
  as the existing `?token=`-in-path case; nothing new, but the hash form is
  now stored where it used to be dropped.
- **Accepted residual: tokens in route PATHS (Tom, 2026-12-03).** The page
  key keeps hash-route path segments verbatim (`#/reset/SECRET` stays
  `#/reset/SECRET`), and the error beacon's page key and stored report do the
  same. So a token that lives in a route path rather than a query is stored
  and is visible to owner/team (comments: in the project sidebar's page
  list; beacon reports: in `overlay_errors.url`). The overlay cannot tell a
  token from an id, and guessing with a built-in list would either miss the
  next scheme or mangle legitimate paths. This is accepted for the MVP.
  - *Planned (not built):* a per-site configuration of regex patterns to
    redact from page keys and from error reports, applied in
    `normalizePath`/`beaconPageKey` and again server-side before a report row
    is written. That is the escape hatch if a client site puts bearers in
    route paths.
- No migration: no real comments are stored yet.
