# Assessment: did Caddy simplify c11n, or complicate it?

_2026-12-03, after PR #15 (Phase 6) merged. Asked by Tom: "We built this to use
Caddy. Did that simplify or complicate things vs just being a Go web server?"
Analysis only, no code changed. Evidence tags: **[src]** read in the tree at
`065918b`, **[git]** commit history, **[plugin src]** read in
`caddyserver/replace-response@80962887`, **[unverified]** a claim that needs a
spike before anyone relies on it._

## Short answer

**Caddy simplified Phases 1–2 and has complicated everything since Phase 3.**

At the start c11n was "inject one script tag, serve a bundle, proxy
PocketBase". That is about 20 lines of Caddyfile with zero code, and it was the
right call. Phase 3 (ADR 0002 re-affirmed, ADR 0006) made **the proxy the
security boundary**. From then on Caddy stopped being a delivery mechanism and
became a policy engine written in config. The identity design is now split
across two runtimes that talk over HTTP, and most of the complexity added since
Phase 3 comes from that split rather than from the product.

The useful comparison is not "Caddy vs a hand-written Go server". It is
**"Caddy + PocketBase-with-JS-hooks (two processes, three languages)" vs
"one Go binary that embeds PocketBase as a library and does the proxying
itself"**. PocketBase is a Go framework. Today we use it as a prebuilt binary
and extend it in goja JavaScript, which is the weaker way to use it.

**Recommendation (needs Tom's call, it reverses part of ADR 0005):** move to a
single Go binary (Option C below), after a short spike, before Phase 7 adds a
third identity surface (agent bearer tokens) to the Caddyfile. The project is
greenfield and the 29 e2e specs (214 tests) are black-box HTTP/browser tests,
so they work as a ready-made conformance suite for the swap. That is the main
reason to do it now and not later.

## What Caddy actually does for us today

`deploy/Caddyfile` is 186 lines **[src]**. Removing the comments, it does this:

| Job | Caddy feature | Note |
|---|---|---|
| Inject `<script>` before `</head>` | `replace` (third-party plugin, stream mode) | needs `Accept-Encoding: identity` upstream |
| Serve overlay bundle and sign-in page | `file_server` | |
| Proxy PocketBase under `/__c11n/pb/` | `reverse_proxy`, `flush_interval -1` for SSE | |
| Proxy the reviewed site | `reverse_proxy`, websocket upgrade (Vite HMR) | |
| Session gate on every request | `forward_auth` → PocketBase `/api/c11n/session` | one extra HTTP hop per request |
| Cookie → `Authorization` on `/__c11n/pb/*` | `header_up` | |
| Strip `c11n_session` from upstream `Cookie`; rename upstream `Set-Cookie` | `header_up` / `header_down` regex | |
| Block PocketBase token-minting routes | `path_regexp` **deny-list** → 403 | |
| Identity route rewrites, legacy `/magic` redirect, admin UI 404 | `rewrite`, `redir`, `respond` | |
| `Cache-Control: private, no-store` on HTML and identity | `header` with deferred `>` ops | |

What we **don't** use: automatic HTTPS (TLS terminates at the ingress, ADR
0005), the admin API (`admin off`), HTTP/3, on-demand certs, multi-site config.
Caddy's main selling points are all unused here. We're using it as a
programmable reverse proxy, and that's the part a Go binary gets from the
standard library (`net/http/httputil.ReverseProxy`).

## Where Caddy genuinely helped

Credit where it's due:

1. **Time to first working demo.** `85aa57b` got injection, same-origin
   PocketBase and HMR working with no code. That proved the proxy bet (the
   2026-11-25 assessment, bet 1) cheaply.
2. **Edge cases come for free.** Websocket upgrade, SSE flushing, hop-by-hop
   headers, `X-Forwarded-*`, timeouts and range requests are battle-tested, and
   we wrote none of it.
3. **The security posture is readable in one file.** A reviewer can see every
   route and its gate in the Caddyfile. That has real value, and the Go option
   has to keep it (see "What Option C must preserve").
4. **Stateless edge.** ADR 0005's split lets the proxy roll with no outage. See
   below for how much that is actually worth.

## Where Caddy complicated things (evidence)

### 1. Identity is split across two runtimes joined by HTTP

The gate's *decision* is made in `pb_hooks/identity.pb.js` (1,056 lines,
9 routes **[src]**). The gate is *enforced* in the Caddyfile: the cookie becomes
`Authorization`, `c11n_session` is stripped, token routes are blocked, cache
headers are set. Each security invariant has a JS half and a Caddyfile half,
and neither half can be unit-tested against the other. Only the e2e suite sees
both, which is why so many review rounds were needed to close these gaps
(29 of 177 commits are review-round fixes **[git]**; not all of them are
proxy-related).

### 2. `forward_auth` shaped the session design

- **No `Set-Cookie` relay.** `forward_auth` copies only the headers named in
  `copy_headers`. A session can't be renewed inside the gate, so 6.9 needed a
  separate `/__c11n/auth/renew` route and an extra overlay round trip per page
  load (ADR 0006, "Why a renewal route, not the gate"). In-process, the gate
  sets the renewed cookie on the response it already writes.
- **An extra HTTP hop on every request**, including every JS chunk, image and
  HMR request of the reviewed app, each one going into the single-replica
  PocketBase. That fan-out is what turned the goja `$app.store` bug into a
  process kill (`7ba5117`: about 100 concurrent `GET /api/c11n/session` killed
  PocketBase). The root cause was the JS hook runtime, not Caddy, but the gate
  design turns every page view into N concurrent hook calls.

### 3. The token-route block is a deny-list (fails open)

`@token_minting` lists 12 PocketBase auth actions by regex **[src]**. If a
future PocketBase adds a token-returning route, it passes straight through
until someone notices. An allow-list (only the record routes and
`/api/c11n/*` the overlay actually calls) fails closed. **Fair point:** Caddy
could express an allow-list too. It's a choice we made, and the path-matcher
ergonomics pushed us towards it. In Go, an allow-list is the natural shape
(register only the routes you mean to expose).

### 4. The plugin, and the build chain it forces

- `replace-response` has **no tagged releases**, so it's pinned to a commit
  sha (`scripts/tools.env`).
- Using a plugin means building Caddy with `xcaddy`, which means **we already
  need a Go toolchain** (`.tool-versions`, `fetch-tools.sh`, CI). "Avoid Go
  by using Caddy" was never on the table.
- Build-chain bugs that existed only because of this: the CI cache restored a
  Caddy without the plugin (`fea910f`, cache key now includes the module
  list), a SIGPIPE race in `caddy list-modules | grep` (`fetch-tools.sh`
  comment), and the official image's file capability crash-looping under
  `drop: [ALL]` (`145592a`). Pin-drift checking between Dockerfile,
  `tools.env` and `.tool-versions` is part of what `check-pins.mjs` (241
  lines) exists for.

### 5. Injection is string replacement, keyed on the request

- It needs `header_up Accept-Encoding identity`, so the upstream never
  compresses (load-bearing; pinned by `topology.spec.ts`).
- It matches the literal, case-sensitive `</head>`. A page with `</HEAD>`, or
  one that omits the optional `</head>` tag (valid HTML), gets no overlay. No
  spec covers either case **[src: quirks.html has a lowercase `</head>`]**.
- It's selected by the **request's** `Accept: text/html`, not the response
  `Content-Type`. Any browser navigation, including one to a PDF or a
  download, goes through the stream transformer and loses its
  `Content-Length` **[plugin src: `replaceWriter.WriteHeader`]**.
  **Fair point:** the plugin does support a response `match { header
  Content-Type text/html* }` in stream mode **[plugin src]**, and `re
  "(?i)</head>"` exists, so these two are fixable inside Caddy. The
  Caddyfile comment that says a response matcher "would never fire" is about
  the `header` directive, not `replace`.

### 6. Caddyfile dialect friction

Each of these cost at least one debugging loop, and each is now a warning
comment in the Caddyfile **[src]**:

- `{$VAR:default}` treats an empty variable as set, which breaks config load.
  Compose and `stack.sh` have to guard against it.
- Upstream TLS mode is selected by `import upstream_tls_{$C11N_UPSTREAM_TLS}`,
  an indirection through snippet names.
- `redir "/path" 302` without an explicit `*` treats the path as a matcher and
  redirects to the literal string "302".
- The `c11n_session` cookie strip can't delete the header conditionally, so
  it leaves an empty `Cookie:` header.
- Deferred `>` header ops are needed to override what the upstream sent.
- The admin API had to be switched off, because two instances on one host
  clobber each other on `:2019`.

None of these is serious alone. Together they're a second language with its
own pitfalls that only e2e can test (plus `caddy adapt` by hand).

### 7. Two workloads that can't fail independently in practice

ADR 0005's split gives Caddy replicas and zero-downtime rolls. But every gated
request goes through `forward_auth` to the **single** PocketBase replica.
When PocketBase is down, Caddy serves only the sign-in page and everything else
returns 401/502 (ADR 0005, Consequences). The HA you can actually observe is
"the sign-in page stays up during a database restart". In exchange we carry two
images, three Services, two NetworkPolicies, and the
`networkPolicy.ingressNamespace` footgun (site returns 504 while every pod is
Ready), which was hit for real on k3s (`899c351`, `7c1c3ee`) **[git]**.

### 8. The local stack and CI carry three processes

`scripts/stack.sh` is 865 lines **[src]**. Most of it handles fixtures and
ports, which stay with any design, but one service, one binary build, one set
of XDG dirs and the Caddy env plumbing go away.

## Options

### A. Keep the current design (Caddy + PocketBase binary + JS hooks)

Cheapest now. Fix the Caddy-fixable items: an allow-list instead of the
deny-list, `match { header Content-Type text/html* }` plus `re "(?i)</head>"`
on `replace`, and specs for `</HEAD>` and a missing `</head>`. The structural
costs (#1, #2, #7) stay, and Phase 7's bearer-only `/__c11n/agent/*` route adds
a third gate mode to the Caddyfile.

### B. Keep Caddy, move PocketBase to Go (embedded, hooks ported to Go)

Fixes the goja hazard class (`$app.store`, per-runtime `require`), makes hooks
typed and unit-testable, and keeps the proxy as it is. It doesn't fix #1, #2,
#4 or #7, and it still needs a Go build, so we'd own **two** Go builds
(xcaddy and the PocketBase app).

### C. One Go binary: PocketBase as a library + proxy + gate + injection (recommended)

```
c11n (one process, one container, one StatefulSet, replicas: 1)
 ├── /__c11n/auth/*   sign-in page (embed.FS), claim/logout/renew handlers
 ├── /__c11n/pb/*     allow-listed PocketBase routes (prefix stripped, Authorization from cookie)
 ├── /__c11n/*        overlay bundle (embed.FS)
 └── /*               gate (in-process) → httputil.ReverseProxy → upstream, HTML injection
```

What it removes:

- The `forward_auth` hop. The gate is a function call: no extra request per
  asset, and no PocketBase fan-out.
- The renewal route's reason to exist, since the gate can set the renewed
  cookie on the same response. (Whether to fold renewal into the gate is a
  separate decision; the route could stay for API clients.)
- The deny-list. Only the routes we register are reachable.
- The plugin, xcaddy, the Caddy image, the setcap workaround, Caddy pin-drift
  checks, `admin off`, and the Caddyfile env quirks.
- One image, one workload, the PocketBase↔Caddy NetworkPolicy, and the
  `C11N_PB_ADDR` plumbing.
- (Over time) the goja hooks. `jsvm.MustRegister` keeps the existing
  `pb_hooks` and `pb_migrations` running inside the Go binary, so they can
  be ported one at a time and not all at once (verified on 0.39.11, see
  "Spike result").

What it costs, honestly:

- **We own proxy correctness.** `httputil.ReverseProxy` handles websocket
  upgrades and flushes `text/event-stream`, but we write and test the
  `Host`/`X-Forwarded-*` policy, timeouts, upstream TLS modes and error pages.
  The existing `topology`, `upstream-compat`, `upstream-cookie`,
  `proxy-auth-block`, `hardening` and `token-logs` specs cover most of this
  already.
- **We own injection.** This is a better position (Content-Type-aware,
  case-insensitive, falls back to `<body>` or the start of the document, can
  decompress gzip/br if we ever want upstream compression), but it's code,
  not config.
- **The zero-downtime proxy roll is gone.** Every deploy restarts the
  database (seconds; SQLite, single writer). For a per-site review tool that's
  acceptable, but it reverses a gain stated in ADR 0005's 2026-11-26 revision.
  **This is the decision Tom has to make.** It still satisfies "one container
  per service": it's one service.
- **PocketBase's Go API churns between minors** (0.22→0.23 was a rewrite).
  The JS hook API churns too, and Go breakage shows up at compile time, not
  at runtime.
- **Mounting PocketBase under a prefix in a bigger mux.** PocketBase's own
  routes live at `/api/*` and `/_/`, which collide with a reviewed app's
  `/api`. The spike must confirm we can get PocketBase's handler
  (`OnServe` → `se.Router`, or building the mux ourselves) and mount it under
  `/__c11n/pb/` while our own top-level handler owns `/` (verified, see
  "Spike result").
  The admin UI `/_/` has to stay off the public listener (a second listener
  bound to localhost, reached with port-forward; verified, see "Spike
  result").
- **Review cost.** The Caddyfile's readability (point 3 under "helped") has
  to be replaced by one routing file (`routes.go`) that reads top to bottom
  the way the Caddyfile does, with each route's gate visible inline.

### D. Custom Go server without PocketBase

This is ADR 0003's escape hatch (`C11nBackend`). Not justified now: PocketBase
still earns its place (auth records, realtime, rules, migrations, admin UI,
backups). Option C keeps all of that.

## Spike result: mounting embedded PocketBase at `/__c11n/pb` (2026-12-03)

**Answer: yes.** It's verified on PocketBase 0.39.11 as a Go library, with the
repo's existing `pb_hooks` and `pb_migrations` loaded unchanged through
`jsvm.MustRegister`. This was a throwaway spike outside the repo, tested with
curl, not the e2e suite.

**How it works.** In `apis.Serve`, the `OnServe` finaliser calls
`Router.BuildMux()`, assigns `se.Server.Handler` and binds the listener.
`Server.Serve` only starts **after** the hook chain returns
(`apis/serve.go` L217–L310). So an `OnServe` hook that calls `se.Next()` first
can still take PocketBase's handler and wrap it:

```go
app.OnServe().BindFunc(func(se *core.ServeEvent) error {
    if err := se.Next(); err != nil { return err } // PocketBase builds its mux
    pb := se.Server.Handler
    top := http.NewServeMux()
    top.Handle("/__c11n/pb/", http.StripPrefix("/__c11n/pb", pb))
    top.Handle("/__c11n/pb/_/", http.NotFoundHandler()) // no admin UI on the review host
    top.Handle("/", reviewedSiteProxy)                  // gate + inject + ReverseProxy
    se.Server.Handler = top
    go http.Serve(adminLoopbackListener, pb)            // admin UI: port-forward only
    return nil
})
```

**Observed** (the upstream was a static server that also serves its own
`/api/thing.json`):

| Request | Result |
|---|---|
| `GET /__c11n/pb/api/health` | 200, PocketBase |
| `GET /__c11n/pb/api/collections/comments/records` (no auth) | 200, empty list (rules apply as today) |
| `GET /__c11n/pb/api/c11n/session`, no cookie, JSON / HTML | 401 / 302 to `/__c11n/auth/…` (hook runs) |
| `POST /__c11n/pb/api/c11n/auth/claim` with the bootstrap owner token | 200, `Set-Cookie: c11n_session=…`, `{"redirect":"/"}` |
| `GET /__c11n/pb/api/c11n/me` with that token as `Authorization` | 200, `role: owner` |
| `GET /__c11n/pb/api/c11n/session` with the cookie | 200 with `X-C11n-User` / `X-C11n-Role` |
| `GET /__c11n/pb/api/realtime` | SSE stream, `PB_CONNECT` event |
| `GET /api/thing.json` | 200 **from the upstream**: no `/api` collision |
| `GET /api/health` (PocketBase's root path) | 404 **from the upstream**: PocketBase isn't at the root |
| `GET /__c11n/pb/_/` | 404 |
| `GET /_/` on the loopback admin listener | 200, admin UI |

**Findings the spike surfaced:**

- **Go 1.27 (our `.tool-versions` pin) can't build it.** With PocketBase
  0.39.11 compiled under go1.27.2, the first JS migration crashes the process
  with `fatal error: stack overflow`: infinite recursion in
  `core.(*Collection).UnmarshalJSON` (`collection_model.go:543`) through the
  json-v2-backed `encoding/json`. Setting the module's `go` directive to
  1.25.0 does not help. The same code built with **go1.26.0** works (and so
  does go1.25.0, PocketBase's own `go.mod` floor). The c11n binary therefore
  would have to pin a Go 1.26 toolchain on 0.39.11.
  **Re-tested with PocketBase v0.40.6 (the latest release; there is no
  0.43.0) on go1.27.2: works.** v0.40.6's `go.mod` declares `go 1.27`, and
  `Collection.UnmarshalJSON` now unmarshals into a locally declared
  `type alias Collection`, which is the recursion fix. With all 17 repo
  migrations applied and the hooks unchanged, every row in the table above
  repeats on 0.40.6, and two comment creates through the prefix get `seq` 1
  and 2 with `editedAt` empty (the seq and immutable hooks run). So the move
  to one binary implies **bumping PocketBase to 0.40.x together with the JS
  SDK** (0.28.x targets the 0.40 server, per ADR 0003), not pinning an older
  Go. That bump is its own task, and the full e2e suite has to pass on it.
- PocketBase's startup banner and first-run installer link print
  root-relative URLs (`/_/`, `/api/`), which are wrong on the public listener.
  This is cosmetic: we create superusers from the CLI or the bootstrap hook.
- The hook's 302 builds `next=` from the path it sees, which after
  `StripPrefix` is PocketBase's own path. That doesn't matter for Option C,
  where the gate runs in-process on the original request, but it's a reminder
  that any hook reading the request path sees the stripped one.

Not tested yet: the overlay SDK end to end through the prefix (the e2e
suite), a realtime subscription carrying auth, file uploads, and the PocketBase
backup API.

## What Option C must preserve (acceptance)

- Every existing e2e spec passes unchanged against the new binary, run against
  both fixtures (Vite dev and the Go-served build) and the realworld probe.
  Specs that assert Caddy internals (for example a `caddy validate` step) get
  rewritten as behaviour checks, not deleted.
- Same public URL surface: `/__c11n/auth/*`, `/__c11n/pb/*`, `/__c11n/*`,
  same cookie name and flags, same `X-C11n-User`/`X-C11n-Role` upstream
  headers.
- Token-minting routes are still unreachable, now by allow-list, and
  `proxy-auth-block.spec.ts` gains a "an unknown PocketBase auth route is 404"
  case.
- New injection specs: `</HEAD>`, missing `</head>`, a navigation to a
  non-HTML response keeps its `Content-Length`.
- The Helm chart still renders on k3s/Traefik and ingress-nginx
  (`check-chart.mjs`), with one workload.
- `check-pb-concurrency.mjs` and `check-revoke-race.mjs` still pass.

## Proposed sequencing (if Tom picks C)

1. **Spike (throwaway, timeboxed):** embed PocketBase 0.39.11 with `jsvm`
   loading the current `pb_hooks`/`pb_migrations` unchanged. Mount it under
   `/__c11n/pb/`, put a `ReverseProxy` with naive injection on `/`, and run
   `smoke`, `topology` and `signin` specs against it. The mount and `jsvm` items
   are answered (see "Spike result"); what's left is the e2e run. If either fails, fall back to B or A.
2. ADR 0011 "One c11n binary", amending 0002 (mechanism, not the boundary),
   0005 (one workload) and 0006 (`forward_auth` becomes in-process).
   **Written only after Tom confirms.**
3. Build C behind the e2e suite: gate, allow-list, injection, static assets,
   chart, compose, `stack.sh`, CI. Delete the Caddy path in the same phase
   (evergreen, no back-compat).
4. Port the hooks from JS to Go one file at a time, identity first (it's the
   largest and the one the gate calls), with Go unit tests per route.
5. Then Phase 7. The agent bearer route becomes a mux branch, not a third
   Caddyfile gate mode.

## Open questions for Tom

1. Is losing the zero-downtime proxy roll (a deploy restarts the database for
   a few seconds) acceptable for a per-site review tool?
2. Port the hooks to Go as part of this (steps 3 and 4 together), or keep them
   in `jsvm` until they need to change?
3. Do the swap before Phase 7 (recommended), or finish Phase 7 on Caddy first?
