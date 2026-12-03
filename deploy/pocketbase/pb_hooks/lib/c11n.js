// pb_hooks/lib/c11n.js
// Shared JS helpers for the c11n hooks.
//
// Each PocketBase hook handler runs on a pooled goja Runtime. A JS *function*
// value kept in `$app.store()` was created on the loader's Runtime, so every
// concurrent request that calls it executes bytecode on that one Runtime — two
// requests writing the same goja maps. That is not a catchable JS error: Go
// aborts the whole process with `fatal error: concurrent map writes` (seen at
// ~100 concurrent unauthenticated `GET /api/c11n/session` requests).
//
// A `require()` inside the handler, by contrast, compiles (or fetches a cached
// copy of) the module on the calling Runtime, so each request has its own
// function objects. Rule: `$app.store()` holds primitives only (numbers,
// strings, booleans); code is shared through this module.
//
// PocketBase loads only `*.pb.js` from the hooks dir as hooks, so this file is
// inert until a handler requires it. The Dockerfile, docker-compose and
// scripts/stack.sh all copy/mount the whole pb_hooks directory, so lib/ ships.

// ---- I2: is this a same-origin path safe to redirect to? -------------------
// The old check looked for `//`, a backslash and `://`, which let
// `next=/%09//evil` through: the hook 302s to a Location holding a literal TAB
// and Chromium strips tabs while parsing, so the browser lands on `//evil`.
// CR, LF and NUL behave the same way; a backslash is normalised to `/` by the
// WHATWG parser (`/\evil` -> `//evil`).
//
// Rules, in order: at most 2048 bytes; no C0 control characters or DEL; no
// backslash; starts with exactly one `/` (so no protocol-relative `//`, and no
// absolute URL, which would not start with `/` at all). That is the same set
// `new URL(raw, "https://x.invalid").origin === "https://x.invalid"` accepts
// for a server-side redirect target.
//
// Returning null means "unsafe": callers drop `next` (or fall back to "/").
const safeNext = (raw) => {
  const value = String(raw || "")
  if (!value || value.length > 2048) return null
  if (/[\x00-\x1f\x7f]/.test(value)) return null
  if (value.indexOf("\\") !== -1) return null
  if (value.charAt(0) !== "/") return null
  if (value.charAt(1) === "/") return null
  return value
}

// ---- 6.9: one place that mints the session cookie --------------------------
// Claim, renewal and logout MUST agree on the cookie: name, Path=/, httpOnly,
// SameSite=Lax and `Secure` (httpOnly is the whole ADR 0006 point, and a
// renewal that dropped Secure would silently downgrade a year-long bearer).
// Returns the token so the caller can log nothing but the id.
//
// `Secure` is the DEFAULT and only an explicitly plain-http public origin turns
// it off: unset, empty, unparseable and https all keep Secure. A deployment
// that forgets to set `C11N_PUBLIC_URL` therefore gets the safe flag, not a
// year-long bearer token that rides plain http. Chromium treats
// http://127.0.0.1 (and localhost) as a secure context and stores a Secure
// cookie there anyway; WebKit does not, so forcing the flag unconditionally
// silently broke every sign-in in the WebKit e2e project while Chromium
// passed. That is why the http test stack sets an explicit http URL.
const sessionCookieSecure = () => {
  const publicUrl = ($os.getenv("C11N_PUBLIC_URL") || "").trim()
  return !/^http:\/\//i.test(publicUrl)
}

const setSessionCookie = (e, user, ttlDays) => {
  // `newStaticAuthToken` takes NANOseconds (verified on 0.39.11).
  const token = user.newStaticAuthToken(ttlDays * 86400 * 1000000000)
  const secure = sessionCookieSecure()
  e.setCookie(
    new Cookie({
      name: "c11n_session",
      value: token,
      path: "/",
      maxAge: ttlDays * 86400,
      secure: secure,
      httpOnly: true,
      // 2 is SameSite=Lax (Go's enum: 1 default, 2 lax, 3 strict, 4 none).
      sameSite: 2,
    })
  )
  return token
}

// ---- 6.9: is THIS session old enough to renew? ----------------------------
// Derived from the presented token, not from the user row. Two devices on one
// account carry their own issue times, so renewing one must not reset the
// other's clock (round-1 review of 6.9). PocketBase static tokens carry `exp`
// and were minted with the configured TTL, so `exp - TTL` is this token's
// issue time; that avoids decoding `iat`.
//
// A TTL change only affects the estimate, not validity: RAISING the TTL makes
// tokens minted under the old one look older than they are, so they renew on
// their next request and settle onto the new lifetime. That is harmless (the
// old token stays valid until its own exp) and is why no clock is stored.
//
// The window itself is `min(24h, TTL/2)`: a day is the sensible cadence for
// the year-long default, but a TTL of one day would otherwise renew only in
// its last second or never — at half the lifetime, a short deployment still
// rolls. `min` also keeps the threshold below the TTL for every legal value
// (C11N_SESSION_TTL_DAYS >= 1), so a fresh token is never immediately stale.
const renewalAfterSeconds = (ttlDays) => {
  const ttl = Number(ttlDays)
  if (!isFinite(ttl) || ttl <= 0) return 86400
  const half = (ttl * 86400) / 2
  return half < 86400 ? half : 86400
}

const sessionNeedsRenewal = (token, ttlDays) => {
  let payload = null
  try {
    payload = $security.parseUnverifiedJWT(token)
  } catch (err) {
    return false
  }
  const exp = Number(payload && payload.exp)
  if (!isFinite(exp) || exp <= 0) return false
  const issuedAtSeconds = exp - Number(ttlDays) * 86400
  return Date.now() / 1000 - issuedAtSeconds >= renewalAfterSeconds(ttlDays)
}

// ---- 6.9: same-origin JSON for the state-changing POSTs --------------------
// Claim has this logic inline (with its own 415/403 split). Renewal and revoke
// are new, and both need the same two headers claim checks: a JSON media type
// (a cross-site form cannot send it) and Origin == public origin or
// Sec-Fetch-Site: same-origin. Returns null when the request is acceptable,
// else {status, message}.
const sameOriginJson = (e) => {
  const mediaType = String(e.request.header.get("Content-Type") || "")
    .toLowerCase()
    .split(";")[0]
    .trim()
  if (mediaType !== "application/json") {
    return { status: 415, message: "this route requires application/json" }
  }
  const host = String(e.request.header.get("Host") || "")
  let scheme = e.isTLS() ? "https" : "http"
  const forwardedProto = String(e.request.header.get("X-Forwarded-Proto") || "")
  if (forwardedProto) scheme = forwardedProto.split(",")[0].trim()
  const publicUrl = $os.getenv("C11N_PUBLIC_URL") || ""
  const publicOrigin = publicUrl ? publicUrl.replace(/\/+$/, "") : scheme + "://" + host
  const origin = String(e.request.header.get("Origin") || "")
  const fetchSite = String(e.request.header.get("Sec-Fetch-Site") || "")
  if (!(origin && origin === publicOrigin) && fetchSite !== "same-origin") {
    return { status: 403, message: "cross-origin request refused" }
  }
  return null
}

// ---- 6.9: close a user's open realtime (SSE) streams -----------------------
// Rotating `tokenKey` kills the next HTTP request, but an SSE connection is
// already authenticated and never re-checked: without this, a revoked account
// keeps receiving new comments live until it reconnects. Iterate the broker's
// clients and unregister every one whose auth context is this user; unregister
// discards the client, which closes its channel and ends the stream server-side
// (verified: no further events, stream closed).
//
// Best effort by design: a failure here must never turn a successful revoke or
// logout into an error. The caller logs the count.
const dropRealtimeClients = (app, userId) => {
  const target = String(userId || "")
  if (!target) return 0
  let dropped = 0
  try {
    const broker = app.subscriptionsBroker()
    const clients = broker.clients()
    // `clients()` is a map keyed by connection id; `for..in` works for both a
    // plain object and the JSVM's dict wrapper, unlike Object.keys on some
    // binding versions.
    for (const clientId in clients) {
      try {
        const client = clients[clientId]
        const auth = client.get("auth")
        if (auth && String(auth.id || "") === target) {
          broker.unregister(clientId)
          dropped++
        }
      } catch (err) {
        // A client that disappeared mid-iteration is not an error.
      }
    }
  } catch (err) {
    return dropped
  }
  return dropped
}

module.exports = { safeNext, setSessionCookie, sessionCookieSecure, sessionNeedsRenewal, renewalAfterSeconds, sameOriginJson, dropRealtimeClients }