/// <reference path="../pb_data/types.d.ts" />

// 6.9 — session lifecycle fields on `users` (ADR 0006, amended 2026-12-02).
//
// `disabled` is the revoked flag. Revoking a member sets it and rotates the
// user's tokenKey, so every live session dies immediately; the flag keeps new
// claims and links from working until an owner/team re-invites the address
// (the invite route clears it). It is a real column rather than "no role"
// because the role must survive a revoke: re-inviting restores the same
// account, and the audit trail still says who they were.
//
// `sessionIssuedAt` is retained but no longer written: renewal is decided per
// session from the presented token's own exp (round-1 review), so two devices
// on one account do not share a clock. The column stays for the rule floor and
// the migration history rather than being dropped in the same task.
//
// ROLLBACK: dropping `disabled` makes every account claimable again on the next
// `up` (the backfill sets false); tokenKeys stay rotated, so old sessions stay
// dead. Re-invite is the intended undo; do not roll this back on a live site.
//
// Both are hooks-and-superusers only, like the rest of the identity columns:
// `users.updateRule` (migration 1764001100's floor) already refuses `role`,
// `email` and `verified` from the account itself, and C1's hook in
// identity.pb.js refuses those three by name. Neither field is in that list,
// so the hook also refuses `disabled` and `sessionIssuedAt` from a self-PATCH
// (see the `guarded` array there); without it any signed-in user could revive
// their revoked account, or stop renewing to keep a token they know is soon
// to be revoked.
//
// The backfill leaves `sessionIssuedAt` empty: an existing session has no
// recorded issue time, and the renewal check treats empty as "old" so the
// first request after deploy rolls it onto the new lifetime.
migrate((app) => {
  const users = app.findCollectionByNameOrId("users");

  users.fields.add(
    new Field({
      type: "bool",
      name: "disabled",
    })
  );
  users.fields.add(
    new Field({
      type: "date",
      name: "sessionIssuedAt",
    })
  );
  app.save(users);

  // Rule-level floor for the same two columns, in the shape 1764001100 uses
  // for role/email/verified: a deployment that ships migrations but not
  // pb_hooks would otherwise let a revoked account PATCH `disabled: false`
  // (or freeze its own renewal clock) through the self-update rule. The hook
  // is still the primary guard; this only closes the hooks-missing case.
  if (users.updateRule) {
    users.updateRule =
      String(users.updateRule) +
      " && @request.body.disabled:isset = false && @request.body.sessionIssuedAt:isset = false";
    app.save(users);
  }

  // Explicit false for existing rows: PocketBase stores an unset bool as
  // false, but a full-record validation on a row with a null value is the kind
  // of edge the role backfill already had to avoid.
  app.db().newQuery("UPDATE users SET disabled = false WHERE disabled IS NULL").execute();
}, (app) => {
  // Dropping the fields leaves the rows (and every other column) alone. The
  // rule clauses are removed by string surgery (all occurrences, and a NULL
  // rule stays NULL, as in 1767000200's down) so this cannot clobber a later
  // rule edit that kept them.
  const users = app.findCollectionByNameOrId("users");
  if (users.updateRule !== null && users.updateRule !== undefined) {
    users.updateRule = String(users.updateRule)
      .split(" && @request.body.disabled:isset = false")
      .join("")
      .split(" && @request.body.sessionIssuedAt:isset = false")
      .join("");
  }
  users.fields.removeByName("disabled");
  users.fields.removeByName("sessionIssuedAt");
  app.save(users);
});
