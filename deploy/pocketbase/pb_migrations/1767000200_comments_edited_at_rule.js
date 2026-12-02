/// <reference path="../pb_data/types.d.ts" />

// 6.6 — `editedAt` is server-owned: the non-author branch cannot write it.
//
// pb_hooks/immutable.pb.js owns the value (stamped only on a real body edit;
// a client-sent value is restored). This migration is the rule-level floor for
// the deployment that ships migrations but forgets the hooks dir: an owner or
// team member resolving/reopening someone else's thread must not be able to
// set `editedAt` in the same PATCH (the rule already blocks author, project,
// seq, path, selector and anchorMeta there).
//
// The author branch is deliberately left alone: an author's PATCH may carry
// `editedAt` (a form or a full-record PUT echoes it), and the hook drops the
// client value instead of rejecting the request. The create rule is likewise
// untouched — the hook forces the field empty on create.
//
// New migration rather than an edit of 1766000100: applied migrations are
// append-only here, so a deployed database has their history.
migrate((app) => {
  const comments = app.findCollectionByNameOrId("comments");
  comments.updateRule =
    '@request.auth.id != "" && @request.auth.role != "" && (' +
    '(author = @request.auth.id && (@request.auth.role != "agent" || @request.body.resolved:isset = false))' +
    ' || ((@request.auth.role = "owner" || @request.auth.role = "team")' +
    " && @request.body.body:isset = false" +
    " && @request.body.selector:isset = false" +
    " && @request.body.anchorMeta:isset = false" +
    " && @request.body.path:isset = false" +
    " && @request.body.author:isset = false" +
    " && @request.body.project:isset = false" +
    " && @request.body.seq:isset = false" +
    " && @request.body.editedAt:isset = false" +
    "))";
  app.save(comments);
}, (app) => {
  // Back to the 1766000100 shape.
  const comments = app.findCollectionByNameOrId("comments");
  comments.updateRule =
    '@request.auth.id != "" && @request.auth.role != "" && (' +
    '(author = @request.auth.id && (@request.auth.role != "agent" || @request.body.resolved:isset = false))' +
    ' || ((@request.auth.role = "owner" || @request.auth.role = "team")' +
    " && @request.body.body:isset = false" +
    " && @request.body.selector:isset = false" +
    " && @request.body.anchorMeta:isset = false" +
    " && @request.body.path:isset = false" +
    " && @request.body.author:isset = false" +
    " && @request.body.project:isset = false" +
    " && @request.body.seq:isset = false" +
    "))";
  app.save(comments);
});
