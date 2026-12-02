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
// This rule is a floor, not the guard: a deployment that ships migrations but
// NOT pb_hooks has no editedAt create guard and no 4 KB anchorMeta cap — rules
// alone cannot enforce either.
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
  // Remove only the clause this migration added, rather than restoring a
  // hard-coded copy of the 1766000100 rule: if a later migration extends the
  // same rule, a literal restore would silently drop that change, while a
  // string removal keeps whatever else is there.
  //
  // Two details that matter:
  //   - `split/join`, not `String.replace`: replace only removes the FIRST
  //     occurrence, so a rule that (legitimately) contains the clause twice
  //     would come back still mentioning editedAt.
  //   - a NULL rule stays NULL. `String(null ?? "")` produced "", which in
  //     PocketBase means "deny everyone" — a different rule from "no rule at
  //     all". The down must not grant or revoke anything the up did not.
  // Worst case the clause is absent and the split/join is a no-op.
  const comments = app.findCollectionByNameOrId("comments");
  if (comments.updateRule !== null && comments.updateRule !== undefined) {
    comments.updateRule = String(comments.updateRule)
      .split(" && @request.body.editedAt:isset = false")
      .join("");
    app.save(comments);
  }
});
