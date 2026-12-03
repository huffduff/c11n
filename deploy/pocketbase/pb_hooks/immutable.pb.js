// pb_hooks/immutable.pb.js
// Author, project and seq (comments) / author and comment (replies) are
// immutable after create (S2, ADR 0008).
//
// Superusers are exempt: repairing a mis-set seq, author or comment is an
// admin job, and an admin behind the same 400 would have to edit SQLite by
// hand. The exemption is `e.hasSuperuserAuth()` (a superuser request carries
// no `@request.auth` record, so the rule strings never see it either); for
// every other caller the check below is unchanged.
//
// Why a hook and not the rule string: PocketBase API rules can only say
// "this request body must not contain field X". That is a blocklist, and it
// has two holes the assessment found: a field the rule forgets (`seq`) is
// writable by anyone, and the author branch of the rule has to allow every
// field so the author can edit their own body — including `author` and
// `project`. Comparing against the stored row closes both.
//
// The rule is not even a complete blocklist: `field+` modifiers on text/json
// fields pass `:isset` checks and PocketBase silently ignores them (verified:
// 200, no write). So the rule-level floor in migration
// 1764000300_comments_update_rule_floor is a backstop for "hooks dir
// missing", not the primary guard — this file is.
//
// `e.record.original()` returns the DB state before the request was applied
// (types.d.ts, 0.39.11), so a client that echoes unchanged fields back — a
// full-record PUT, or a PATCH built from a form — is still accepted. Only a
// real change is rejected.
//
// 400, not 403: an immutable field in the body is a malformed request, not a
// permission problem, and 400 is what the e2e permission specs assert.
//
// The two handlers are written out in full rather than sharing a helper:
// PocketBase's JSVM runs each .pb.js file in its own scope pool, and a
// top-level `function` is NOT visible from the handler when it runs later —
// calling one throws a ReferenceError, which PocketBase surfaces as a bare
// 400 on every update (this hook rejected valid edits until the logic was
// inlined).
//
// Phase 3 adds the role matrix on top; this hook stays as-is.
//
// 6.4: `comments.anchorMeta` is capped at 4 KB at CREATE time only. It used to
// be a `maxSize: 4096` on the field (migration 1767000100), which was wrong:
// PocketBase validates the WHOLE record on every save, not just the fields in
// the request, so one pre-existing row with a larger anchorMeta made every
// later update of that row fail with `validation_json_size_limit` — even as a
// superuser, i.e. unrepairable through the API. The field stays at its 50 KB
// storage limit and this hook is the only cap; the field is immutable after
// create, so an update can never need to re-check it.
//
// The cap is measured in real UTF-8 BYTES. On create the JSVM hands a json
// value back as its raw bytes — a plain Array of numbers, one per byte
// (verified on 0.39.11: a 3072-byte ASCII payload arrives as an array of 3072
// numbers, and a 1500-emoji payload as 6000). `JSON.stringify` of that array
// would count ~4 characters per byte and quietly turn the cap into ~1 KB.
// TextEncoder does not exist in the goja JSVM (also verified), which is why
// this does not try to re-encode the value.
//
// The array is the ONLY shape 0.39.11 produces here. A non-array is therefore
// a broken assumption, not a case to guess at: the previous code had a
// hand-rolled UTF-8 fallback for it that nothing could reach or test. It now
// fails closed (400) instead, because a silent miscount is a storage cap that
// no longer holds.
//
// Superusers are exempt here for the same reason as below, and it is what lets
// a seed/repair write an oversized row (simulating data from before the cap);
// scripts/check-anchor-meta.mjs proves such a row still updates.
onRecordCreateRequest((e) => {
  if (e.hasSuperuserAuth()) {
    return e.next();
  }
  const value = e.record.get("anchorMeta");
  if (!Array.isArray(value)) {
    throw new BadRequestError("anchorMeta must arrive as a byte array");
  }
  // Raw byte array: its length is the byte size, no serialisation needed.
  const bytes = value.length;
  if (bytes > 4096) {
    throw new BadRequestError("anchorMeta exceeds 4096 bytes (" + bytes + ")");
  }
  // 6.6: editedAt is server-owned from the first write; a client cannot create
  // a comment that already claims to be edited.
  e.record.set("editedAt", "");
  e.next();
}, "comments");

onRecordCreateRequest((e) => {
  if (e.hasSuperuserAuth()) {
    return e.next();
  }
  // 6.6: same server-owned editedAt on create (see comments above).
  e.record.set("editedAt", "");
  e.next();
}, "replies");

onRecordUpdateRequest((e) => {
  // Superuser repair path (e2e/specs/permissions.spec.ts pins both sides).
  if (e.hasSuperuserAuth()) {
    return e.next();
  }
  const original = e.record.original();
  const immutable = ["author", "project", "seq", "path", "selector"];
  for (let i = 0; i < immutable.length; i++) {
    const field = immutable[i];
    // Relation fields normalise to a string id, seq to a number. Compare as
    // strings so an echoed 0/"0" or null/"" doesn't look like a change.
    const before = String(original.get(field) ?? "");
    const after = String(e.record.get(field) ?? "");
    if (before !== after) {
      throw new BadRequestError(field + " is immutable");
    }
  }
  // anchorMeta is a JSON field: the getter may hand back an object or its
  // raw string depending on the side, so compare the serialised form.
  const metaBefore = JSON.stringify(original.get("anchorMeta") ?? null);
  const metaAfter = JSON.stringify(e.record.get("anchorMeta") ?? null);
  if (metaBefore !== metaAfter) {
    throw new BadRequestError("anchorMeta is immutable");
  }
  // 6.6: stamp a body edit so the UI can show "(edited)". Compared against the
  // stored row for the same reason as the fields above — a PATCH that echoes
  // an unchanged body (a full-record PUT, a form) is not an edit. editedAt is
  // server-owned: a client-sent value is never trusted, and when the body did
  // not change the stored value is restored (the field stays un-forgeable and
  // un-clearable). Superusers returned above, so an admin repair does not set
  // it; that is acceptable, the badge is a reviewer-facing courtesy.
  const beforeBody = String(original.get("body") ?? "");
  const afterBody = String(e.record.get("body") ?? "");
  if (beforeBody !== afterBody) {
    e.record.set("editedAt", new Date().toISOString());
  } else {
    // Server-owned: a client value is ignored, not rejected (an echoed
    // full-record PUT must still succeed). Restore the stored value.
    e.record.set("editedAt", original.get("editedAt") ?? "");
  }
  // Request hooks must hand control back to PocketBase's default handler;
  // without e.next() the update is skipped and the API answers 200 with the
  // record unchanged (hit while building this hook: valid edits "succeeded"
  // and silently did nothing).
  e.next();
}, "comments");

onRecordUpdateRequest((e) => {
  if (e.hasSuperuserAuth()) {
    return e.next();
  }
  const original = e.record.original();
  const immutable = ["author", "comment"];
  for (let i = 0; i < immutable.length; i++) {
    const field = immutable[i];
    const before = String(original.get(field) ?? "");
    const after = String(e.record.get(field) ?? "");
    if (before !== after) {
      throw new BadRequestError(field + " is immutable");
    }
  }
  // 6.6: same body-edit stamp as comments (see there for the why).
  const beforeBody = String(original.get("body") ?? "");
  const afterBody = String(e.record.get("body") ?? "");
  if (beforeBody !== afterBody) {
    e.record.set("editedAt", new Date().toISOString());
  } else {
    // Server-owned: a client value is ignored, not rejected (an echoed
    // full-record PUT must still succeed). Restore the stored value.
    e.record.set("editedAt", original.get("editedAt") ?? "");
  }
  e.next();
}, "replies");
