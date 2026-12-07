# c11n: Operator invites, start-up output, email — Plan

**Why:** running `c11n serve` locally (2026-12-07) showed three problems:

1. The bootstrap owner link had the wrong port and was not clickable.
2. PocketBase's "Launch the URL" installer link pointed at `/_/` on the public
   listener, which does not exist there, and printed a 30-minute superuser
   token to stdout.
3. Printing a credential to the container log is not Kubernetes-friendly: logs
   are shipped to aggregators, rotate away, and cannot be fetched on demand.

**Tom's direction (2026-12-07):** make launching as simple as possible; if
ports or URLs confuse, simplify the code. Suppress the PocketBase installer and
print c11n's own banner. Document email but do not build it yet. Instead, add
`c11n invite <email>`, run via `kubectl exec`.

## Status

| # | Item | Status |
|---|---|---|
| S1 | PocketBase installer off (`se.InstallerFunc = nil`), PocketBase banner hidden, c11n banner (`config.Banner`) | DONE 2026-12-07 |
| S2 | `c11n invite <email> [--role]` (`cmd/c11n/invite.go`, `hooks.InviteFromCLI`, shared `issueInvite`) | DONE 2026-12-07 |
| S3 | Docs: runbook §2/§8, `NOTES.txt`, quickstart, ADR 0006 amendment | DONE 2026-12-07 |
| S4 | Port/URL simplification (below) | DONE 2026-12-07 (Tom: "fix the ports and urls") |
| S5 | Bootstrap link: stop printing it (option c below) | DONE 2026-12-07 (Tom: "do not log the owner link") |
| S6 | Remove the first-owner bootstrap and `C11N_OWNER_EMAIL` / `owner.email` entirely | DONE 2026-12-07 (Tom: greenfield, cleaner code prevails) |
| S7 | `C11N_DATA_DIR`: the default `--dir` of every command; image and chart set it instead of passing `--dir` to serve | DONE 2026-12-07 (Tom: "shouldn't it just use the default?") |
| E1–E6 | Email invites (below) | DOCUMENTED, NOT STARTED |

## S2: `c11n invite`, as built

```sh
kubectl exec statefulset/c11n -c c11n -- c11n invite ann@example.com --role team
```

- Writes the server's SQLite database directly (WAL, like `c11n superuser`);
  no HTTP call, no superuser, no port-forward.
- Same write path as `POST /api/c11n/invite`: create or re-enable the user,
  close older unused links, mint one single-use link (TTL from
  `C11N_LINK_TTL_HOURS`, sha256 stored).
- No `--role`: an existing user keeps theirs; a new user is `client`.
- Skips ADR 0008's inviter table (operator trust = database access).
- stdout is the link alone; stderr is a one-line summary. Exec output is not
  container output, so the link never reaches `kubectl logs`.
- Refuses to run without a public URL (`C11N_PUBLIC_URL`, or derived from
  `--http` as in S4), or against a data directory with no c11n schema.
- No `--dir` needed (S7): every command defaults to `C11N_DATA_DIR`, which
  the image and chart set to `/pb/pb_data`.
- Tests: `TestInviteFromCLI` (internal/hooks); e2e `cliInvite()` runs the
  real binary in `identity.spec`, `phase3-exit.spec` and `token-logs.spec`.

## S4: Port/URL simplification (as built)

Today a bare `C11N_UPSTREAM=... c11n serve` fails: PocketBase's `--http`
default (`127.0.0.1:8090`) equals the admin default (`127.0.0.1:8090`). And
`C11N_PUBLIC_URL` can silently disagree with `--http`, which is the mismatch
that produced the wrong-port link.

1. Default the public listener to `127.0.0.1:8080` (admin stays 8090), the
   same ports as compose and Helm.
2. When `C11N_PUBLIC_URL` is unset and `--http` is loopback, derive it as
   `http://<--http>`. On a wildcard or remote bind keep today's behaviour
   (request Host, Secure cookie), so Kubernetes never gets a wrong
   `http://127.0.0.1` origin; Helm sets it explicitly anyway.
3. Refuse to start when `C11N_PUBLIC_URL` points at the admin listener's port
   on a loopback host.
4. Then `c11n invite` also works locally with no `C11N_PUBLIC_URL`.

Result: `C11N_UPSTREAM=http://localhost:5173 ./c11n serve`.
Impact: item 2 changes the cookie's Secure flag for loopback binds only.

As built: `config.ResolvePublicURL` (shared by `serve` and `invite`; also
rejects a public URL with a path, query or credentials), `newServeCommand` in
`cmd/c11n/main.go` (the `--http` default), `Hooks.SetPublicURL`. `invite`
takes `--http` (default 8080) to derive the same origin; the banner's command
includes it when it is not the default.

## S5: Bootstrap link (decided: c)

With `c11n invite` available, the start-up log line is redundant in Helm and
is a credential in the log pipeline. Options:

- **a.** Keep it everywhere (today).
- **b.** `C11N_BOOTSTRAP_PRINT_LINK` (default on; Helm default off). With it
  off, bootstrap still creates the owner and prints "run `c11n invite <email>`".
  compose, `stack.sh` and `e2e/fixtures.ts` keep it on.
- **c.** Drop bootstrap's link entirely; the first link always comes from
  `c11n invite`. Simplest, but changes e2e fixtures and the quickstart.

## S6: No bootstrap at all

With the link gone, `C11N_OWNER_EMAIL` only pre-created a `users` row (never
a superuser: PocketBase superusers are a separate collection, and c11n owners
are not admins). The operator still had to run `c11n invite` to sign in, so
the env var was a second way to do half of one command. Removed: the
bootstrap hook, `C11N_OWNER_EMAIL`, Helm `owner.email` (and its required
guard), compose/`.env.example` entries. The first owner is
`c11n invite <email> --role owner`; the banner prints `EMAIL --role owner`
until an owner exists, then `EMAIL`.

## E: Email invites (documented, not started)

ADR 0006 already describes the email design: `C11N_SMTP_*`, the invite route
sends mail, and falls back to returning the link without SMTP. The MVP shipped
copy-the-link only.

**Already in place:** invite minting and hashing, fragment tokens, an
unfurler-safe claim (GET never spends the token), the Helm `smtp.*` values, the
SMTP password Secret and the env wiring, and PocketBase's mailer.

**Missing:** nothing reads `C11N_SMTP_*`; compose does not pass them; there are
no templates.

| # | Task | Notes |
|---|---|---|
| E1 | Read `C11N_SMTP_*`, write PocketBase `Settings.SMTP` and `Meta.SenderAddress/SenderName/AppURL` at start-up (like `applyBackupSettings`). Mail is on only when the host is set: with SMTP disabled PocketBase falls back to `sendmail`, which must never be used. | Fix first: the Helm defaults `port: 587` + `tls: true` are wrong for PocketBase, where `TLS=true` means implicit TLS (465); 587 needs `tls: false` (STARTTLS). |
| E2 | `POST /api/c11n/invite` sends the link and returns `{sent: true}`; without SMTP or on send failure, returns the link as today. | |
| E3 | Bootstrap emails the owner when SMTP is on; `c11n invite --send` the same. | Mostly fixes the Kubernetes problem for SMTP users. |
| E4 | Overlay: "Email sent to ..." instead of the copy box, with a copy fallback. | |
| E5 | `POST /__c11n/auth/request` "send me a new link": sign-in page form; the same answer for invited and unknown emails; rate limits per email and per IP. | The biggest piece: needs a decision on trusting `X-Forwarded-For` behind the ingress, and abuse tests. |
| E6 | Tests and docs: Go tests with PocketBase's test mailer; Mailpit in `stack.sh` and compose for e2e; Helm snapshots without "INERT"; ADR 0006, runbook, `NOTES.txt`, quickstart. | |

E1–E4 are small and low-risk; E5 is about as large as E1–E4 together and can
ship later.

**Decisions needed before building:**

- When mail is sent, does the inviter still see the link? (ADR 0006: only
  without SMTP; today: always.)
- Bootstrap with SMTP: email only, or email plus the log line?
- E5 in the first cut, or later?
- A shorter TTL for emailed links? (ADR 0006 originally had 15 min for
  re-requests.)
- Mailpit in compose/`stack.sh` for dev?
