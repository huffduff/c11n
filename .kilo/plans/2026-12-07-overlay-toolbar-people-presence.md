# c11n: Movable toolbar, avatars, People dialog, presence — Plan

**Why:** Tom's requests (2026-12-07):

1. A drag handle on the toolbar, snapping to six docks (top/bottom ×
   left/center/right), remembered in `localStorage`.
2. Avatars instead of the full name, as an overlapping avatar stack.
3. Invite as a pop-up, not a sidebar section.
4. Server push of updates, backend and frontend.

Greenfield: no backwards compatibility, no migrations of old data or old
storage keys. Clean code wins over minimal diffs.

## Decisions (Tom, 2026-12-07)

| # | Question | Decision |
|---|---|---|
| D1 | Whose avatars are in the stack? | People **online now**, project-wide |
| D2 | Can clients see it? | **Yes**, every role (names only, never emails) |
| D3 | Avatar images | **Initials** on an id-derived colour; no Gravatar, no uploads |
| D4 | Name + Sign out on the toolbar | Move into a **menu on your own avatar** |
| D5 | Where invite lives | Clicking the stack opens a **People dialog**: online list, members + revoke, invite. The sidebar becomes the comment list only |
| D6 | Push transport | Stay on **PocketBase's realtime SSE** (custom topics + record expand), no own endpoint |
| D7 | Phone (< 600px) | Drag snaps **top/bottom only**; the bar stays full width |
| D8 | Default dock | **bottom-right** (phone: bottom) |
| D9 | `verified` / `disabled` once `users` is viewable | **Hidden by a hook** for everyone but superusers (R1) |

Made while planning (say if you disagree):

- The agent role appears in presence with a small bot marker; it is a
  participant like any other.
- Presence is per person, not per tab: the same user in three tabs is one
  avatar.
- Your own avatar leads the bar and is never part of the overlapping stack
  (it is the menu trigger); the stack is everyone else.

## Status

| # | Item | Status |
|---|---|---|
| P0 | `people` store; Sidebar split | DONE 2026-12-07 |
| R1 | Author names for every author (users view rule, redaction hook, realtime `expand`) | DONE 2026-12-07 |
| R2 | `internal/hooks/realtime.go`: topic authorisation + broadcast helper | DONE 2026-12-07 |
| R3 | `c11n/presence` topic | DONE 2026-12-07 |
| R4 | `c11n/members` topic | DONE 2026-12-07 |
| U1 | `Avatar.vue` + the stack in `Toolbar.vue` | DONE 2026-12-07 |
| U2 | `PeopleDialog.vue` (online, members, invite) | DONE 2026-12-07 |
| U3 | Self menu (name, email, Sign out) | DONE 2026-12-07 |
| T1 | `lib/dock.ts` + `stores/ui.ts` | DONE 2026-12-07 |
| T2 | Drag handle | DONE 2026-12-07 |
| T3 | Dock-aware layout (pins, banner, sidebar, phone panels) | DONE 2026-12-07 |
| X1 | Docs | DONE 2026-12-07 |

### As built: where it differs from the plan below

- **Topic authorisation drops, it does not refuse.** R2 said "refuse the
  whole request (403)". The SDK re-sends every subscription in one POST, so a
  403 for `c11n/members` would also cost the comment stream (a team member
  demoted to client, on the next reconnect). The hook filters the list
  instead; `TestRealtimeTopicAccess` pins what each role ends up with.
- **No coalescing.** R3's 250 ms broadcast batching was not needed: sends are
  per change and each carries a version (Unix ms at process start, then +1),
  so the client drops a late snapshot and a restart never looks older.
- **No `AvatarStack.vue`.** The stack is a dozen lines in `Toolbar.vue`;
  `stores/people.ts` owns `stack`/`overflow`.
- **Rename/role change** also broadcast, from `OnRecordAfterUpdateSuccess("users")`
  (a self-service rename, a superuser edit), and refresh the online list.
- **Esc and `c` with the dialog open:** the dialog's `cancel` event closes it;
  App.vue's key handler stands down while it is open, so `c` cannot start
  comment mode behind a modal.

### Verification (2026-12-07)

- `go test -race ./...`, `go vet`, gofmt: green. New: `TestUsersRedaction`,
  `TestRealtimeTopicAccess`, `TestPresence`, `TestMembersTopic`
  (`internal/hooks/realtime_test.go`, driving PocketBase's real realtime
  handlers).
- Overlay: `vue-tsc` clean, 386 unit tests green (new `people.spec.ts`,
  `dock.spec.ts`).
- e2e: `vite` 240/240 and `go` 250/250 (Chromium, incl. `-scrollbars`). New
  `people-realtime.spec.ts`, `toolbar-dock.spec.ts`. The `-webkit` projects
  could not launch on the dev box (missing system libraries,
  `playwright install-deps` needs root); CI installs them. `realworld` not
  run locally.
- `check:*` scripts green.

Order: P0 → R1 → R2–R4 → U1–U3 → T1–T3 → X1. The toolbar's content (U1, U3)
changes its width, so docking CSS is written last, against the final bar.

## Findings that shape the plan

- **Other authors' names do not resolve today.** `users` keeps PocketBase's
  default `viewRule` (`id = @request.auth.id`), and both the list `expand` and
  the realtime `expand` check the related collection's view rule
  (`apis/record_helpers.go` `expandFetch`). So `expand: 'author'` only ever
  fills in *your own* records; the store's `backfill` covers the same case
  again. Inference, to confirm with a two-user e2e in R1: everyone else's
  comments render as "author" in the popover and sidebar. The existing
  specs only assert the signed-in user's own name.
- **Presence hooks exist.** `OnRealtimeConnectRequest` wraps the whole SSE
  connection (its `e.Next()` returns when the stream closes);
  `OnRealtimeSubscribeRequest` is where the client's auth is set. Connections
  live at most 30 min (`MaxTimeout`) and the SDK reconnects, so a leave must be
  delayed.
- **Custom topics are unchecked by PocketBase.** Any client may subscribe to
  any non-collection name, so our subscribe hook is the access control for
  `c11n/*`.
- **`c11n invite` is out-of-process** (writes SQLite directly), so it cannot
  broadcast. A CLI-invited member appears on the next People dialog open (the
  dialog always reloads on open); acceptable.
- **One process per site** (ADR 0005/0011), so in-memory presence is correct;
  no shared store needed.

## P0: `people` store, Sidebar split

`Sidebar.vue` (450 lines) does comments, invite and members. Move everything
that is not the comment list into `stores/people.ts`:

- state: `members`, `online`, loading/error flags, `inviteResult`.
- getters: `canManage` (owner/team), `invitableRoles`, `canRevoke(m)`,
  `others` (online minus me).
- actions: `loadMembers()`, `invite(email, role)`, `revoke(id)`,
  `applyPresence(snapshot)`, `applyMember(member)`.
- ADR 0008 tables (`invitableRoles`, `canRevoke`) move to
  `lib/permissions.ts` next to `canComment`/`canResolve`, as pure functions
  with unit tests.

Sidebar keeps comments, tabs, reopen and flash only. No UI change yet; the
invite/members markup moves to U2.

## R1: Author names for every author

- Migration (edit `1_c11n_schema.go` in place, greenfield): `users.ViewRule =
  gated(authed + " && " + hasRole)`. `ListRule` stays own-row: expand needs view,
  and nobody needs to enumerate users through the collection API (the roster is
  `/api/c11n/members`).
- Redaction hook (Tom, 2026-12-07: "the hook should hide them"):
  `OnRecordEnrich("users")` in `internal/hooks/records.go` calls
  `e.Record.Hide("verified", "disabled", "email", "emailVisibility")` unless
  the request is a superuser's. PocketBase runs enrich hooks on direct reads,
  on expanded relations (`expandFetch` triggers them for `expand.author`) and
  on realtime messages, so this one hook covers every way a `users` record
  leaves the server through the collection API.
  - No exemption for your own record or for owner/team: the overlay reads
    itself from `/api/c11n/me` and the roster from `/api/c11n/members`.
    Neither is a collection response and neither is enriched, so both keep
    their fields.
  - `email` is hidden explicitly too, rather than relying on
    `emailVisibility` staying false.
- Go test (`TestUsersRedaction`): as a client, as team and as owner, read
  another user via `view`, via `expand=author` on a comment list, and via a
  realtime comment event with `expand`. Each answer's keys are exactly
  `{id, collectionId, collectionName, name, role, avatar, created, updated}`.
  An exact key set, not a deny list, so a field added to `users` later fails
  the test until someone decides whether it may be shown. A superuser still
  sees every field.
- `api.ts` `subscribe`: pass `expand: 'author'` on both the comments and the
  replies subscriptions.
- Delete the store's `backfill` and the "never erase a backfilled name" logic in
  `withAuthorName`/`upsertFromRealtime` if the e2e proves every path now
  carries the name. Keep a `displayName` fallback only for a deleted author.
- e2e: Bob's comment shows "Bob" in Alice's popover and sidebar, both from the
  initial list and from a live push.

## R2: Realtime topics (backend)

New `internal/hooks/realtime.go`:

- `const topicPresence = "c11n/presence"`, `topicMembers = "c11n/members"`.
- `OnRealtimeSubscribeRequest`: for every requested `c11n/*` topic, require an
  authed, non-disabled user with a role; `c11n/members` additionally owner/team.
  Unknown `c11n/*` topics are refused. Refuse the whole request (403), don't
  silently drop a topic.
- `broadcast(app, topic, payload)`: marshal once, send to every broker client
  that `HasSubscription(topic)`. A per-client `allow` predicate is unnecessary:
  authorisation happens at subscribe time, and revoke/logout already drop the
  user's clients (`dropRealtimeClients`).
- After a successful subscribe to a topic, send that client the current
  snapshot, so the client never needs a separate "initial load" request.

## R3: `c11n/presence`

- `presence` type in `realtime.go`: `map[userID]*entry{name, role, conns int,
  leaveTimer}` behind a mutex.
- Join: in `OnRealtimeSubscribeRequest` after `e.Next()`, when the client has an
  auth record and was not yet counted (mark it with a client store key).
- Leave: in `OnRealtimeConnectRequest`, after `e.Next()` returns, if the client
  was counted: decrement; at zero, start a ~5s timer that removes the user and
  broadcasts. A join before it fires cancels it (page reload, 30-min reconnect).
- Payload: the full snapshot `{users: [{id, name, role}]}`, sorted by name. With
  one site's reviewers the list is small; a snapshot is idempotent and removes
  any join/leave ordering bugs. Broadcasts coalesce (one per ~250ms burst).
- Revoke and logout already unregister the user's clients, which runs the same
  leave path. Revoke skips the grace period (it is not a reload).
- Go tests: two connections one user → one entry; close one → still online;
  close both → gone after the grace; reconnect inside the grace → no leave
  broadcast; a role-less or disabled user cannot subscribe.

## R4: `c11n/members`

- Broadcast `{member}` (the same shape as `GET /api/c11n/members` rows) after
  invite (route), claim (first sign-in may change the name or the verified state)
  and revoke.
- One `memberJSON(record)` used by the route and the broadcast, so the shapes
  can't drift.
- Frontend: `RealtimeHandlers` gains `onPresence(users)` and `onMember(member)`.
  `api.ts` subscribes to `c11n/presence` always and to `c11n/members` only for
  owner/team (the server would refuse the others anyway). The `people` store
  applies them; `revoke()` no longer re-fetches the list.
- e2e (`realtime-people.spec.ts`): two browsers. B appears in A's stack and
  leaves it after B closes. Owner A revokes client C in one tab and the People
  dialog in A's second tab shows C revoked without a reload. A client never
  receives a `c11n/members` message.

## U1: Avatars

- `lib/avatar.ts` (pure, unit-tested): `initials(name, email?)` (two letters,
  grapheme-safe, falls back to the email local part, then "?") and
  `avatarColor(id)` (a hash into a fixed palette with readable contrast for white
  text).
- `Avatar.vue`: a circle with `title` and `aria-label` set to the name, and an
  optional role marker (agent).
- `AvatarStack.vue`: up to 4 avatars at a -8px overlap, each ringed in the
  toolbar background, then a `+N` chip. One button: `aria-label="People (N
  online)"`, which opens U2. Empty (only you online): still a button, showing
  a people icon.

## U2: `PeopleDialog.vue`

- Native `<dialog>` + `showModal()` inside the shadow root: top layer, focus
  trap and Esc for free. Opening it leaves comment mode. Verify Esc does not also
  reach `lib/global-input.ts`'s handler (the dialog consumes it first; add a
  test).
- Sections, by role:
  - **Online**: everyone (avatar, name, role).
  - **Members**: owner/team: the roster with revoke (the two-step confirm moves
    here from the sidebar).
  - **Invite**: owner/team: email + role + Create link, then the copy box (the
    clipboard fallback is unchanged). Email sending (E4 of the invites plan)
    lands here later.
- Reloads members on open; live updates while open come from R4.
- Selectors stay `.c11n-invite-*` and `.c11n-member-*` so the e2e changes are
  "open the dialog" instead of "open the sidebar".

## U3: Self menu

- Your avatar leads the toolbar; it opens a small floating-ui menu (name, email,
  role, **Sign out**). The menu's placement flips with the dock (T3).
- `.c11n-user` and the bare `.c11n-signout` leave the toolbar. e2e updates:
  `identity-gate.spec` (name check moves to the self avatar's label; sign-out
  opens the menu first), `hygiene.spec`, `identity.spec` (`toContainText(name)`
  on the toolbar becomes the avatar's `aria-label`).

## T1: `lib/dock.ts` + dock state

- `type Dock = \`${'top' | 'bottom'}-${'left' | 'center' | 'right'}\``.
- Pure, unit-tested:
  - `nearestDock(point, viewport, {mobile})`: thirds across, halves down; on
    mobile only the vertical half counts and the result is `top-center` or
    `bottom-center`.
  - `parseDock(value)`: anything unknown becomes `DEFAULT_DOCK`
    (`bottom-right`).
  - `effectiveDock(dock, mobile)`: a saved `top-left` shows as `top-center` on a
    phone without overwriting the saved desktop choice.
- `loadDock()` / `saveDock()`: key `c11n:toolbar-dock`, each in try/catch
  (storage throws in sandboxed frames, Safari private mode, or when blocked).
  Failure means "not remembered", never an error.
- `stores/ui.ts` (small): `dock`, `setDock()`. The layout code (pins, banner,
  sidebar, panels) reads it from here; the comments store stays about comments.

## T2: Drag handle

- A grip button at the toolbar's leading edge: `aria-label="Move toolbar"`,
  `touch-action: none`, `cursor: grab`.
- Pointer events with `setPointerCapture`; a 4px threshold before a drag
  starts, so a click on the grip does nothing.
- While dragging: the bar follows the pointer via inline `left/top` (the dock
  class removed, so the centre docks' `translateX(-50%)` can't fight it), and a
  ghost outline shows the target dock. On release: `setDock(nearestDock(center
  of bar))`, inline styles cleared, `saveDock`.
- Keyboard: arrow keys on the focused grip move between docks (left/right
  across, up/down between edges; phone: up/down only).
- The snap is a 150ms transition, off under `prefers-reduced-motion`.
- The drag must never reach the page: the pointer events are inside the shadow
  root, and the picker's capture layer already ignores `#c11n-root`. Covered by
  a test with comment mode on.

## T3: Dock-aware layout

- CSS: one class per dock on `.c11n-toolbar` (`c11n-dock-top-left`, ...). The
  fixed `bottom: 16px; right: 16px` goes.
- `pins.ts` / `layout.ts`: `TOOLBAR_RESERVE` becomes the reserve for the
  toolbar's edge; `ChromeInsets` gains `topInset`; `clampPin` honours it.
  `chromeInsets()` takes the effective dock.
- Comment-mode banner: on the edge opposite the toolbar (a class on the banner
  from the same store).
- Desktop sidebar: a right-docked toolbar shifts left by `SIDEBAR_WIDTH` while
  the sidebar is open (`top-right` would otherwise cover the close button).
- Phone: `--c11n-toolbar-offset` applies at the toolbar's edge only. The sheet,
  composer and popover use `bottom: var(--c11n-bottom-chrome)`, which is the
  offset when docked at the bottom and `0` when docked at the top. The probe
  stays the single source of the band's height.
- Tests: `layout.spec`/`pins.spec` for each dock; `mobile.spec` adds a top-dock
  run (pins and the sheet clear of the bar, controls >= 44px); a new
  `toolbar-dock.spec`: drag to each of the six docks, reload, still there; a
  corrupt storage value falls back to bottom-right; on a phone, drag to the
  top and back.

## X1: Docs

- ADR 0004: the overlay's one `localStorage` key on the customer's origin
  (namespaced, non-sensitive, best-effort).
- ADR 0008: every role sees who is online and every author's display name;
  emails stay owner/team (roster only).
- `docs/architecture.md`: the realtime section lists the two `c11n/*` topics,
  who may subscribe, and the presence semantics (per user, 5s grace,
  in-memory, one process per site).

## Risks

- **Presence vs. the 30-min reconnect:** if a reconnect takes longer than the
  grace (a slow network), the avatar flickers out and back in. Cosmetic; the
  grace is one constant.
- **Opening `users.ViewRule`:** any signed-in user with a role can view any
  user's `name`, `role`, `avatar`, `created`, `updated`. That is the intended
  disclosure (D2). `verified`, `disabled` and `email` are hidden by the R1
  enrich hook. The R1 test pins the exact key set, so a later schema field
  can't leak silently.
