# c11n Architecture

_Last updated: 2026-12-03. This is an overview. The authoritative decisions
live in [`docs/adr/`](adr/README.md). Where this page and an ADR disagree,
the ADR wins. Current state and known bugs:
[`docs/assessment/2026-11-25-state-of-the-repo.md`](assessment/2026-11-25-state-of-the-repo.md)._

> **Pending changes:**
> - One Go binary, `c11n`: PocketBase embedded as a library plus the proxy,
>   gate and injection (ADR 0011).
> - Production hosting is one Helm release per site, one workload; compose is
>   for dev only (ADR 0005).
> - Identity (Phase 3) and roles (ADR 0008) are built and covered by e2e; see
>   **Identity and access** below. Email delivery of invites is post-MVP
>   (plan task 3.11): links are copied, not mailed.

## Problem

Stakeholders need to view a web project in development, ask questions, and
leave comments anchored to what they see. The reviewed site must not require
any integration code.

## Solution overview

One binary and one static bundle, shipped in one image:

```
stakeholder ──▶ c11n binary (public :8080)
                 ├── /               ▶ reviewed site (any HTML upstream)
                 │                     + injected <script src="/__c11n/overlay.js">
                 ├── /__c11n/*       ▶ overlay bundle (static files)
                 ├── /__c11n/pb/*    ▶ embedded PocketBase, allow-listed
                 └── /__c11n/auth/*  ▶ sign-in page + claim/logout/renew
               (admin :8090: raw PocketBase mux — never on the review host)
```

### 1. The c11n binary (delivery, identity enforcement and backend)

The Go binary `cmd/c11n` embeds PocketBase 0.40.6 as a library and
serves the public listener. It injects
`<script src="/__c11n/overlay.js" defer></script>` into proxied HTML
responses, streams the body, and decides by the **response**
`Content-Type: text/html` (ADR 0011). No plugin and no separate proxy
process.

- Works against any upstream that serves HTML: Vite dev server, preview
  build, staging deployment. Framework-agnostic; Vue is simply the first
  target we demo.
- `Accept-Encoding: identity` is sent upstream: injection matches plaintext,
  so the upstream must not compress. A compressed HTML response is passed
  through untouched rather than corrupted.
- Injection matches `</head>` case-insensitively, falls back to before the
  first `<body`, then to the end of the document; 206/`Content-Range`, HEAD,
  204 and 304 are never injected.
- Everything is same-origin behind the proxy: no CORS, no third-party
  cookie problems, SSE works unmodified.
- Upstream CSP headers are stripped on proxied responses (this tool fronts
  staging/review environments, not production).

### 2. PocketBase (backend, v1, embedded)

PocketBase, compiled into the `c11n` binary as a Go library (ADR 0011),
provides SQLite storage, admin UI and realtime SSE subscriptions. c11n's own
behaviour on top of it is plain Go, compiled into the same binary:

- `internal/hooks` — the identity routes that mint magic-link sessions
  (`identity.go`), the comment/reply guards and the `seq` counter
  (`records.go`), the error beacon (`errors.go`), the first-owner bootstrap
  (creates the owner, prints no link) and backup settings (`hooks.go`), and
  `c11n invite`'s operator path (`cli.go`). Its `C11N_*` environment is read once at
  start-up (`config.go`).
- `internal/migrations` — the schema as code, one migration in its final
  state (the project is greenfield, so there is no history to replay).

There is no hooks or migrations directory to ship, mount or point a flag at.
Password auth on `users` is off.

The routes and the bootstrap/backup steps hang off `OnServe`, which runs after
the migrations are applied, so the schema is guaranteed to exist. (The earlier
JS hooks had no `onServe` and did this work from first-request middleware.)
The old goja constraints — per-handler runtimes, `$app.store()` holding
primitives only, helpers `require()`d inside each handler — are gone with it,
and so is the concurrent-map-writes crash class they guarded against.

Collections:

| Collection | Fields | Notes |
|---|---|---|
| `users` | PocketBase auth record + name (required, 1–80), role, disabled, nameConfirmed | the name is derived from the email until the person confirms or changes it on first sign-in |
| `projects` | name, slug (unique), upstream | one row per reviewed site; v1 seeds `default` |
| `comments` | project→projects, seq (number), path, selector, anchorMeta (json), body, author→users, resolved, editedAt | thread roots, anchored to a DOM element on a normalized path with persistent sequence numbers |
| `replies` | comment→comments (cascade), body, author→users, editedAt | flat replies; no nesting (YAGNI) |

`seq` is a per-project counter handed out on create and never reused: deleting
a comment leaves its number unused, so the sequence can have gaps. That is
deliberate — the number is a stable reference reviewers quote ("#7"), not a
dense index, and renumbering on delete would silently change every reference
after it. Replies are deleted with their comment (the relation is
`cascadeDelete`); deleting a single reply leaves the thread. `editedAt` is
server-owned by `internal/hooks/records.go`: forced empty on create and stamped
only when `body` actually changes, so resolve, reopen and triage do not wear an
"(edited)" badge. A client-sent value is ignored — the hook restores the stored
one when the body did not change — and the `comments` non-author branch of the
update rule refuses the field outright (404), so an owner resolving someone
else's thread cannot forge it either.

API rules: per the ADR 0008 matrix as built in `internal/migrations` —
`owner`/`team` resolve any comment and `owner` deletes any, `client` creates and
manages its own, `agent` is API-only (the session route answers 403 to an HTML
document request for that role). Editing and deleting a reply is its author's
alone.

`anchorMeta` carries the reviewer's
context beside the anchor — the paintable viewport, `devicePixelRatio` and the
raw `userAgent`, captured once when the comment is created (6.4). The thread
popover renders a one-line summary (`1280×720 @2x · Chrome 131 / macOS`) with
the raw UA in its title. Screenshots stay deferred (ADR 0004).

The 4 KB cap on `anchorMeta` is enforced **at create only**, by a request hook
in `internal/hooks/records.go`; the field's `maxSize` stays at 50 KB. It cannot be a `maxSize`: PocketBase
validates the whole record on every save, so shrinking the field would make
any pre-existing row with a larger anchorMeta permanently un-updatable through
the API — even for a superuser. The field is immutable after create, so an
update never needs to re-check its size (scripts/check-anchor-meta.mjs seeds
such a legacy row and resolves it). Both this cap and the `editedAt` create
guard live only in the hooks; the rule strings cannot enforce either.

**Swap escape hatch:** the overlay talks to the backend exclusively through
the `C11nBackend` interface in `packages/overlay/src/lib/api.ts` (the listing
and write methods + `subscribe`), implemented for PocketBase in
`packages/overlay/src/lib/pocketbase/`. Replacing PocketBase with a custom Go
server means writing one new implementation of that interface — nothing else
in the overlay changes.

### Identity and access

Passwordless, proxy-enforced (ADR 0006; roles per ADR 0008):

- **Invite → link.** An owner or team member calls `POST /api/c11n/invite`
  and gets a copy-link (`/__c11n/auth/#t=<token>`, TTL in hours). Nothing is
  emailed in the MVP. Only the token's sha256 is stored, links are single
  use, and re-inviting revokes the older unused links.
- **Claim.** The static sign-in page reads the fragment (never sent to a
  server), immediately drops it from the address bar, and on a click POSTs it
  as JSON to `/__c11n/auth/claim` (Origin / Sec-Fetch-Site checked; a GET never
  claims, so unfurlers cannot burn an invite). The route mints a non-refreshable
  PocketBase token in an httpOnly, SameSite=Lax `c11n_session` cookie.
- **Gate.** The public listener's gate runs on every route except
  `/__c11n/auth/*` and calls `/api/c11n/session` in-process, copies
  `X-C11n-User` / `X-C11n-Role` on success, relays the hook's 302 (HTML) or
  401 (API) on failure. On `/__c11n/pb/*` the proxy sets `Authorization` from
  the cookie, so page JS never holds a token; password auth is off and
  PocketBase's token-minting auth routes (`auth-refresh`,
  `auth-with-password`, `impersonate/…`, …) answer 403 at the proxy so page JS
  cannot mint one either. Everything else under `/__c11n/pb/*` is 404 unless
  it is on the allow-list.
- **Upstream isolation.** The reviewed app's `Cookie` header arrives without
  `c11n_session` (only that one cookie is stripped), and an upstream
  `Set-Cookie` for `c11n_session` is renamed to `c11n_blocked`, so the
  upstream can neither read nor replace the session. It does get
  `X-C11n-User` and `X-C11n-Role`: an id and a role, no credential (ADR 0002).
- **Public origin (`C11N_PUBLIC_URL`).** Every config surface sets it:
  the Helm chart passes `publicUrl` (explicit `publicUrl`, else
  `<scheme>://<host>`) into the pod, docker-compose defaults it to
  `http://localhost:8080`, and `scripts/stack.sh` to
  `http://127.0.0.1:$PUBLIC_PORT`. Same-origin JSON does not depend on it for
  browsers: `sameOriginJson()` accepts a request whose `Origin` equals the
  public origin **or** whose `Sec-Fetch-Site` is `same-origin`, and browsers
  send that header on every same-origin POST (including the ones that omit
  `Origin`). A wrong value therefore breaks only clients that omit
  `Sec-Fetch-Site` — curl scripts, some native/proxy clients — by comparing
  their `Origin` against the wrong origin; a correct value keeps those working
  too. Without it the check falls back to `scheme://host` as the request
  arrived, which behind the proxy is the listener's own view, not the public
  origin; setting it explicitly is what makes the non-browser path work.
- **Cacheability.** `/__c11n/auth/*`, `/__c11n/pb/*` and the gate's answers
  are `Cache-Control: private, no-store`.
- **Sign-out** posts `/__c11n/auth/logout`, which clears the cookie *and*
  rotates the user's `tokenKey` — signing out everywhere. Any 401 from any
  overlay request (an expired cookie, or a sign-out in another tab) routes the
  page to the sign-in screen.
- **Long-lived, sliding sessions (6.9).** Sessions last 365 days by default
  (`C11N_SESSION_TTL_DAYS`, 1..400) and renew while in use. The decision is per
  presented token — `exp - TTL` is its issue time — so two devices on one
  account renew independently; `GET /api/c11n/me` says whether this session is
  older than `min(24 h, TTL/2)` (a day for the year-long default, half the
  lifetime for a short deployment), and the overlay POSTs
  `/api/c11n/auth/renew` once per page
  load when it is. Renewal is a separate route because the original gate
  (`forward_auth`) could not forward the auth subrequest's `Set-Cookie` to the
  browser; ADR 0011's in-process gate could, but the route is kept for now.
  Renewal validates the token first, so a revoked session is never extended;
  the old token keeps its own `exp`, so revoke is the kill switch rather than
  renewal.
- **Revoke (6.9).** Every member sees the **Members** list in the People
  dialog; owner/team can revoke a member (`POST /api/c11n/members/{id}/revoke`, same-origin JSON):
  one targeted UPDATE rotates the target's `tokenKey` (every session dies at
  once) and sets `disabled`, then the route re-reads the row and refuses to
  report 200 unless both took. It also **closes the target's open realtime
  streams** (`subscriptionsBroker().unregister` for every SSE client authed as
  that user) — the tokenKey rotation alone cannot, because an SSE connection is
  authenticated once and never re-checked; logout does the same for the
  caller's own streams. Its unused invite links are spent, and
  claim/renewal refuse it until a re-invite clears the flag with another
  targeted update. `disabled` is also in the rules of `comments`, `replies` and
  `projects`, so the data plane refuses a revoked token even if a hook were
  missing, and the invite/members/revoke routes refuse a disabled caller
  themselves. Owner manages team/client/agent, team manages
  clients, owners are not revocable (nor demotable through the invite route)
  and nobody revokes themselves (ADR 0008).
- **Targeted updates and `users.updated`.** The identity lifecycle writes
  (`disabled`, `tokenKey`, and the invite's re-enable) are raw `UPDATE`s, which
  bypass PocketBase's autodate fields: `users.updated` is NOT bumped by a
  revoke, a logout or a re-invite. Treat it as the time of the last full-record
  save, never as a "last changed" clock for identity state. This is deliberate
  — a full-record save is the lost-update race the targeted UPDATE avoids.
- **`/api/c11n/members` has no pagination.** It returns the first 500 members
  (role/email order) plus `hasMore`; a bigger deployment has a flag but no way
  to page past the cap. Known limit, accepted under ADR 0005's one-deployment-
  per-site model.

### 3. Overlay (Vue 3, shadow DOM)

Single IIFE bundle (`overlay.js`) built by Vite lib mode. Mounts into a
`<div id="c11n-root">` with `attachShadow({mode:'open'})`; all CSS is injected
into the shadow root so the reviewed app's styles and ours cannot collide.
The reviewed DOM must never be mutated (ADR 0004). **Known violation:** the
picker hover and the sidebar flash currently set an inline `outline` on the
target element. Plan task 6.1 fixes this.

Key mechanics:

- **Anchoring:** comments store a unique CSS selector generated by
  [`@medv/finder`](https://github.com/antonmedv/finder) plus fallback metadata
  `{tag, text, rect}`. Resolution tries the selector, then a tag+text scan;
  unresolvable anchors surface as "orphaned" in the sidebar instead of
  disappearing.
- **Page identity:** comments key on normalized `pathname + sorted query`,
  plus a hash-router fragment when there is one (`#/route`/`#!/route`;
  ordinary anchors are still stripped, tracking params removed). Origin-
  independent because the proxy host is not identity. See
  [ADR 0010](adr/0010-page-identity-hash-routes.md).
- **SPA support:** `history.pushState`/`replaceState` are wrapped and
  `popstate` + `hashchange` observed, so client-side navigation (Vue Router
  et al.) reloads pins without page reloads — including hash-route changes,
  which are same-document and arrive only as `hashchange`.
- **Realtime:** one PocketBase SSE stream per tab carries everything.
  `comments`/`replies` are subscribed with `expand=author`, so live events
  carry the author's name like a list does (ADR 0008: names are visible to
  every member, emails are not). Two c11n topics ride the same stream
  (`internal/hooks/realtime.go`):
  - `c11n/presence`, every role: the full online list, sent on subscribe and
    on every change, with a version so a client keeps the newest. Per user,
    not per tab. A user stays online for 5 s after their last stream closes,
    so a page load or PocketBase's 30-minute reconnect is not a leave;
    revoke and logout remove them at once. In memory, which is correct
    because one process serves one site (ADR 0005, ADR 0011).
  - `c11n/members`, every role: one roster row after an invite (route),
    a revoke or a users record save. `c11n invite` writes the database
    out of process, so its users appear on the next People dialog open.
  PocketBase does not check custom topics; the subscribe hook drops one the
  caller may not hear (rather than refusing the whole list, which would also
  drop the comment stream).
- **Toolbar:** draggable by its grip to six docks (top/bottom ×
  left/centre/right; top/bottom only on a phone), remembered in the one
  `localStorage` key the overlay owns (ADR 0004). Shows the unresolved count,
  an overlapping stack of the others online (initials avatars, no images or
  third-party requests) that opens the **People** dialog (every member,
  emails included, with an online badge on the avatar; for owner/team also
  invite and revoke), and my own avatar,
  whose menu holds Sign out.
- **Positioning:** [`@floating-ui/dom`](https://floating-ui.com/) for
  composer/popover placement; pins reposition on scroll/resize/mutation via a
  rAF-throttled observer.
- **Error beacon (6.8):** the overlay reports only failures that reach ITS OWN
  code, attributed structurally rather than by parsing stacks. Two sources,
  both overlay code by construction: explicit `reportOverlayError(err, context)`
  calls from the overlay's own `catch` blocks (the API guard reports 5xx/network
  failures — a 4xx is the user's answer, not an overlay bug — with `context` as
  the call site, e.g. `api.request`), and Vue's
  `app.config.errorHandler` on the overlay's own `createApp` instance
  (`main.ts`), which fires for errors raised while that instance renders. There
  is no `window.onerror`/`unhandledrejection` listener, so no host error is
  ever ATTRIBUTED to the overlay by a global listener. An exception that passes
  through an overlay `catch` block or the overlay Vue app's error handler — an
  app-patched `fetch` the overlay calls, a host callback the overlay invokes —
  IS reported, with its message (query/fragment scrubbed) and only
  overlay-bundle stack frames. The stack that IS sent is filtered down to
  frames whose parsed URL
  **pathname** is exactly `/__c11n/overlay.js` (query and fragment stripped;
  V8 `at fn (url:l:c)` and WebKit/Firefox `fn@url:l:c` alike). Every other
  frame — app script, CDN chunk, `eval`, a URL that merely mentions the bundle
  in its query, prose — is dropped outright, with no `<app frame omitted>`
  marker; if none survive, no stack is sent. Because the stack never decides
  attribution, a misparse can lose detail but cannot leak an app URL.
  **Caveat:** an overlay error that escapes every overlay `catch` and the Vue
  handler — an unhandled promise rejection in non-component overlay code, a
  throw from a `setTimeout`/event callback — is NOT reported. Catching it would
  reintroduce a global listener and stack heuristics.
  The payload carries message, page key (`pathname` + a router fragment only,
  never a query or a `#t=`/`#access_token=` fragment), overlay version,
  `context`, and the filtered stack. Only query strings and fragments are
  scrubbed, never path segments: a token in a hash-route path
  (`#/reset/:token`) is stored as the page key and in `overlay_errors.url`,
  visible to owner/team — an accepted residual (ADR 0010), with per-site
  redaction regexes as planned future work.
  Reports are batched client-side (identical message+stack+context counted),
  POSTed to `/api/c11n/errors` (same-origin JSON), deduped server-side by a
  unique `(user, signature)` row with an atomic `count` increment (clamped at
  1e9), capped at 20 new signatures and 60 writes per user per minute. WebKit
  is exercised by the `<fixture>-webkit` Playwright project, which runs the
  mobile and error-beacon specs under `devices['iPhone 13']`.
  Rows live in `overlay_errors`, readable by owner/team only (ADR 0008).

## Decisions log

| # | Decision | Alternatives considered | Why |
|---|---|---|---|
| 1 | Revive `c11n` repo in place | new repo | history preserved; same concept |
| 2 | PocketBase now, custom Go later if needed | evolve old chi/WS skeleton | auth+storage+realtime for free; swap contained by `C11nBackend` |
| 3 | Proxy injection of one script tag | snippet, extension, iframe (old design) | works on any deployed site without a change to it; iframe had cross-origin walls (ADR 0002). The mechanism moved from Caddy `replace-response` to the c11n binary on 2026-12-03 (ADR 0011) |
| 4 | Shadow-DOM overlay | style-prefixed global CSS | hard isolation, no bleed either direction |
| 5 | `@medv/finder` for selectors | hand-rolled walker (old prototype) | battle-tested, unique-by-construction |
| 6 | npm workspaces monorepo | separate repos | overlay + deploy + demo version together |
| 7 | One Go binary: PocketBase embedded + proxy, gate and injection in-process | keep Caddy (with the deny-list fixed), or port PocketBase to Go under Caddy | removes the split identity surface and the `forward_auth` hop; Caddy's selling points were unused; e2e suite made the swap testable. Cost: every deploy restarts the database (ADR 0011) |

## Deferred (deliberately)

- Guest/name-only commenting (v1: PocketBase accounts only)
- Screenshot capture with comments
- Multi-project routing on one proxy
