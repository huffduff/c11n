# End-to-end suite

The specs drive the real stack: the `c11n` binary (PocketBase embedded, the
public proxy, the overlay) and a demo upstream, started from `scripts/stack.sh`
(native binaries, no Docker). `global-setup.ts` wipes `.stack/pb_data`, brings
the stack up and reads `.stack/creds.json`; `global-teardown.ts` runs
`scripts/stack.sh down`.

## Run it

```bash
# 1. once per checkout: build .tools/c11n from server/ (go, pinned in .tool-versions)
scripts/fetch-tools.sh

# 2. the demo suite against both topologies (builds the overlay first)
npm run e2e

# or one fixture at a time
npm run e2e:vite
npm run e2e:go
npm run e2e:realworld
```

## Fixtures, one suite

The dogfood app is served by Vite in dev and by a Go backend in production
(ADR 0001), so the same generic suite runs against both of those topologies,
each with its own fresh stack. The third fixture is Phase 4's third-party
target (ADR 0009) and runs only the compatibility probe:

| `C11N_FIXTURE` | upstream | port | specs |
| --- | --- | --- | --- |
| `vite` (default) | `examples/demo-vue` via the vite dev server (HMR) | 15173 | all except `upstream-compat.spec.ts` |
| `go` | the built `examples/demo-vue/dist` via `examples/demo-go-server` | 15174 | all except `upstream-compat.spec.ts` |
| `realworld` | `mutoe/vue3-realworld-example-app` @ the pin, its own vite dev | 15175 | `upstream-compat.spec.ts` only |

`stack.sh` builds the SPA and the Go binary into `.stack/` for the `go`
fixture. Upstreams are otherwise interchangeable: the c11n config is identical,
and `specs/topology.spec.ts` holds the specs that only make sense for one side
(each skips on the other).

Each demo fixture runs as two Playwright projects: `<fixture>` for the suite
and `<fixture>-scrollbars` for `pin-placement.spec.ts` only. Headless Chromium
starts with `--hide-scrollbars`, and a page without a scrollbar has no gutter,
so `documentElement.clientWidth` would equal `window.innerWidth` — exactly the
distinction 6.2 clamps into. The second project drops that launch default, so
the pins are measured against a viewport that really excludes a scrollbar.

## The realworld fixture (Phase 4)

`C11N_FIXTURE=realworld` reviews the pinned `mutoe/vue3-realworld-example-app`
in its own Vite dev server. `scripts/tools.env` pins `REALWORLD_REPO`,
`REALWORLD_REF` (a full commit sha) and `REALWORLD_PNPM`; the app's API is
mocked in the browser by the probe from the checkout's own
`playwright/fixtures/*.json`, so nothing here calls the live demo API.

The checkout is used **read-only, at the pin**:

- `C11N_REALWORLD_DIR=/path/to/checkout` uses that tree, but only at
  `REALWORLD_REF` with no changes to tracked files. (A caller that already has
  a checkout — a CI job with its own cache, say — can pass it this way; a local
  run does not need to.)
- otherwise `stack.sh` shallow-clones the pin into
  `.stack/vue3-realworld-example-app`, and reuses a previous clone only after
  the same HEAD + clean-tracked-files check.
- `C11N_REALWORLD_ALLOW_DIRTY=1` downgrades those refusals to a loud warning,
  for someone deliberately probing a local change — a pass is then not evidence
  about the pin.
- dependencies come from `pnpm install --frozen-lockfile` at the pinned pnpm
  version through corepack. The install runs the app's own `prepare` script
  (simple-git-hooks), so it runs with `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1`, and a
  check afterwards refuses to continue if the install created or modified a
  hook in `.git/hooks` (hooks that were already there are the operator's and
  are left alone). The install stamp (manifests + lockfile hash) lives in
  `.stack`, never in the checkout; `node_modules` is the only thing written
  there.

`.stack/realworld.json` records the checkout path and the API origin the app's
own `.env` resolves, which is what the probe's mocks target. All three fixture
ports are preflighted like the others, and the upstream is plain http (as the
app's dev server is), so `C11N_UPSTREAM_TLS` stays `verify`.

`fetch-tools.sh` builds the binary with `go build -trimpath -o .tools/c11n
./cmd/c11n` in `server/` (needs `go`, pinned in `.tool-versions`; `asdf install`
if the shim says no version is set). PocketBase's version lives only in
`server/go.mod`; there is no release download and no Caddy build. To skip the
build, point `C11N_BIN` at a prebuilt binary — `scripts/tools-lib.sh` resolves it
the same way for every script. Re-running `fetch-tools.sh` is idempotent: Go's
build cache makes a no-op rebuild cheap.

`stack.sh up` refuses to start when 18090, 15173, 15174, 15175 or 18080 is already
listening — every fixture port, so a stack left behind by another fixture is
caught too — on 127.0.0.1 or ::1, and it will not adopt a foreign process. It
stops whatever it did start if any step fails, and the `go` fixture is built
before anything starts, so a build error leaves nothing running.

## CI

`.github/workflows/ci.yml` runs the suite as a matrix, one stack per leg:
`e2e (vite)`, `e2e (go)` and `e2e (realworld)`, all on the same job. The
`realworld` leg is the same steps as the demo legs — the fixture selects
`specs/upstream-compat.spec.ts` — plus a pnpm store/corepack cache keyed on
`scripts/tools.env`. The app is not checked out by a second `actions/checkout`:
`stack.sh` shallow-clones `REALWORLD_REF` into `.stack/` itself, which is the
path a local run takes and keeps the sha only in `scripts/tools.env`. The leg
asserts the pinned pnpm (`corepack pnpm@<REALWORLD_PNPM> --version`) before
the install runs, so a corepack/download regression fails early and visibly.

Failure artifacts differ on purpose: the demo legs upload
`playwright-report`/`test-results`/`.stack/*.log`; the realworld leg uploads
`.stack/*.log` only (`realworld-logs`) — its trace is off and the pinned
third-party app's report is not this repo's to keep (task 4.4). Its install
also runs with `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1` and the post-install check
refuses to continue if a `.git/hooks` file appeared or changed.

## This box: Playwright browsers

`PLAYWRIGHT_BROWSERS_PATH=/opt/hermes/tools` is exported here and points at an
older Chromium than `@playwright/test` expects. Run the suite with it unset:

```bash
env -u PLAYWRIGHT_BROWSERS_PATH npm run e2e
```

Do not bake this into `package.json` or the config: CI uses the normal browser
resolution and would break.

## Identity specs (Phase 3)

`specs/identity.spec.ts` covers the backend half of ADR 0006/0008: the
first owner via `c11n invite` (3.2), `POST /api/c11n/invite` (3.3), the magic-link claim
(3.4), `session`/`me`/`logout` (3.6) and password auth being off (3.9).
`specs/token-logs.spec.ts` proves no raw token reaches `_logs`,
`specs/claim-csrf.spec.ts` covers unfurlers and cross-origin claims, and
`specs/next-redirect.spec.ts` proves `next` cannot leave the origin.

Where those routes are reachable from has changed with the gate (3.8):

- `/__c11n/auth/` (the sign-in / "Continue" page) and `/__c11n/auth/claim` are
  **public**; the dogfood specs use the invite links as returned, through the
  proxy. `/__c11n/auth/magic` is the legacy GET path and is inert.
- `/api/c11n/session`, `/api/c11n/me`, `/api/c11n/invite` and the collections
  are **admin-listener-only** now. Fixtures and API-level specs call PocketBase
  on its own port (`pbUrl` in `.stack/creds.json`, the raw mux at
  `C11N_ADMIN_ADDR`): a bearer sent through the proxy is overwritten by the
  session cookie, and with no cookie the gate answers 401. `/__c11n/pb/*` is an
  allow-list (only what the overlay calls), so anything else there is 404.

`specs/identity-gate.spec.ts` is the gate and the overlay half: 302 vs 401, the
`next` parameter, the admin-UI 404, a forged bearer losing to the cookie, no
token in `localStorage`, logout, a session whose user was deleted, and the
invite UI into a fresh browser context. `specs/phase3-exit.spec.ts` is the whole
flow in one run (owner → team → client → comment → resolve).

Sign-in helpers, all in `fixtures.ts`:

- `signInAs(page, email?, role?)` — mints a magic link as superuser, opens it
  through the proxy, clicks "Continue to review", then waits for the authed
  toolbar.
- `openMagicLinkInPage(page, link, next?)` — the fragment-link browser flow,
  without minting.
- `claimInvite(request, link, opts?)` — the same POST the page makes, without a
  browser (`opts.origin` / `opts.contentType` for the CSRF specs).
- `sessionCookie(email, role?)` — the `c11n_session=…` header for API specs.
- `userToken(email)` — a bearer via the superuser impersonate endpoint.
- `cliInvite(email, role?)` — a link from the real `c11n invite` command
  against `.stack/pb_data`, the operator's path (local stack only).

The server never creates an owner or logs a sign-in link: the specs create
owners with `cliInvite(email, 'owner')`, as an operator would with
`kubectl exec … c11n invite --role owner`. Env knobs the specs rely on, all with production
defaults and overridden by `scripts/stack.sh` for the local stack:

| var | default | local stack |
| --- | --- | --- |

| `C11N_PUBLIC_URL` | a loopback `--http`, else request origin | `http://127.0.0.1:18080` (http, so the cookie is not Secure) |
| `C11N_LINK_TTL_HOURS` | 72 | 72 |
| `C11N_SESSION_TTL_DAYS` | 365 | 365 |
| `C11N_INVITE_RATE_PER_HOUR` | 30 | 30 |

The session cookie is `Secure` unless the public URL is `http://`: explicitly,
or derived from a loopback `--http` (unset on any other bind, or https: Secure). The local stack sets an http public URL, so
`identity.spec.ts` asserts the flag absent on both sign-in and logout;
`scripts/check-env-validation.mjs` asserts all three cases (https, http, unset).

Both TTL knobs are validated once at load: a non-integer or out-of-range value
(`C11N_SESSION_TTL_DAYS` 1..400, `C11N_LINK_TTL_HOURS` 1..168) falls back to the
default and prints a warning on stdout. `node scripts/check-env-validation.mjs`
pins that behaviour.

The `request` fixture shares one cookie jar across a spec file: use
`isolatedRequest()` from `fixtures.ts` for the "anonymous gets 401" assertions,
or they pass for the wrong reason after an earlier sign-in.

## Reading the results

`--reporter=list` prints one line per spec. Three markers besides a plain pass:

| marker | meaning |
| --- | --- |
| `✓` | passes |
| `✘` | failed (expected for `test.fail()`) |
| `-` | skipped (`test.fixme()`) |

Known-bug markers: none right now. The three Phase 2 overlay bugs are fixed and
their specs are plain specs, run every time:

| bug | spec | fix |
| --- | --- | --- |
| B3 | "a seeded comment renders its pin without scroll or resize" | `trackElements` returns `{ stop, refresh }`; `PinLayer` calls `refresh()` when it re-resolves with an existing tracker, so pins get their rects on load |
| B4 | "saving a comment renders exactly one pin" | `saveComment` upserts by id instead of pushing, so the realtime echo is an update, not a second record |
| B5 | "a UI reply is rendered once" | `addReply` and the realtime reply handlers share one upsert, so one stored reply renders one body |

B2 (the seq hook) is fixed and covered by normal specs, including
`10 parallel creates get unique seqs 1..10`; that one is the regression guard
for the race, so run it with `--repeat-each=10 -g "10 parallel"` if you change
`server/internal/hooks/records.go`.

## Run one spec

```bash
env -u PLAYWRIGHT_BROWSERS_PATH npm test -w e2e -- -g "10 parallel"
env -u PLAYWRIGHT_BROWSERS_PATH npm test -w e2e -- --repeat-each=10 -g "B4"
```

One worker, one shared stack on purpose: PocketBase has a single SQLite file and
the specs assert on global row sets, so parallel workers would race each other.
