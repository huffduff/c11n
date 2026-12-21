# ADR 0006: Passwordless invites and magic links, with an httpOnly session enforced at the proxy

**Status:** Accepted 2026-11-25 (Tom). Tom's brief was: "Invite/magic links
are fine as long as user identity is secure. Open to suggestions for best
UX/DX." This ADR was the suggestion, and Tom accepted it.

**Revised 2026-11-25 (security review).** Three changes, all in the claim path:
the link TTL is 72 h (not 15 min) because the MVP is copy-the-link; the token
lives in the URL **fragment** and is claimed by a same-origin **POST**, so link
unfurlers, request logs and `Referer` never see it; and the claim endpoint
requires `Content-Type: application/json` plus a same-origin `Origin` /
`Sec-Fetch-Site`. Status stays Accepted.

**Amended 2026-12-02 (Tom: "Why expire at all?").** Sessions no longer
expire on a short clock. Expiry was the only way to end a session the user
didn't end, and with copy-the-link invites it locks reviewers out until
someone re-invites them. Instead: the session lasts about a year and renews
while the user is active, and owner/team can revoke a member (all their
sessions end at once via a `tokenKey` rotation; their unused links stop
working). Residual risk: a cookie on a lost or shared device stays valid
until revoke or logout; it is httpOnly, so page scripts still can't read it.
Built in Phase 6 task 6.9.

**Amended 2026-12-03 (ADR 0011): the proxy is the c11n binary, and the gate
runs in-process.** The identity model, routes, cookie and trust boundary are
unchanged; the Caddy-specific mechanics below are corrected, with the
`forward_auth` wording kept where it explains history.

**Amended 2026-12-07 (Tom): `c11n invite <email>` is how an operator gets a
link.** Printing the bootstrap link to the container log is not
Kubernetes-friendly: the log is shipped to aggregators, rotates away, and
cannot be fetched on demand. `kubectl exec ... c11n invite <email> [--role]`
mints a link in the running pod and prints it to the exec session only. Email
delivery stays post-MVP; its remaining work is in
`.kilo/plans/2026-12-07-operator-invites-and-email.md`. See "Amendment as
built: the operator CLI" at the end.

**MVP scope (Tom, 2026-11-25): copy-the-link only.**
- `POST /api/c11n/invite` always returns the link. The inviter passes it on
  through Slack, email or similar.
- Re-requesting a link from the sign-in page has no email channel, so in the
  MVP it shows "Ask your project contact for a new link." A team member can
  generate a fresh link for an existing user.
- Sending invite and re-request emails over SMTP is **post-MVP**. When it
  lands, it is configured through `C11N_SMTP_*` and nothing else in this
  design changes.

## Context

- Today's model has admin-created email/password accounts, entered in an
  overlay login form. The PocketBase token is kept in `localStorage`, where
  every script on the reviewed page can read it. Public signup is also
  accidentally open (assessment S1).
- Client users are external and occasional. Passwords are friction for
  them, and a support burden for us.

## Decision

### UX

1. An owner or team member invites people by email from the overlay
   ("Invite" in the People dialog) or with the CLI (`c11n invite <email> --role
   client`).
2. The invitee gets an email with a link to
   `https://<review-host>/__c11n/auth/#t=<token>`.
3. Clicking the link opens a one-button "Continue to review" page; the click
   signs them in and drops them on the page they were invited to. There is no
   password and no form, and a plain GET of the link never signs anyone in.
4. When a session expires, any request shows a branded c11n sign-in page.
   The user enters their email and gets a new link, but **only if they
   were invited**. Unknown emails get the same "check your inbox" response
   and no email, so the page doesn't reveal who is invited.

### Mechanics (PocketBase hooks + the c11n proxy)

- `users.createRule = null`. Nobody can sign themselves up.
- Password auth is disabled on `users`.
- A new `invites` collection holds email, role, inviter, a token hash,
  `expiresAt` and `usedAt`. Superusers and hooks only.
- `POST /api/c11n/invite` (hook route) checks the caller's role. It creates
  or updates the user and the invite, and sends the email through
  PocketBase's SMTP settings. **If SMTP isn't configured, it returns the
  link** so the inviter can pass it on through Slack or similar.
- **Public auth paths** all sit under `/__c11n/auth/`. That prefix is the
  only one exempt from the gate:
  - `/__c11n/auth/` is the static sign-in page (also the "Continue" page).
  - The c11n proxy rewrites `/__c11n/auth/{claim,logout,renew}` to the
    PocketBase hook routes `/api/c11n/auth/{…}`. The old
    `/__c11n/auth/magic` path is answered by the proxy itself with a static
    302 to the sign-in page (`reason=legacy`) and never reaches PocketBase:
    its request logger stores the URL, so a hook route there kept the `?t=`
    token in `_logs` (removed 2026-11-26). Links minted before this revision
    still explain themselves, and an unfurler cannot spend them.
- `POST /__c11n/auth/claim` takes `{t, next}` as JSON, checks the token hash,
  the expiry (72 h, `C11N_LINK_TTL_HOURS`, single use) and the user. It then
  issues a PocketBase auth token, sets **`c11n_session`**: `HttpOnly; Secure;
  SameSite=Lax; Path=/`, lifetime 365 days by default
  (`C11N_SESSION_TTL_DAYS`, 1..400; 14 days when this was written, changed by
  the 2026-12-02 amendment), and
  answers `{redirect: "<same-origin path>"}`; the page navigates there.
  `next` must be a same-origin path (no control characters, no backslash,
  exactly one leading `/`, ≤ 2048 bytes).
- **Why a fragment and a POST (2026-11-25).** A fragment is never sent to a
  server, so the token cannot land in PocketBase's request log or in the
  `Referer` of the next page. And GET is not a safe verb for a single-use
  action: Slackbot, Outlook Safe Links and similar unfurlers GET every pasted
  link, which under the old design burned the invite before the human clicked
  it. The GET now only serves the page; the claim is the POST the button makes.
  CSRF is closed by requiring `Content-Type: application/json` (a cross-site
  form cannot send it, and scripted cross-origin JSON needs a CORS preflight)
  and `Origin` equal to the deployment's public origin, or
  `Sec-Fetch-Site: same-origin`.
- `POST /__c11n/auth/request` serves the "send me a new link" form,
  rate-limited per email and per IP. This is post-MVP; it needs SMTP.
- `GET /api/c11n/session` is the gate's target. The in-process gate calls it
  directly (it used to be Caddy's `forward_auth` subrequest); the session
  hook is also on the `/__c11n/pb` allow-list only for the e2e gate-redirect
  check, not for overlay use. It returns 200 with `X-C11n-User` for a valid
  cookie. Otherwise it sends a 302 to the sign-in page for HTML requests and
  a 401 for everything else.
- **The proxy (the c11n binary's public listener):**
  - The gate covers **every** route (the reviewed site, `/__c11n/*`
    and `/__c11n/pb/*`) except `/__c11n/auth/*`.
  - For `/__c11n/pb/*` the proxy sets `Authorization` from the first
    `c11n_session` cookie. The PocketBase SDK in the overlay never holds a
    token.
  - Any client-sent `Authorization` header is overwritten.
- The overlay drops the password login. `backend.me()` calls
  `GET /api/c11n/me`.
- **Agents** (if ADR 0008 adds them): a long-lived token from the
  PocketBase impersonate API, minted by an owner. It is used on a
  *separate* hostname or path that accepts bearer tokens only, so agent
  credentials never travel as cookies.

These PocketBase capabilities were verified on 0.39.11 (2026-11-25):

- `routerAdd` and `e.setCookie` work in JS hooks.
- OTP support exists but is disabled by default.
- The `impersonate` endpoint exists.
- The default `users.createRule` is `""` (public signup open).

## Why not PocketBase's built-in OTP or password auth as is

Both return a bearer token to JS, which then has to be stored where page
scripts can read it. The proxy-held httpOnly cookie is what makes identity
"secure" in the sense Tom asked for (ADR 0002).

## Consequences

- **Every** page of the staging site requires sign-in. That is intentional:
  the staging site becomes private.
- The reviewed app stays inside the trust boundary for in-session actions
  (ADR 0002). That residual risk is documented and accepted for the dogfood
  run.
- SMTP is needed for the best UX. The copy-the-link fallback keeps it
  optional.
- Because the link is copied by hand, its TTL is 72 h rather than 15 min. A
  copied link is therefore a 72-hour bearer for one sign-in; re-inviting the
  same user revokes the older unused links, and logout revokes every session
  token for that user (`tokenKey` rotation).
- The PocketBase admin UI (`/_/`) must not be exposed through the review
  host. Reach it with port-forward, or on a separate, restricted ingress.

## Amendment as built: sliding sessions and revoke (2026-12-02)

The 2026-12-02 amendment above changed the model; this records the concrete
build (Phase 6 task 6.9) so a later reader does not have to reverse-engineer
it from `identity.pb.js`.

- **Lifetime.** `C11N_SESSION_TTL_DAYS` defaults to **365** and accepts
  1..400; the Helm value `session.ttlDays` and the compose default follow.
  Renewal is decided per **presented session**, from the token itself
  (`exp - TTL` is its issue time), not from a column on the user row — two
  devices on one account each carry their own clock, so renewing one does not
  starve the other. `/api/c11n/me` answers `renew: true` when that session is
  older than `min(24 h, TTL/2)`, and the overlay's `me()` then POSTs
  `/api/c11n/auth/renew` once per page load. (`users.sessionIssuedAt` is kept
  for the rule floor but is no longer written.)
- **Why a renewal route, not the gate.** Caddy's `forward_auth` relays the
  subrequest's status and only the headers named in `copy_headers`
  (`X-C11n-User`, `X-C11n-Role`); it does **not** relay the auth response's
  `Set-Cookie` to the browser. A renewal performed inside `/api/c11n/session`
  would therefore have been invisible to the client. (ADR 0011 replaced
  `forward_auth` with an in-process gate that *could* set the cookie on the
  response it already writes; the route is kept for now so the session flow
  does not change in the same phase. Folding renewal into the gate is a
  separate decision.) The renewal route mints a fresh
  token with the full TTL and the same cookie flags (HttpOnly, SameSite=Lax,
  Path=/, and `Secure` unless `C11N_PUBLIC_URL` is explicitly `http://` —
  unset means Secure). Claim, renew and logout all take the flag from one
  helper (`sessionCookieSecure()` in `pb_hooks/lib/c11n.js`), so they cannot
  drift; logout falls back to Secure if the helper cannot load.
- **Revocation is checked first.** Renewal validates the token before doing
  anything, and `disabled` accounts are refused. A revoked cookie can never
  extend itself. The *old* token is not shortened by renewal (PocketBase
  static tokens cannot be), so a stolen copy stays valid until its own `exp`;
  revoke, not renewal, is the kill switch. That is the residual named in the
  amendment.
- **Revoke.** `POST /api/c11n/members/{id}/revoke` (same-origin JSON, like
  claim) writes `disabled` and a freshly rotated `tokenKey` in ONE targeted
  `UPDATE` (never a full-record save, so a concurrent renewal/invite cannot
  write the pre-revoke values back), verifies both by re-reading, and marks
  the target's unused invite links used. Claim and renewal refuse a disabled
  account, so new links are inert until an owner/team member re-invites the
  address — the invite route clears `disabled` with a targeted update too.
  An existing owner's role cannot be changed by the invite route (a superuser
  aside): otherwise owner -> client via re-invite would make the
  "owners are not revocable" cell reachable in two steps. Who may revoke whom
  is ADR 0008's matrix; owners are not revocable and nobody revokes themselves.
  `GET /api/c11n/members` (every member since 2026-12-17, ADR 0008) feeds
  the People dialog's Members list; it
  caps at 500 rows and reports `hasMore` but takes no pagination parameters —
  a deployment with more than 500 accounts sees the first 500 and a flag that
  there are more, and no way to page to them. Known limit, accepted: one
  deployment per site (ADR 0005) does not realistically carry 500 stakeholders.
- **Tests.** `e2e/specs/sessions.spec.ts` covers the browser bounce, the
  dead link + re-invite, the revoke matrix, renewal past a short token's
  expiry, and renewal of a revoked session; `permissions-matrix.spec.ts` owns
  the API cells. Migration `1767000300` adds the two columns and reverts
  cleanly (`scripts/check-migrations.mjs`).

### Round 3, as built (2026-12-03)

The review of 6.9 found five gaps, all closed here:

- **Revoke closes open realtime streams.** Rotating `tokenKey` ends the next
  HTTP request, but an SSE connection is authenticated once and never
  re-checked: a revoked client kept receiving new comments live until it
  reconnected. The revoke route now walks
  `$app.subscriptionsBroker().clients()` after the verified UPDATE and
  `unregister`s every client whose `auth` record is the target; logout does the
  same for the caller's own clients. The server closes the stream (the client
  sees the connection end), so the overlay cannot keep painting pins from a
  revoked session. `scripts/check-revoke-race.mjs` opens a real SSE subscriber,
  asserts one event before the revoke and none after, and asserts the stream is
  closed — for both revoke and logout.
- **`disabled` is enforced everywhere, not just on the session routes.** The
  invite, members and revoke routes refuse a disabled caller (403) before any
  role logic — including a self-invite, which would otherwise clear the flag.
  And migration `1767000400` appends `@request.auth.disabled != true` to every
  non-null rule of `comments`, `replies` and `projects`, so a deployment that
  ships migrations but forgets `pb_hooks` still refuses a revoked token.
- **Renewal starts at `min(24 h, TTL/2)`.** A flat 24 h window meant a
  one-day TTL renewed only as it expired. `min` keeps the year-long default at
  one renewal a day and still rolls a short deployment at half its life. (A
  raised TTL makes old tokens look old and renew at once — harmless, and the
  comment in `lib/c11n.js` now says so.)
- **Targeted updates do not bump `users.updated`.** Revoke, logout and the
  invite's re-enable are raw `UPDATE`s of the lifecycle columns, which bypass
  PocketBase's autodate handling. `updated` therefore keeps the last full-save
  value; consumers must not use it as a "last changed" clock for identity
  state. This is deliberate: a full-record save is the race the targeted
  UPDATE exists to avoid.
- **Team may re-invite a client an owner revoked.** That clears `disabled`
  and effectively undoes the revoke. Accepted (Tom, 2026-12-02): team already
  manages clients day to day, and an owner-only re-invite would strand a
  client on a mistyped address. See ADR 0008.

## Amendment as built: the operator CLI (2026-12-07)

- **Command.** `c11n invite <email> [--role owner|team|client|agent]`
  (`cmd/c11n/invite.go`, `hooks.InviteFromCLI`). It opens the default data
  directory (`C11N_DATA_DIR`, set in the image, which `kubectl exec`
  inherits; else `pb_data` next to the binary) and writes the same SQLite
  database the running server uses (WAL mode makes that safe, as for
  `c11n superuser`); it makes no HTTP call.
- **Same write path as the route.** The route and the CLI share
  `issueInvite`: create or re-enable the user (targeted `UPDATE`, never a
  full-record save), close their older unused links, mint a single-use link
  with the same TTL and the same sha256-only storage.
- **Role default.** Without `--role`, an existing user keeps their role (a
  fresh link for a lost one, owners included) and a new user becomes a
  `client`, the least privileged role.
- **Trust.** The CLI skips ADR 0008's inviter table, as a superuser does:
  whoever can exec into the pod already holds the database. It does not
  need a superuser account or the admin port.
- **Where the secret goes.** The link is the only line on stdout (a summary
  is on stderr), so `LINK=$(kubectl exec ...)` works. Exec output is not
  container output, so the link is not in `kubectl logs` or a log shipper.
  The `_logs` audit line records the email, role and invite id, not the
  token.
- **First owner.** It is how the first owner comes to exist (see the next
  amendment): `c11n invite <email> --role owner`.
- **Origin.** The link needs a public URL (no request to take a Host from):
  `C11N_PUBLIC_URL`, or derived from a loopback `--http` exactly as `serve`
  derives it (see the next amendment). The command refuses to run without
  one. The container already has `C11N_PUBLIC_URL` in its environment.

## Amendment: no bootstrap, no link in the log; one origin rule (2026-12-07, Tom)

- **No first-owner bootstrap.** `C11N_OWNER_EMAIL` (Helm `owner.email`) is
  gone. The server creates no user and prints no link; the operator creates
  the first owner with `c11n invite <email> --role owner`, the same command
  as every later operator invite. The banner prints it. A link in the
  container log was a working credential in every log pipeline it reached,
  and an env var that only created a `users` row (not a superuser) bought
  nothing that one command does not. (PocketBase never printed that link;
  it was c11n's own bootstrap. PocketBase's installer link, a superuser
  token, is disabled too.)
- **Public URL rule** (`config.ResolvePublicURL`, used by `serve` and
  `invite`). Set: it must be a bare http(s) origin, and a loopback host on
  the admin listener's port is refused at start-up (that listener has no
  review routes). Unset with a loopback `--http`: the origin is that
  listener, so a local run needs no URL setting and its http cookie is not
  Secure. Unset on any other bind: request Host, cookie Secure, as before.
- **Ports.** `serve --http` defaults to `127.0.0.1:8080` (PocketBase's
  default was 8090, the admin listener's address, so a bare `c11n serve`
  could not start).
