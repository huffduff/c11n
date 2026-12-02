/// <reference path="../pb_data/types.d.ts" />

// 6.4 — cap `comments.anchorMeta` at 4 KB.
//
// The json field was created with the PocketBase default-ish 50 KB (init
// migration). Since 6.4 it also carries reviewer context (viewport, DPR, raw
// UA), which is a few hundred bytes — 50 KB is room for a client to stuff
// arbitrary data into a comment row the whole deployment reads. 4 KB fits the
// anchor (selector-derived tag/text/rect) plus context with a wide margin and
// still leaves no useful abuse surface.
//
// Reversible: down restores 50 KB. Rows are untouched either way; maxSize is
// a write-time validation, not a migration of stored values.
migrate((app) => {
  const comments = app.findCollectionByNameOrId("comments");
  const field = comments.fields.getByName("anchorMeta");
  if (!field) throw new Error("comments.anchorMeta is missing");
  field.maxSize = 4096;
  app.save(comments);
}, (app) => {
  const comments = app.findCollectionByNameOrId("comments");
  const field = comments.fields.getByName("anchorMeta");
  if (!field) throw new Error("comments.anchorMeta is missing");
  field.maxSize = 50000;
  app.save(comments);
});
