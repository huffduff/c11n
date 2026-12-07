# ADR 0011: One c11n binary — PocketBase embedded, proxy and gate in-process

**Status:** Accepted 2026-12-03 (Tom: "Go ahead and make the changes, then
run all tests"). Supersedes the mechanism in ADR 0002 and the packaging in
ADR 0005; amends ADR 0003 (PocketBase as a library) and ADR 0006 (the gate is
in-process). Those ADRs keep their text with a dated amendment note.

## Context

Caddy (built with the third-party `replace-response` plugin, via `xcaddy`) was
the proxy from Phase 1. It was the right call then: one script tag, a bundle,
and a PocketBase proxy in about 20 lines of Caddyfile. From Phase 3 it stopped
being a delivery mechanism and became a policy engine written in config, split
across two runtimes joined by HTTP — the gate's decision in
`pb_hooks/identity.pb.js`, its enforcement in the Caddyfile.

The 2026-12-03 assessment
([`docs/assessment/2026-12-03-caddy-vs-go-server.md`](../assessment/2026-12-03-caddy-vs-go-server.md))
measured that split. Option C — one Go binary that embeds PocketBase as a
library and does the proxying itself — was recommended and accepted. The
existing e2e suite is black-box HTTP and browser tests, so it works as the
conformance suite for the swap; that is why the swap was done now, before
Phase 7 adds a third identity surface.

## Decision

D1–D7 are the plan's decisions
([`.kilo/plans/2026-12-03-c11n-single-binary.md`](../../.kilo/plans/2026-12-03-c11n-single-binary.md)):

| # | Decision |
|---|---|
| D1 | **Option C.** One Go binary, `c11n` (`server/`, binary `c11n`), embeds PocketBase as a library and does the proxy, the session gate, the injection and the static files. Caddy, the Caddyfile, `xcaddy` and `replace-response` are deleted — evergreen, no back-compat. |
| D2 | PocketBase **0.40.6** as the Go library (`server/go.mod`), PocketBase JS SDK **0.28.2** (exact, `packages/overlay/package.json`), Go **1.27.2** (`.tool-versions`). ADR 0003's pin mapping and `scripts/check-pins.mjs` still hold. |
| D3 | `pb_hooks` and `pb_migrations` stay in JavaScript, loaded through PocketBase's `jsvm`. Porting them to Go is a later task, not this phase. The goja hazards (the `$app.store()` rule, per-runtime `require`) therefore remain. |
| D4 | The gate keeps the JS session hook as the single source of truth. Go calls `/api/c11n/session` **in-process**, with the headers `forward_auth` sent, and relays its answer exactly as `forward_auth` did (2xx continues with `X-C11n-User` / `X-C11n-Role`; anything else is relayed verbatim). The `/__c11n/auth/renew` route stays for now. |
| D5 | **One workload.** Restarting it restarts the database (seconds). The public listener is `--http` (8080 in the image); `C11N_ADMIN_ADDR` (8090) is the raw PocketBase mux (admin UI, superuser API), never published by the review Ingress. The two addresses must differ or the binary refuses to start. |
| D6 | `/__c11n/pb/*` is an **allow-list** of the routes the overlay and the e2e/API clients actually call, each with its methods. The known token-minting routes still answer 403; anything else is 404. |
| D7 | Injection is decided by the **response** `Content-Type: text/html`, matches `</head>` case-insensitively, falls back to before the first `<body`, then to the end of the document. Streaming, without buffering the whole body. |

### The public listener's route table

`server/internal/proxy/routes.go` reads top to bottom, in this order. Every
route's policy is inline, which replaces the Caddyfile's readability (the
assessment's point 3 under "Where Caddy genuinely helped").

| # | Path | Behaviour |
|---|---|---|
| 0 | any | Client-supplied `X-Forwarded-*` / `Forwarded` are scrubbed; the edge sets them from the connection. |
| 1 | `/__c11n/pb/_` and below | 404, always, with no hint that PocketBase is there. |
| 2 | every remaining path except `/__c11n/auth/*` | In-process session gate: calls the JS `/api/c11n/session` hook; 2xx continues, anything else (302 to the sign-in page for HTML, 401 for APIs) is relayed verbatim. |
| 3 | `/__c11n/auth/magic` | Static 302 to `/__c11n/auth/?reason=legacy`; never reaches PocketBase, whose request log would store the `?t=` token. |
| 4 | `/__c11n/auth/{claim,logout,renew}` | Rewritten to the hook routes `/api/c11n/auth/{…}`, outside the gate; `Cache-Control: private, no-store`. |
| 5 | `/__c11n/auth/*` | Static sign-in page (embedded from `packages/signin`), public, `private, no-store`. |
| 6 | `/__c11n/pb/*` | Allow-list; token-minting routes 403; unknown routes 404; `Authorization` set from the first `c11n_session` cookie (a client header is overwritten); `private, no-store`. |
| 7 | `/__c11n/*` | Overlay bundle (embedded from `packages/overlay/dist`). |
| 8 | everything else | Reverse proxy to `C11N_UPSTREAM` with the header policy and streaming HTML injection. |

Two listeners, one process:

- **Public** (`--http`, default `127.0.0.1:8080`, `0.0.0.0:8080` in the
  image): the table above. The review Ingress's only backend.
- **Admin** (`C11N_ADMIN_ADDR`, default `127.0.0.1:8090`, `0.0.0.0:8090` in
  the image): the raw PocketBase mux
  at its normal root paths — admin UI, superuser API and every PocketBase
  route. Reachable with a port-forward, or through the opt-in admin Ingress;
  the chart's NetworkPolicy admits 8090 only when that Ingress is enabled.

The binary's CLI is PocketBase's own (`serve`, `superuser`, `migrate`), so the
break-glass commands in the runbook keep working against the embedded database,
plus `c11n invite` (ADR 0006). `serve --http` defaults to the public port,
not PocketBase's 8090, so a bare `c11n serve` starts (amended 2026-12-07).

### The header policy on proxied responses

Unchanged in intent from the Caddyfile, now Go code
(`server/internal/proxy/{upstream,headers}.go`):

- `c11n_session` is stripped from the `Cookie` header sent upstream; the
  upstream's own cookies pass through.
- An upstream `Set-Cookie` for `c11n_session` is renamed to `c11n_blocked`, so the
  reviewed app cannot replace the session.
- Upstream CSP headers are removed.
- `Accept-Encoding: identity` is sent upstream, so injection sees plaintext.
- Client `X-Forwarded-*` / `Forwarded` are discarded, then set from the
  connection; `X-C11n-User` / `X-C11n-Role` come from the gate.
- Injection runs only on `Content-Type: text/html`. 206/`Content-Range`,
  HEAD, 204, 304 and compressed responses pass through untouched.

### The trust boundary is unchanged

This ADR changes the mechanism, not ADR 0002's boundary. The proxy still
authenticates every request for the reviewed site before anything is served;
identity still lives in an httpOnly cookie the reviewed app cannot read or
replace; the reviewed app is still inside the boundary for in-session actions,
and third-party scripts it loads are still the residual risk. The admin UI is
still off the review host.

## Consequences

- **A deploy restarts the database.** One workload means an upgrade is a pod
  replacement: roughly 12 seconds of sign-in unavailability measured on k3s
  during the packaging task (the old pod is deleted before the new one is
  ready). Once the public listener binds, readiness is the static sign-in page
  and does not depend on the database, so sign-in returns while migrations
  finish. This replaces ADR 0005's 2026-11-26 zero-downtime proxy roll; the
  trade is one workload instead of two, one image instead of two, and one
  NetworkPolicy instead of two (the Service count is the same).
- **We own proxy correctness.** The assessment's list is the acceptance
  surface. Go unit tests (`go test -race`, CI `server` job) cover: the gate on
  every non-public route (including that it drops forged `X-C11n-*` and relays
  a non-2xx verbatim), identity-route rewrites, the legacy magic link never
  reaching PocketBase, the allow-list and methods, token-minting routes
  forbidden, unknown routes 404, `Authorization` from the first cookie
  (including across multiple `Cookie` lines), the upstream header and
  `Set-Cookie`/CSP policy, response-type-based injection (`</HEAD>`, missing
  `</head>`, split markers, one-byte chunks, large bodies), HEAD/204/304 and
  partial content not injected, compressed HTML untouched, websocket
  tunnelling, SSE, upstream TLS verify/insecure, and the two-listener config
  guard. `scripts/check-pb-concurrency.mjs` and `check-revoke-race.mjs` still
  run the JS hooks at load. The e2e suite (specs unchanged) is the
  cross-runtime check: `smoke`, `topology`, `proxy-injection`,
  `proxy-auth-block`, `upstream-compat`, `upstream-cookie`, `hardening`,
  `token-logs`, `latency`, `realtime-through-proxy`, and the identity and
  permissions specs run against the binary on both fixtures and the realworld
  probe.
- **Go 1.27 requires PocketBase >= 0.40.** PocketBase 0.39.11 built with
  go1.27 crashes on the first JS migration (`fatal error: stack overflow` in
  `Collection.UnmarshalJSON`); 0.40.6 fixes it and declares `go 1.27`. The
  binary therefore pins 0.40.6, and the JS SDK moves with it under ADR 0003's
  mapping. A future Go bump has to be checked against PocketBase first.
- **Hooks are still JavaScript.** The gate is cheaper (no HTTP hop, no
  PocketBase fan-out per asset), but the goja hazards remain until the hooks
  are ported: the `$app.store()` primitives-only rule is still enforced by
  `check-pb-concurrency.mjs`, and a hook bug still kills the process. Porting
  them to Go is deferred, one file at a time, starting with identity.
- **Deny-list becomes allow-list.** A future PocketBase route is unreachable
  until someone adds it with a caller, instead of passing through until
  someone notices. The cost is that adding an overlay call may need an
  `allowlist.go` entry; the entry names its source.
- **`forward_auth`'s `Set-Cookie` limitation is gone, but the renew route
  stays.** The gate could now set a renewed cookie on the response it already
  writes. ADR 0006 keeps `/__c11n/auth/renew` for now to avoid changing the
  session flow in the same phase; folding renewal into the gate is a separate
  decision.
- **One image, fewer pins.** `deploy/c11n/Dockerfile` builds the overlay, the
  Go binary and bakes in the hooks, migrations, sign-in page and overlay. The
  Caddy image, the PocketBase release zip, the plugin commit pin, the setcap
  workaround and the Caddy pin-drift checks are gone.
- **Chart 1.0.0 is a breaking values change.** One StatefulSet, one image, no
  `caddy.*` or `pocketbase.*` image values; no 0.x values file installs
  unchanged.
