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

(filled in by the controller after each task)
