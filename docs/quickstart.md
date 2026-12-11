# Quickstart

Get `c11n` running in front of your web application for stakeholder review.

Reviewers never see a password, a sign-up form or an admin screen. Identity is
an invite link that signs you in and sets an httpOnly session cookie, and the
c11n binary checks that cookie on **every** page of the review host (ADR 0006,
ADR 0011).

## Prerequisites

- Docker & Docker Compose (or the `c11n` binary built by
  `scripts/fetch-tools.sh`, with `scripts/stack.sh` for the native stack)
- The site you want to review (dev server, staging URL, preview build, etc.)

---

## 1. Configure the upstream

Navigate to `deploy/` and copy the example environment file:

```bash
cd deploy
cp .env.example .env
```

Edit `.env` to point `C11N_UPSTREAM` to your application:

```bash
# Example 1: Local dev server running on host
C11N_UPSTREAM=http://host.docker.internal:5173

# Example 2: Included Vue demo app
C11N_UPSTREAM=http://demo:5173

# Example 3: Remote staging environment
C11N_UPSTREAM=https://staging.example.com
```

Then set the origin reviewers will use:

```bash
# The PUBLIC port (8080), never the admin 8090. Invite links are built from it.
C11N_PUBLIC_URL=http://localhost:8080
```

The session cookie's `Secure` flag is Secure by default: only an `http://`
public URL turns it off. That is an explicit `C11N_PUBLIC_URL`, or, when it is
unset, a loopback `--http` (a local run). Unset on any other bind, and https,
keep it Secure.
The local stack is http, so its cookie is not Secure — Chromium would accept
either on `localhost`, WebKit (hence the WebKit e2e project) only accepts the
matching one. That is why the stack sets this http URL explicitly rather than
leaving it empty.

---

## 2. Start the services

```bash
docker compose up -d --build
```

Services will be available at:

- **Review host (proxy + overlay + PocketBase API):** `http://localhost:8080`
- **PocketBase admin UI (raw listener):** `http://localhost:8090/_/` (dev only,
  see step 6)

---

## 3. Become the owner

There is no password and no sign-up form, and the server never writes a
sign-in link to its log. Create yourself as the owner and get your link in
one command (the link is the only thing it prints on stdout):

```bash
docker compose exec c11n c11n invite you@example.com --role owner
# http://localhost:8080/__c11n/auth/#t=...
```

Open that link. It shows "Continue to review", which signs you in, sets the
session cookie and drops you on the site with the `c11n` toolbar. The link
works once; a second visit shows the sign-in page and asks for a new link.
The token is in the URL fragment, so no server (and no log) sees it, and the
page removes it from the address bar as soon as it has been read.

Treat the link as a credential: the database stores just the token's hash.
Lost it? Run the command again (`--role` can be left off: an existing user
keeps their role); that also closes the older unused link.

---

## 4. Invite everyone else

Click the avatars (or the people icon) in the toolbar to open **People**, and
use the **Invite** section:
enter an email (and, if you like, their name), pick a role, and copy the link
it produces. Send it however you
normally talk to that person (Slack, email, …). There is no SMTP in the MVP.

Roles (ADR 0008):

| Inviter | May invite |
|---|---|
| `owner` | `team`, `client`, `owner` |
| `team` | `client` only |
| `client` | nobody |

The invitee opens the link, is signed in as themselves, and lands on the page
they were invited to. The first time, the overlay asks what reviewers should
call them, suggesting the name you gave or one made from their email; they can
change it later from their avatar's menu. Links expire after `C11N_LINK_TTL_HOURS` (72 by default)
and are single use; a team or owner member can mint a fresh one for an existing
account at any time, and so can an operator with `c11n invite <email>
[--role …] [--name …]` (`--name` only names a new user).

---

## 5. Reviewing the site

1. Open `http://localhost:8080`.
2. Click the **Comment Mode (crosshair)** icon in the toolbar.
3. Click any element on the page to pin a comment to it.
4. Open the **Sidebar** to see every comment grouped by route, reply in a
   thread, and resolve it.

Sessions last about a year and renew while the user is active
(`C11N_SESSION_TTL_DAYS`, default 365). A session only ends when the user logs
out, when an owner or team member revokes them in the sidebar's **Members**
panel (all their sessions end at once), or when the cookie itself is deleted.
A revoked user needs a fresh invite to come back.

---

## 6. The PocketBase admin UI

The admin UI is deliberately **not** reachable through the review host:
`http://localhost:8080/__c11n/pb/_/` answers 404. Use it directly instead:

- **compose (dev):** `http://localhost:8090/_/`
- **Kubernetes:** port-forward the admin Service, e.g.
  `kubectl -n <ns> port-forward svc/c11n-admin 8090:8090`, then open
  `http://localhost:8090/_/`

It is a break-glass tool (superusers, backups), not part of the reviewer flow:
users are created by invites, and password auth on the `users` collection is
off.

---

## Running without Docker

The binary needs no port or URL settings for a local run: the review site is
`--http` (default `127.0.0.1:8080`), the admin UI is `C11N_ADMIN_ADDR`
(default `127.0.0.1:8090`), and with `C11N_PUBLIC_URL` unset a loopback
`--http` is used as the origin.

```bash
C11N_UPSTREAM=http://localhost:5173 ./c11n serve
# in another shell (it prints the link; the banner shows this command):
./c11n invite you@example.com --role owner
```

Every command uses the same data directory: `C11N_DATA_DIR` if set, else
`pb_data` next to the binary. With a non-default `--dir` or `--http`, pass it
to `invite` too (the banner's command includes it).

The e2e suite runs the same stack from native binaries:

```bash
scripts/stack.sh up     # c11n public :18080, raw PocketBase :18090, demo :15173
C11N_PUBLIC_URL=http://127.0.0.1:18080 C11N_DATA_DIR=.stack/pb_data .tools/c11n invite you@example.com --role owner
scripts/stack.sh down
```

`npm run e2e` does that, runs the whole Playwright suite against it, and tears
it down twice (once per upstream topology).
