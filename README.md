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

### Overlay dev mode (HMR)

The embedded bundle needs a rebuild and a Go recompile for every overlay
change. For overlay work, run vite's dev server and start `serve` with
`--overlay-dev`, in front of a reviewed site served as a production build:

```bash
# 1. the reviewed site: examples/demo-vue, built and served by `vite preview`
npm run build -w examples/demo-vue
npm run preview -w examples/demo-vue   # http://localhost:4173, or the next free port it prints

# 2. the overlay's vite dev server
npm run dev -w packages/overlay        # vite on 127.0.0.1:5180, base /__c11n/

# 3. c11n in front of both
C11N_UPSTREAM=http://localhost:4173 go run ./cmd/c11n serve --overlay-dev
```

The reviewed site must not run its own vite dev server here (`npm run dev`,
port 5173) if it is a Vue app. A development build of Vue publishes a single
`globalThis.__VUE_HMR_RUNTIME__`, and whichever Vue loads last owns it. The
app's Vue loads after the overlay's, so overlay `.vue` updates reach the app's
Vue, which does not know the components, and are silently dropped. Both apps
also have a `src/App.vue`, which gets the same HMR id in each. A production
build of the app has no HMR runtime, so the overlay's is the only one. Rebuild
the app (step 1) to pick up changes to it; to work on the app itself, use the
embedded overlay (`serve` without `--overlay-dev`).

With `--overlay-dev`, `/__c11n/*` (except `pb/` and `auth/`) is proxied to vite on the
`--http` host at port 5180 (127.0.0.1 for a wildcard bind), HMR websocket
included, behind the same session gate. Pages get `/__c11n/src/main.ts` as a
module script instead of `overlay.js`, so `.vue` edits hot-reload in the
shadow root. The embedded `dist/` is ignored at runtime,
but it must still exist for the compile, because `go:embed` requires it.
Error-beacon stacks are empty in this mode, because the frame filter only keeps
`/__c11n/overlay.js`. It is independent of PocketBase's own `--dev` (SQL and
debug logging, on by default under `go run`).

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
