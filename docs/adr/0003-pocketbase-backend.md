# ADR 0003: PocketBase is the v1 backend

**Status:** Accepted 2026-08-19 (Tom). Unchanged 2026-11-25. **Amended
2026-12-03 (ADR 0011):** PocketBase is now embedded as a Go library in the
`c11n` binary instead of running as a separate binary. The choice of backend,
the `C11nBackend` boundary and the pins are unchanged.

## Decision

PocketBase provides users, storage (SQLite), realtime (SSE), an admin UI,
JS hooks and migrations. The overlay talks to it **only** through
`C11nBackend` (`packages/overlay/src/lib/api.ts`), so it can be swapped for
a custom Go service later without touching the UI.

Server-side behaviour (seq numbering, magic links, the session gate) is
implemented as PocketBase hooks, not as a separate service. They started as
JS (`pb_hooks`/`pb_migrations`, loaded by the `jsvm` plugin). Since ADR 0011
the binary carries them, and they have now been ported to Go
(`server/internal/hooks`, `server/internal/migrations`) and compiled in, so
there is no hooks or migrations directory to ship and the goja hazards (the
`$app.store()` rule) are gone.

## Consequences

- **Single writer.** SQLite means one PocketBase replica per site. That fits
  ADR 0005.
- **The default `users` collection allows public signup** (`createRule: ""`,
  verified on 0.40.6). Our migrations must close it explicitly (plan
  Phase 2).
- Hooks must not nest transactions on a different app handle. The shipped
  `seq` hook did, and it deadlocked (assessment B2). The rule: use
  `onRecordCreateExecute` and `e.app`. That pattern was verified on 0.39.11
  and re-verified on 0.40.6 with 13 creates, 10 of them concurrent: seqs
  1..13, all unique.
- **Server and SDK are versioned together.** As of this ADR the pins are
  PocketBase server **0.40.6** (`server/go.mod`, the single-binary Go module —
  the only place the server version is stated) and the `pocketbase` JS SDK
  **0.28.2** (exact, no range, in
  `packages/overlay/package.json`). The mapping comes from the SDK's
  CHANGELOG: 0.28.x is the client for the 0.40 server API (`pb.logs.truncate`
  arrived in 0.28.0 "for the new endpoint in the upcoming PocketBase
  v0.40.0") and 0.27.x targeted 0.39. No SDK release beyond 0.28.2 has a
  changelog entry or tag as of this ADR, so no 0.41 pairing is claimed. A
  server bump moves the SDK in the same PR, never separately;
  `scripts/check-pins.mjs` (CI: `npm run check:pins`) encodes the exact
  server-minor -> SDK-release pairing (0.40 -> 0.28.2) and fails if they drift.
- Backups use PocketBase's built-in backup API, sent to S3-compatible
  storage (plan Phase 5).
