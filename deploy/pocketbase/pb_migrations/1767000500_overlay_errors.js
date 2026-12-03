/// <reference path="../pb_data/types.d.ts" />

// Phase 6.8 — `overlay_errors`: the overlay's own error beacon.
//
// The overlay is injected into somebody else's page and runs in a shadow root;
// when it breaks there is no console the team is looking at. This collection is
// where the overlay reports its own failures — by construction, never by
// inspecting a stack: explicit reports from its API catch blocks and Vue's
// errorHandler for the overlay's own components (there is no window
// error/unhandledrejection listener). It is never a place to collect the
// REVIEWED app's errors — those are never seen at all (privacy).
//
// Rules (ADR 0008):
// - list/view: owner + team only, and never a disabled account. A client — the
//   reviewer whose page produced the error — can neither read the report nor
//   see that it exists.
// - create: null. Rows are written by the `POST /api/c11n/errors` hook route,
//   which enforces same-origin JSON, the authenticated caller, the 20-new-
//   signatures and 60-writes per minute budgets, and the signature dedupe
//   (migration 1767000600 makes `(user, signature)` unique). A direct
//   collection POST is superuser-only.
// - update/delete: null. A report is append-only from the app's point of view;
//   dedupe updates happen inside the hook (which bypasses rules). Only a
//   superuser can prune.
//
// Sizes are hard caps on the fields themselves: a broken page can produce a
// megabyte stack, and storing it would be the failure mode, not the report.
migrate(
  (app) => {
    const users = app.findCollectionByNameOrId("users");
    const ownerTeam =
      '(@request.auth.role = "owner" || @request.auth.role = "team") && @request.auth.disabled != true';

    const errors = new Collection({
      type: "base",
      name: "overlay_errors",
      listRule: '@request.auth.id != "" && ' + ownerTeam,
      viewRule: '@request.auth.id != "" && ' + ownerTeam,
      createRule: null,
      updateRule: null,
      deleteRule: null,
      fields: [
        { type: "text", name: "message", required: true, max: 1024 },
        { type: "text", name: "stack", max: 4096 },
        // The page PATH (and hash route), not the full URL with its query
        // string: a review link's query can carry a token or reviewer email.
        { type: "text", name: "url", max: 1024 },
        { type: "text", name: "ua", max: 512 },
        { type: "text", name: "version", max: 64 },
        // The overlay call site that reported ("api.request", "vue:render").
        { type: "text", name: "context", max: 64 },
        { type: "number", name: "count", required: true, min: 1, max: 2147483647 },
        { type: "date", name: "firstSeen", required: true },
        { type: "date", name: "lastSeen", required: true },
        {
          type: "relation",
          name: "user",
          collectionId: users.id,
          maxSelect: 1,
          cascadeDelete: true,
        },
        { type: "autodate", name: "created", onCreate: true },
        { type: "autodate", name: "updated", onCreate: true, onUpdate: true },
      ],
      indexes: [
        // The old lookup index: replaced by the unique (user, signature) index
        // in migration 1767000600, which is the dedupe's backstop.
        'CREATE INDEX idx_overlay_errors_dedupe ON overlay_errors (user, message, stack)',
        // The rate-limit count: rows created in the last minute by a user.
        'CREATE INDEX idx_overlay_errors_user_created ON overlay_errors (user, created)',
      ],
    });
    app.save(errors);
  },
  (app) => {
    app.delete(app.findCollectionByNameOrId("overlay_errors"));
  }
);
