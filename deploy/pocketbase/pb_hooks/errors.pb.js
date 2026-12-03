// pb_hooks/errors.pb.js — Phase 6.8: the overlay error beacon.
//
// POST /api/c11n/errors (the overlay calls it through the proxy at
// /__c11n/pb/api/c11n/errors, so Caddy has already turned the httpOnly
// session cookie into Authorization).
//
// Why a route and not the collection's createRule:
//   - same-origin JSON is required (a cross-site form cannot send it, and
//     Sec-Fetch-Site covers browsers that omit Origin on same-origin POSTs);
//   - the caller must be an enabled `users` account, and the row's `user` is
//     the server's answer, never the body's;
//   - identical message+stack reports within 5 minutes collapse into one row
//     with an incremented `count` instead of flooding the table;
//   - at most 20 NEW signatures per user per minute. Deduped reports still
//     increment (a repeating error is one signal, not 100), which is what the
//     client-side batching relies on.
//
// Field sizes are capped here as well as on the collection (a hostile page can
// post anything): truncation, never rejection, because a beacon that throws
// because its stack was long is useless. `message` is the one required value.
//
// The client NEVER throws on a failed report (lib/errors.ts); this route can
// therefore answer 400/401/403/429 without breaking the reviewed page.
routerAdd("POST", "/api/c11n/errors", (e) => {
  e.response.header().set("Cache-Control", "private, no-store");

  let sameOrigin = null;
  try {
    sameOrigin = require(`${__hooks}/lib/c11n.js`).sameOriginJson;
  } catch (err) {
    sameOrigin = null;
  }
  if (typeof sameOrigin !== "function") {
    return e.json(500, { message: "error reporting is not configured" });
  }
  const refused = sameOrigin(e);
  if (refused) {
    return e.json(refused.status, { message: refused.message });
  }

  const isSuperuser = e.hasSuperuserAuth();
  const caller = isSuperuser ? null : e.auth && e.auth.collection().name === "users" ? e.auth : null;
  if (!isSuperuser && !caller) {
    return e.json(401, { message: "sign in to report an error" });
  }
  if (caller && caller.get("disabled")) {
    return e.json(403, { message: "this account is disabled" });
  }

  const body = e.requestInfo().body || {};

  const text = (key, max) => {
    const value = body[key] === undefined || body[key] === null ? "" : String(body[key]);
    return value.length > max ? value.slice(0, max) : value;
  };
  const message = text("message", 1024).trim();
  if (!message) {
    return e.json(400, { message: "message is required" });
  }
  const stack = text("stack", 4096);
  const url = text("url", 1024);
  const ua = text("ua", 512);
  const version = text("version", 64);

  // Client-side batching sends one report with a count; a hostile body cannot
  // claim more than 1000 events in one request.
  let count = Number(body.count);
  if (!isFinite(count) || count < 1) count = 1;
  count = Math.floor(count);
  if (count > 1000) count = 1000;

  const now = new Date().toISOString();
  const userId = caller ? caller.id : String(body.user || "");

  // ---- dedupe: same user + message + stack within 5 minutes --------------
  // PocketBase stores dates with a SPACE separator; a filter string with a `T`
  // compares as text and silently matches nothing (same note as the invite
  // rate limiter). Rewrite the separator.
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString().replace("T", " ");
  let existing = null;
  if (userId) {
    try {
      existing = e.app.findFirstRecordByFilter(
        "overlay_errors",
        "user = {:user} && message = {:message} && stack = {:stack} && lastSeen >= {:cut}",
        { user: userId, message: message, stack: stack, cut: fiveMinutesAgo }
      );
    } catch (err) {
      existing = null;
    }
  }
  if (existing) {
    existing.set("count", Number(existing.get("count") || 0) + count);
    existing.set("lastSeen", now);
    if (ua) existing.set("ua", ua);
    if (url) existing.set("url", url);
    if (version) existing.set("version", version);
    e.app.save(existing);
    return e.json(200, { id: existing.id, count: existing.get("count"), deduped: true });
  }

  // ---- rate limit: 20 new signatures per user per minute -----------------
  if (userId) {
    const row = new DynamicModel({ n: 0 });
    e.app
      .db()
      .newQuery(
        "SELECT COUNT(*) AS n FROM overlay_errors WHERE user = {:user} AND created >= {:cut}"
      )
      .bind({ user: userId, cut: new Date(Date.now() - 60 * 1000).toISOString().replace("T", " ") })
      .one(row);
    if (Number(row.n) >= 20) {
      return e.json(429, { message: "error report rate limit reached; try again later" });
    }
  }

  // ---- create -------------------------------------------------------------
  const collection = e.app.findCollectionByNameOrId("overlay_errors");
  const record = new Record(collection);
  record.set("message", message);
  record.set("stack", stack);
  record.set("url", url);
  record.set("ua", ua);
  record.set("version", version);
  record.set("count", count);
  record.set("firstSeen", now);
  record.set("lastSeen", now);
  if (userId) {
    record.set("user", userId);
  }
  e.app.save(record);
  return e.json(200, { id: record.id, count: count, deduped: false });
});
