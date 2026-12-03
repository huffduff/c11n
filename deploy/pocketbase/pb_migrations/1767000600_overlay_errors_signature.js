/// <reference path="../pb_data/types.d.ts" />

// Phase 6.8 review round 1 — make the beacon's dedupe race-free and cap its
// write amplification.
//
// 1. `signature` = sha256(message \n stack). The hook computes it and an
//    UNIQUE index on (user, signature) makes "one row per error per user" a
//    database fact: two tabs (or two concurrent flushes) can no longer both
//    miss the SELECT and both INSERT. The loser of the race retries as an
//    update (see errors.pb.js), and the count increment itself is a single
//    atomic statement (`count = MIN(count + n, 1e9)`), so no update is lost.
//
//    The old dedupe was a 5-minute window. With a unique signature a repeated
//    error keeps its row forever and `firstSeen`/`lastSeen` bracket the span,
//    which is what an operator wants to see anyway; the count is clamped at
//    1e9 so it cannot run away.
//
// 2. `overlay_error_writes` is a tiny per-user-per-minute write counter. The
//    route increments it with one upsert before touching `overlay_errors`, so
//    dedupe updates count against the write budget too (60 writes/min/user):
//    otherwise a page throwing in a loop could hammer the same row forever
//    while only ever creating one row.
//
// Legacy rows get `signature = id` (unique by construction) so the index can
// be created over pre-existing data; an old row simply never dedupes with a
// new report, which costs at most one extra row once.
migrate(
  (app) => {
    const errors = app.findCollectionByNameOrId("overlay_errors");
    errors.fields.add(new Field({ type: "text", name: "signature", max: 64 }));
    // The old (user, message, stack) lookup index is replaced by the unique
    // signature index; keeping a full 5KB-text index would only add writes.
    errors.indexes = errors.indexes.filter((i) => String(i).indexOf("idx_overlay_errors_dedupe") === -1);
    app.save(errors);

    // Every legacy row would otherwise default to `signature = ''` and collide
    // in the unique index; the record id is unique by construction.
    for (const row of app.findAllRecords("overlay_errors")) {
      row.set("signature", row.id);
      app.save(row);
    }

    // Only now can the unique index exist: every row has a distinct signature.
    errors.indexes.push("CREATE UNIQUE INDEX idx_overlay_errors_signature ON overlay_errors (user, signature)");
    app.save(errors);

    const writes = new Collection({
      type: "base",
      name: "overlay_error_writes",
      listRule: null,
      viewRule: null,
      createRule: null,
      updateRule: null,
      deleteRule: null,
      fields: [
        // Plain text, not a relation: the counter is internal bookkeeping and
        // must also work for a superuser report (no `user`), keyed by "-".
        { type: "text", name: "user", required: true, max: 15 },
        // "YYYY-MM-DDTHH:MM" — one bucket per user per wall-clock minute.
        { type: "text", name: "minute", required: true, max: 16 },
        { type: "number", name: "writes" },
      ],
      // The upsert's ON CONFLICT target.
      indexes: ["CREATE UNIQUE INDEX idx_overlay_error_writes_bucket ON overlay_error_writes (user, minute)"],
    });
    app.save(writes);
  },
  (app) => {
    const errors = app.findCollectionByNameOrId("overlay_errors");
    errors.indexes = errors.indexes.filter((i) => String(i).indexOf("idx_overlay_errors_signature") === -1);
    errors.fields.removeByName("signature");
    app.save(errors);
    app.delete(app.findCollectionByNameOrId("overlay_error_writes"));

    // Recreate the lookup index EXACTLY as 1767000500 created it, so `down`
    // leaves the collection byte-identical to its pre-0600 shape (the up side
    // dropped it with its own filter). scripts/check-migrations.mjs asserts
    // the recreated SQL string after reverting only this migration.
    const restored = app.findCollectionByNameOrId("overlay_errors");
    restored.indexes.push(
      "CREATE INDEX idx_overlay_errors_dedupe ON overlay_errors (user, message, stack)"
    );
    app.save(restored);
  }
);
