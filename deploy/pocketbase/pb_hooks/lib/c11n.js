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
// Claim and renewal MUST agree on the cookie: name, Path=/, httpOnly,
// SameSite=Lax and `Secure` (httpOnly is the whole ADR 0006 point, and a
// renewal that dropped Secure would silently downgrade a year-long bearer).
// Returns the token so the caller can log nothing but the id.
const setSessionCookie = (e, user, ttlDays) => {
  // `newStaticAuthToken` takes NANOseconds (verified on 0.39.11).
  const token = user.newStaticAuthToken(ttlDays * 86400 * 1000000000)
  const secure = ($os.getenv("C11N_COOKIE_SECURE") || "true") !== "false"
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
// issue time; that avoids decoding `iat` and means a TTL change only affects
// tokens minted after it. A malformed token is PocketBase's problem (the
// route validates first); this returns false so the caller never renews what
// it could not read.
const sessionNeedsRenewal = (token, ttlDays) => {
  let payload = null
  try {
    payload = $security.parseUnverifiedJWT(token)
  } catch (err) {
    return false
  }
  const exp = Number(payload && payload.exp)
  if (!isFinite(exp) || exp <= 0) return false
  const issuedAtSeconds = exp - ttlDays * 86400
  return Date.now() / 1000 - issuedAtSeconds >= 86400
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

module.exports = { safeNext, setSessionCookie, sessionNeedsRenewal, sameOriginJson }