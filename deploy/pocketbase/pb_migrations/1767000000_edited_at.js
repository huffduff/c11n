/// <reference path="../pb_data/types.d.ts" />

// 6.6 — `editedAt` on comments and replies.
//
// The overlay needs to say "(edited)" only when a body was really rewritten,
// and `updated` cannot answer that: resolve/reopen and triage all bump
// `updated` without touching the text, so a resolved thread would wear an
// "(edited)" badge it never earned. A dedicated date is written by
// pb_hooks/immutable.pb.js exactly when `body` changes on an update.
//
// Date, not autodate: autodate would fire on every update, which is the
// `updated` problem again. Null means "never edited" — every existing row is
// left null on purpose (no backfill guess).
migrate((app) => {
  const comments = app.findCollectionByNameOrId("comments");
  comments.fields.add(new Field({ type: "date", name: "editedAt" }));
  app.save(comments);

  const replies = app.findCollectionByNameOrId("replies");
  replies.fields.add(new Field({ type: "date", name: "editedAt" }));
  app.save(replies);
}, (app) => {
  // Down leaves the rows alone: dropping the field is the whole reversal, and
  // the data it held is reconstructible from `updated` for anyone who needs
  // an approximation.
  const comments = app.findCollectionByNameOrId("comments");
  comments.fields.removeByName("editedAt");
  app.save(comments);

  const replies = app.findCollectionByNameOrId("replies");
  replies.fields.removeByName("editedAt");
  app.save(replies);
});
