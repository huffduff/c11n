# c11n — stakeholder review for web projects

c11n (pronounced "collaboration") lets stakeholders view a web project in
development, ask questions, and leave comments pinned to the exact elements
they're talking about — **without the reviewed site shipping a single line of
c11n code**.

## How it works

One Go binary (`c11n`) sits in front of the site under review. It embeds
PocketBase as a library, gates every request on an httpOnly session cookie,
and injects one `<script>` tag into every HTML page. That script mounts a Vue 3
overlay (inside a shadow DOM, so styles never collide) with a comment toolbar,
element pins, and a discussion sidebar. PocketBase stores users, comments, and
replies and pushes realtime updates over SSE.

```
stakeholder ──▶ c11n binary (public :8080)
                 ├── /               ▶ your site (dev server, preview, staging)
                 │                     + injected <script src="/__c11n/overlay.js">
                 ├── /__c11n/*       ▶ overlay bundle (static)
                 ├── /__c11n/pb/*    ▶ embedded PocketBase (auth, comments, realtime SSE)
                 └── /__c11n/auth/*  ▶ sign-in page + claim/logout/renew
               (admin :8090: raw PocketBase mux — never on the review host)
```

Same-origin by construction: no CORS, no third-party cookies, SSE just works.

## Repo layout

- `cmd/c11n/`, `internal/` — the `c11n` Go binary: config, proxy, session gate,
  injection, static files, PocketBase embedded, and c11n's hooks and schema as
  Go (`internal/hooks`, `internal/migrations`)
- `packages/overlay/` — Vue 3 overlay, built as a single IIFE bundle and
  embedded in the binary (`embed.go`)
- `packages/signin/` — the static sign-in page at `/__c11n/auth/`, embedded in
  the binary (`embed.go`)
- `deploy/` — the one image (`deploy/c11n`), Docker Compose (dev) and the Helm
  chart
- `examples/demo-vue/` — demo Vue Router app to review
- `docs/` — [architecture](docs/architecture.md), [quickstart](docs/quickstart.md)

## Quick start

```bash
cd deploy
cp .env.example .env   # point C11N_UPSTREAM at the site to review
docker compose up --build
# open http://localhost:8080; the admin UI (dev only) is on :8090
```

See [docs/quickstart.md](docs/quickstart.md) for user setup and details.

## Development

```bash
asdf install          # nodejs and golang from .tool-versions
npm install
npm run build         # builds packages/overlay → dist/overlay.js (the Go build embeds it)
npm test
go test ./...         # the binary: config, gate, proxy, injection (needs the build above)
```

`scripts/fetch-tools.sh` builds `.tools/c11n`; `scripts/stack.sh up` runs the
whole stack natively (public 18080, admin 18090), which is what `npm run e2e`
drives.

## Status

🚧 **Not yet in use on a client project.** The single-binary architecture
landed 2026-12-03 (ADR 0011): PocketBase embedded in the `c11n` binary, which
also does the proxying, the session gate and the injection. The full-stack e2e
suite (ADR 0007) is the definition of done, and the dogfood run is Phase 8 of
the working plan.

- **Working plan:** `.kilo/plans/2026-11-25-c11n-dogfood.md`. The target is
  dogfooding on one client project.
- **Decisions:** [`docs/adr/`](docs/adr/README.md)
- **History:** the 2026-08-19 reboot plan is in `.kilo/plans/archive/`. The
  iframe/Go prototype before it is in git history.

## License

MIT
