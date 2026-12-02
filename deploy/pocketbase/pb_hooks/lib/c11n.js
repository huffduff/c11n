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

module.exports = { safeNext }