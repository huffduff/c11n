// pb_hooks/errors.pb.js — Phase 6.8: the overlay error beacon.
//
// POST /api/c11n/errors (the overlay calls it through the proxy at
// /__c11n/pb/api/c11n/errors, so the proxy has already turned the httpOnly
// session cookie into Authorization).
//
// Why a route and not the collection's createRule:
//   - same-origin JSON is required (a cross-site form cannot send it, and
//     Sec-Fetch-Site covers browsers that omit Origin on same-origin POSTs);
//   - the caller must be an enabled `users` account, and the row's `user` is
//     the server's answer, never the body's;
//   - identical message+stack reports collapse into one row per user (unique
//     signature, migration 1767000600), with an atomic count increment;
//   - at most 20 NEW signatures per user per minute, and at most 60 writes
//     (inserts AND dedupe updates) per user per minute. Dedupe updates are
//     counted on purpose: a loop on one error would otherwise rewrite the same
//     row forever while the row count stays at 1.
//
// The dedupe is a find-then-insert with a unique-index backstop, not a
// transaction: the insert either wins or fails with `validation_not_unique`,
// and the loser retries as an atomic UPDATE. Two tabs cannot create two rows
// and no increment is lost.
//
// Field sizes are capped here as well as on the collection (a hostile page can
// post anything): truncation, never rejection, because a beacon that throws
// because its stack was long is useless. `message` is the one required value.
//
// The client NEVER throws on a failed report (lib/errors.ts); this route can
// therefore answer 400/401/403/429 without breaking the reviewed page.

routerAdd("POST", "/api/c11n/errors", (e) => {
  // Locals, not the file-level consts: a registered handler runs in a pooled
  // JSVM runtime that does not carry this module's top-level bindings.
  const WRITES_PER_MINUTE = 60;
  const NEW_SIGNATURES_PER_MINUTE = 20;
  const COUNT_MAX = 1000000000;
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
  // The overlay call site that reported the error ("api.request",
  // "vue:render function"). Part of the signature: the same message from two
  // different overlay paths is two findings, not one.
  const context = text("context", 64);

  // Client-side batching sends one report with a count; a hostile body cannot
  // claim more than 1000 events in one request.
  let count = Number(body.count);
  if (!isFinite(count) || count < 1) count = 1;
  count = Math.floor(count);
  if (count > 1000) count = 1000;

  const now = new Date().toISOString().replace("T", " ");
  const userId = caller ? caller.id : String(body.user || "");
  const bucketUser = userId || "-";

  // ---- write budget: 60 inserts + dedupe updates per user per minute ------
  // One atomic upsert, so concurrent requests cannot lose a count. The check
  // happens AFTER the increment on purpose: rejected attempts are writes too.
  const minute = new Date().toISOString().slice(0, 16);
  let writes = 0;
  try {
    const row = new DynamicModel({ writes: 0 });
    e.app
      .db()
      .newQuery(
        "INSERT INTO overlay_error_writes (id, user, minute, writes) VALUES ({:id}, {:user}, {:minute}, 1) " +
          "ON CONFLICT(user, minute) DO UPDATE SET writes = writes + 1 RETURNING writes"
      )
      .bind({
        id: $security.randomStringWithAlphabet(15, "abcdefghijklmnopqrstuvwxyz0123456789"),
        user: bucketUser,
        minute: minute,
      })
      .one(row);
    writes = Number(row.writes || 0);
    if (writes === 1) {
      // A fresh bucket: prune buckets older than 10 minutes (no timer in the
      // JSVM; doing it once per user-minute keeps it to one cheap statement).
      const cut = new Date(Date.now() - 10 * 60 * 1000).toISOString().slice(0, 16);
      e.app.db().newQuery("DELETE FROM overlay_error_writes WHERE minute < {:cut}").bind({ cut: cut }).execute();
    }
  } catch (err) {
    e.app.logger().error("overlay error write counter failed", "error", String(err));
    return e.json(500, { message: "error reporting is unavailable" });
  }
  if (writes > WRITES_PER_MINUTE) {
    return e.json(429, { message: "error report write limit reached; try again later" });
  }

  // ---- identity of the error: sha256(message \n stack \n context) ----------
  const signature = $security.sha256(message + "\n" + stack + "\n" + context);

  const findBySignature = () => {
    try {
      if (!userId) {
        return e.app.findFirstRecordByFilter("overlay_errors", "signature = {:signature} && user = ''", {
          signature: signature,
        });
      }
      return e.app.findFirstRecordByFilter(
        "overlay_errors",
        "user = {:user} && signature = {:signature}",
        { user: userId, signature: signature }
      );
    } catch (err) {
      return null;
    }
  };

  // Atomic, clamped increment. Built by hand so an absent optional field is
  // simply not overwritten (no repeated named placeholders).
  const bumpExisting = (existing) => {
    let setSql = "count = MIN(count + {:add}, {:max}), lastSeen = {:now}";
    const params = { add: count, max: COUNT_MAX, now: now, id: existing.id };
    if (url) {
      setSql += ", url = {:url}";
      params.url = url;
    }
    if (ua) {
      setSql += ", ua = {:ua}";
      params.ua = ua;
    }
    if (version) {
      setSql += ", version = {:version}";
      params.version = version;
    }
    const row = new DynamicModel({ count: 0 });
    e.app
      .db()
      .newQuery("UPDATE overlay_errors SET " + setSql + " WHERE id = {:id} RETURNING count")
      .bind(params)
      .one(row);
    return { id: existing.id, count: Number(row.count || 0), deduped: true };
  };

  const existing = findBySignature();
  if (existing) {
    return e.json(200, bumpExisting(existing));
  }

  // ---- rate limit: 20 new signatures per user per minute ------------------
  if (userId) {
    const row = new DynamicModel({ n: 0 });
    e.app
      .db()
      .newQuery(
        "SELECT COUNT(*) AS n FROM overlay_errors WHERE user = {:user} AND created >= {:cut}"
      )
      .bind({
        user: userId,
        cut: new Date(Date.now() - 60 * 1000).toISOString().replace("T", " "),
      })
      .one(row);
    if (Number(row.n) >= NEW_SIGNATURES_PER_MINUTE) {
      return e.json(429, { message: "error report rate limit reached; try again later" });
    }
  }

  // ---- create; a concurrent identical insert loses to the unique index ----
  const collection = e.app.findCollectionByNameOrId("overlay_errors");
  const record = new Record(collection);
  record.set("message", message);
  record.set("stack", stack);
  record.set("url", url);
  record.set("ua", ua);
  record.set("version", version);
  record.set("context", context);
  record.set("count", count);
  record.set("signature", signature);
  record.set("firstSeen", now);
  record.set("lastSeen", now);
  if (userId) {
    record.set("user", userId);
  }
  try {
    e.app.save(record);
  } catch (err) {
    // Someone else inserted the same (user, signature) between our SELECT and
    // this INSERT: fold into their row with the same atomic increment.
    const winner = findBySignature();
    if (!winner) {
      e.app.logger().error("overlay error insert failed", "error", String(err));
      throw err;
    }
    return e.json(200, bumpExisting(winner));
  }
  return e.json(200, { id: record.id, count: count, deduped: false });
});
