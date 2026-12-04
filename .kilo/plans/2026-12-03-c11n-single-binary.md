# c11n: Single Go binary (replace Caddy) — Plan

> **For Hermes:** subagent-driven-development, Tom's workflow:
> - one branch for the phase (`feature/single-binary`), commit and push after every task
> - a skeptical review after each task; stop and ask Tom before a third review/fix round
> - one PR when the phase is done, using `gh`
> - agent git identity `agent.<role>@hfdf.io`
>
> **Definition of done (ADR 0007):** every test leg that CI runs passes in the
> controller: unit, `check:*`, chart, and e2e for `vite`, `go` and `realworld`.

**Why:** `docs/assessment/2026-12-03-caddy-vs-go-server.md` (Option C).
**Go-ahead:** Tom, 2026-12-03: "Go ahead and make the changes, then run all tests."

## Decisions

| # | Decision | Status |
|---|---|---|
| D1 | Option C: one Go binary (`server/`, binary `c11n`) embeds PocketBase as a library, does the proxy, the gate, the injection and the static files. Caddy, the Caddyfile, xcaddy and `replace-response` are deleted (evergreen, no back-compat). | DECIDED (Tom's go-ahead) |
| D2 | PocketBase **0.40.6** as the Go library, JS SDK **0.28.x** (ADR 0003 mapping), Go **1.27.2** (`.tool-versions`). | DECIDED (spike 2026-12-03) |
| D3 | `pb_hooks` and `pb_migrations` stay in JS, loaded through `jsvm`. Porting them to Go is a later task, not this phase. | DECIDED by controller (lower scope, assessment step 4 deferred) — Tom may overrule |
| D4 | The gate keeps the JS session hook as the single source of truth: Go calls `/api/c11n/session` **in-process** (no network hop), with the headers Caddy's `forward_auth` sent, and relays its answer exactly as `forward_auth` did. The `/auth/renew` route stays. | DECIDED by controller (no behaviour change; e2e unchanged) |
| D5 | One workload. Restarting it restarts the database (seconds). Port 8080 is public; port 8090 is the raw PocketBase mux (admin UI, superuser API), never reachable from the review host. | DECIDED (accepted with Option C) |
| D6 | `/__c11n/pb/*` becomes an **allow-list** (the routes the overlay and the e2e/API clients actually use). The known token-minting routes still answer 403; anything else 404. | DECIDED (assessment §3) |
| D7 | Injection is decided by the **response** `Content-Type: text/html`, matches `</head>` case-insensitively, falls back to before `<body`, then to the end of the document. Streaming, without buffering the whole body. | DECIDED (assessment §5) |

## Tasks

### T1: PocketBase 0.40.6 + JS SDK 0.28.x, on the current architecture — Agent Backend
Bump the stock PocketBase binary (tools.env version + sha256s, `deploy/pocketbase/Dockerfile`), the SDK
(`packages/overlay/package.json`, exact pin), `check-pins.mjs` mapping, ADR 0003 pin line. Read the
PocketBase 0.40.x CHANGELOG for JS-hook and migration breaking changes and fix any. Gate: unit, every
`check:*`, e2e `vite` + `go` green. Isolates upgrade regressions from the architecture change.

### T2: `server/` Go binary + local stack — Agent Backend
- `server/go.mod` (module `github.com/huffduff/c11n/server`), `cmd/c11n/main.go` mirroring PocketBase's
  `examples/base` CLI (serve, superuser, migrate; `--hooksDir`, `--migrationsDir`), `jsvm` + `migratecmd`.
- `internal/...`: config (env, validated at start-up, fail fast), router (the Caddyfile's routes, in the
  same order, readable top to bottom), gate (D4), PocketBase mount + allow-list (D6), reverse proxy
  (`httputil.ReverseProxy`, `Rewrite` + `SetXForwarded`, websockets, upstream TLS verify/insecure),
  header policy (cookie strip, Set-Cookie rename, CSP strip, Authorization from the FIRST `c11n_session`
  cookie, client `X-C11n-*` dropped, `Cache-Control: private, no-store` where the Caddyfile set it),
  streaming injection (D7), static overlay and sign-in dirs, admin listener (D5).
- Go unit tests (`go test -race`) for each piece.
- `scripts/stack.sh`, `tools-lib.sh`, `fetch-tools.sh`, `tools.env`, every `scripts/check-*.mjs` that
  spawns PocketBase, and e2e specs that assert Caddy internals (the `smoke` env matrix) move to the
  `c11n` binary. Caddy is removed from the local path and `deploy/Caddyfile` is deleted.
- New e2e specs: `</HEAD>`, no `</head>`, a non-HTML navigation keeps its `Content-Length`, an unknown
  PocketBase route through `/__c11n/pb` is 404.
- Gate: Go tests, unit, every `check:*`, e2e `vite` + `go` + `realworld` green.

### T3: Packaging — Agent DevOps
One image (`deploy/c11n/Dockerfile`: overlay stage, Go build stage, non-root runtime with overlay,
sign-in page, hooks, migrations), compose (dev), Helm chart with one StatefulSet + Services + one
NetworkPolicy (snapshots regenerated, `check-chart.mjs` updated), cluster scripts, CI (`server` job:
vet + test -race; e2e job builds the binary; docker job builds one image), `release.yml`,
`check-image-context.sh`, `.dockerignore`. Gate: chart lint + `check:chart` + kubeconform (if installed),
`check:pins`, actionlint if available; image build verified on the closedcloud cluster if feasible.

### T4: Docs — Agent Docs (parallel with T3, docs only)
ADR 0011 "One c11n binary" (amends 0002 mechanism, 0003 pins/hooks host, 0005 packaging, 0006
`forward_auth` → in-process gate), `docs/architecture.md`, runbook, quickstart, README, `e2e/README.md`,
`packages/signin/README.md`, dogfood plan Q4 → resolved.

## Baseline

Full controller run of every leg on `main` (065918b), 2026-12-03:
- PASS: npm ci, check:pins, typecheck, build, unit, fetch-tools, go fixture tests, all eight
  `check:*`, chart lint, check:chart, kubeconform, image-context.
- e2e: vite 228 passed / 4 failed / 18 skipped; go 234 / 4 / 12; realworld 12 / 1.
- **Every failure is a `*-webkit` project** (errors.spec.ts ×3, mobile.spec.ts ×1): this host is
  missing WebKit's system libraries (libgtk-4, gstreamer, …; no sudo). Environment, not code. CI
  installs them (`playwright install --with-deps`). WebKit legs must be verified elsewhere (CI, or a
  Playwright container on the closedcloud cluster).

## Results

- **T1** (770aede, c09165e): controller re-ran every leg on c09165e. All non-e2e legs PASS. e2e:
  vite 228/4 failed/18 skipped, go 234/4/12, realworld 12/1 — the identical webkit-only set as the
  baseline; no chromium regression. Review: REQUEST_CHANGES (check-pins lost the exact-SDK assertion,
  e2e pin unchecked) → fixed in 3066eb0.
- **T2a** (a72b9e9..ab4ed1b, bce692d tidy): `server/` binary. Controller: gofmt/vet/test -race green.
  Security review round 1: no gate bypass found (path-trick matrix, absolute-form, CONNECT, OPTIONS);
  REQUEST_CHANGES for: realtime subscribe POST missing from the allow-list (live comments dead, no e2e
  covered it), HTML-unaware injection marker scan, 206 injected, client X-Forwarded-Proto reaching hooks,
  multi-line Cookie collapsed, symlinks escaping static roots, a no-op SSE test.
- **T2b** (3066eb0, 26be2b5, 66f8f88): stack/check scripts/e2e on the binary; Caddyfile deleted; new
  proxy-injection spec. Subagent e2e: vite 235/4/18, go 241/4/12, realworld 12/1 (webkit-only failures).
  Fixed the realtime POST allow-list gap found by its own e2e run.
- **Review round 1 fixes** (68e5d3f, 968c03b, a6e9173): HTML-aware streaming state machine, 206 guard,
  X-Forwarded scrub at the edge, multi-line Cookie, symlink containment, SSE test fails instead of
  hanging, empty 403/404 bodies, realtime-through-proxy e2e. Subagent e2e: vite 236/4/18, go 242/4/12,
  realworld 12/1 (webkit-only).
- **T3** (7bd9cdb..9fadc77, merged dd96c3e): one image, compose, chart 1.0.0 (one StatefulSet, 3
  Services, 1 NetworkPolicy), CI server job, release one image, cluster scripts. Local: helm lint,
  check:chart, kubeconform, check:pins 19/19, image-context, actionlint. Cluster (k3s arm64): pod Ready,
  uid 65532, read-only rootfs, 0 restarts, Traefik serves sign-in 200 / gates `/` 401, PVC Retain
  proven, roll = ~12 s sign-in unavailability. External e2e (chromium go): 222 passed / 1 failed / 30
  skipped — sessions.spec.ts:41 (2 pins vs 1), passes locally → root-cause task.
- **Cluster-only failure** (91dec34): test race, not a product bug — the spec counted pins before the
  overlay's list load painted (toolbar renders first), plus a rarer seed-before-subscribe race. Proven
  with a 10 ms pin sampler + network log; one list GET, one subscribe POST, distinct seqs (no duplicate
  delivery). Spec now uses its own path, waits for the settled count and the subscribe 204. 10/10
  repeats on the cluster and locally.
- **T4 docs** (4c49ecb..0e2756d, merged 9c4f669): ADR 0011, amendments 0002/0003/0005/0006, architecture,
  runbook, quickstart, README, comment sweep.
- **Review round 2**: APPROVED; follow-ups fixed (67da0eb, e16ef24): SSE tests fail in 5-15 s instead of
  hanging, dotfiles behind symlinks 404, EOF inside an unfinished token closes the construct first,
  inject reader reuses its buffer and keeps scanned bytes on error. No third round was needed.
- **Controller fix** (92f4fdd): check:pb-concurrency still read the deleted deploy/pocketbase/Dockerfile
  (T3 never ran it; T2b ran before T3).

### Final controller verification (e16ef24 + 92f4fdd)

- PASS: npm ci, check:pins, typecheck, build, unit (363), fetch-tools, server go vet + go test -race,
  go fixture tests, all eight `check:*` (pb-concurrency re-run on 92f4fdd), helm lint, check:chart,
  kubeconform, image-context, actionlint.
- e2e chromium (local native stack): vite 236 passed / 18 skipped, go 242 / 12, realworld 12; the only
  local failures are the 9 webkit launch failures (host libs).
- e2e webkit (WebKit in a Playwright `run-server` pod on the cluster, `PW_TEST_CONNECT_EXPOSE_NETWORK=
  <loopback>` tunnelling to the local stack): vite 4/4, go 4/4, realworld 1/1.
- Cluster (k3s arm64, image `c11n@sha256:178616b6…` from e16ef24, NetworkPolicy on): external e2e
  chromium 224 passed / 30 skipped (external-mode skips) / 0 failed; webkit 4/4.
- Known limit seen on the long-lived cluster DB: `/api/c11n/members` caps at 500 rows (ADR 0006,
  accepted); after many full runs the members spec can miss a fresh user. Pruned test users once.
