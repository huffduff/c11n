/**
 * Overlay error beacon (6.8).
 *
 * The overlay runs inside somebody else's page; a failed API call or a broken
 * overlay component there is invisible to the team. This module reports ONLY
 * failures that reach overlay code — never by inspecting a stack:
 *
 * - explicit reports from the overlay's own `catch` blocks (`api.ts` hands
 *   every 5xx and network failure to `reportOverlayError` with the call site
 *   as `context`; a 4xx is the user's answer, not an overlay bug, so it stays
 *   out);
 * - Vue's `app.config.errorHandler` for the OVERLAY's own app instance
 *   (`main.ts`), which Vue calls for errors raised while that instance
 *   renders, so it is structurally attributed too.
 *
 * There is no `window.onerror` / `unhandledrejection` listener: no host error
 * is ever ATTRIBUTED to the overlay by a global listener. What IS reported is
 * anything that passes through an overlay `catch` block or the overlay app's
 * Vue `errorHandler` — an app-patched `fetch` the overlay calls, a host
 * callback the overlay invokes, a component that throws while the overlay
 * renders — with its message (query/fragment scrubbed) and only overlay-bundle
 * stack frames. The stack is used to KEEP the frames that point at the overlay
 * bundle and never decides whether to report, so a misparsed frame can drop
 * information but cannot leak app URLs. Every non-overlay frame (app script,
 * CDN chunk, `eval`, prose) is dropped outright; no `<app frame omitted>`
 * marker is emitted, and if no overlay frame survives, no stack is sent.
 *
 * CAVEAT (deliberate, documented in docs/architecture.md and ADR 0004): an
 * overlay error that escapes every overlay `catch` and the Vue error handler
 * is NOT reported. That includes an unhandled promise rejection in
 * non-component overlay code and anything thrown from a `setTimeout`/event
 * callback in the overlay. Catching those would require a global listener,
 * which is exactly the stack-based attribution this design removes.
 *
 * Message scrubbing stays as it was: the query/fragment of any URL-shaped
 * token is replaced with `?…`/`#…`. Path segments (including hash-route paths
 * such as `#/reset/:token`) are kept as identity — an accepted residual
 * documented in ADR 0010.
 *
 * Transport is a small client-side batch: identical message+stack+context
 * triples are counted locally, flushed once after a short delay, and sent as
 * one POST. The server dedupes again (unique signature per user) so two tabs
 * or two flushes still collapse. Nothing here ever throws into the page: a
 * failed report is dropped, because the beacon must not become the error.
 */
import { beaconPageKey } from './url'
import { OVERLAY_VERSION } from './version'

/** The bundle Caddy serves and injects (deploy/Caddyfile). Compared as a URL
 *  PATHNAME, exactly: query and fragment never matter, and a path that merely
 *  contains or mentions the bundle path does not match. */
const OVERLAY_PATH = '/__c11n/overlay.js'
/** Base used to parse relative frame locations; never fetched. */
const FRAME_BASE = 'http://c11n.invalid'
/** Same-origin PocketBase route, behind the session gate. */
const ENDPOINT = '/__c11n/pb/api/c11n/errors'
/** Wait this long after the first queued error before flushing. */
const FLUSH_DELAY_MS = 2000
/** A page that throws in a loop cannot grow the queue without bound. */
const MAX_UNIQUE = 20
/** Matches the route's per-request cap. */
const MAX_COUNT = 1000

/**
 * A token that looks like a path or URL followed by a query or fragment: the
 * `?`/`#` is preceded by something containing `/` or `.` (a scheme, a host, a
 * relative API path such as `api/orders`, a filename). Prose like
 * "why? because" contains neither, so it survives, and a bare `#t=…` with no
 * path in front of it is not a URL and is left alone.
 *
 * This is the ONLY scrubbing applied to free text: the query/fragment of a
 * URL-shaped token — absolute or relative, with or without a leading slash —
 * is replaced with `?…`/`#…`. Path segments are never rewritten (that needs
 * site knowledge — see ADR 0010's residual), so a token that lives in a route
 * path or a hash route (`/#/reset/SECRET`) is stored as-is in a message, a
 * page key or a comment's page key.
 */
const URL_WITH_QUERY = /([^\s?#)"]*[./][^\s?#)"]*)([?#])[^\s)"]+/g

interface Pending {
  message: string
  stack: string
  url: string
  context: string
  count: number
}

const pending = new Map<string, Pending>()
let timer: ReturnType<typeof setTimeout> | null = null
let flushing = false

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/** Replace the query/fragment of any URL-shaped token in free text with `?…` / `#…`. */
function scrubText(text: string): string {
  return text.replace(URL_WITH_QUERY, (_all, base: string, sep: string) => `${base}${sep}…`)
}

/**
 * The script location of one stack-frame line, in any engine's syntax:
 *
 * - V8/Chromium/Node: `    at fn (url:line:col)`, `    at url:line:col`,
 *   `    at async fn (url:line:col)`;
 * - JavaScriptCore/SpiderMonkey (Safari, Firefox): `fn@url:line:col`,
 *   `global code@url:line:col`, `async* fn@url:line:col`, and the anonymous
 *   `@url:line:col`.
 *
 * Returns null for anything that is not a frame (prose, a message header).
 * The location is returned VERBATIM, query included, so the caller can strip
 * it. Extraction is deliberately dumb: it only ever selects frames to KEEP,
 * never decides attribution, so a misparse can only drop information.
 */
function frameLocation(line: string): string | null {
  const m = /^(.*?)(?::\d+){1,2}\)?\s*$/.exec(line)
  if (!m) return null
  let head = m[1].trim()
  const paren = head.lastIndexOf('(')
  if (paren !== -1) head = head.slice(paren + 1)
  else if (/^at\s/.test(head)) head = head.slice(3)
  const at = head.lastIndexOf('@')
  if (at !== -1) head = head.slice(at + 1)
  head = head.trim()
  return head === '' ? null : head
}

/** The pathname of a frame location, or null when it cannot be parsed. */
function framePathname(location: string): string | null {
  try {
    return new URL(location, FRAME_BASE).pathname
  } catch {
    return null
  }
}

/**
 * Keep ONLY frames whose parsed URL pathname is the overlay bundle. Anything
 * else — app scripts, CDN chunks, `eval`, a URL whose query merely mentions
 * the bundle, prose — is dropped. Kept URLs lose their query and fragment (a
 * cache-buster or a token) while keeping their `:line:col` position.
 */
function sanitizeStack(stack: string): string {
  if (!stack) return ''
  const out: string[] = []
  for (const line of stack.split('\n')) {
    const location = frameLocation(line)
    if (!location) continue
    if (framePathname(location) !== OVERLAY_PATH) continue
    out.push(line.replace(location, location.replace(/[?#].*$/, '')))
  }
  return out.join('\n')
}

/** Message text for a thrown value of any shape. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message || String(error)
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const value = error as { message?: unknown }
    if (typeof value.message === 'string') return value.message
  }
  return error == null ? '' : String(error)
}

function stackOf(error: unknown): string {
  if (error instanceof Error) return error.stack ?? ''
  if (error && typeof error === 'object') {
    const value = error as { stack?: unknown }
    if (typeof value.stack === 'string') return value.stack
  }
  return ''
}

function queue(error: unknown, context: string): void {
  // Truncate BEFORE scrubbing: the scrub regex is quadratic on long tokens
  // (~3 s on a 50 KB message); 1 KB is all the server keeps anyway.
  const cleanMessage = scrubText(truncate(messageOf(error), 1024))
  if (!cleanMessage) return
  const cleanStack = sanitizeStack(stackOf(error))
  const key = cleanMessage + '\n' + cleanStack + '\n' + context
  const existing = pending.get(key)
  if (existing) {
    existing.count = Math.min(existing.count + 1, MAX_COUNT)
    return
  }
  if (pending.size >= MAX_UNIQUE) return
  pending.set(key, {
    message: truncate(cleanMessage, 1024),
    stack: truncate(cleanStack, 4096),
    url: truncate(beaconPageKey(), 1024),
    context: truncate(context, 64),
    count: 1,
  })
  schedule()
}

function schedule(): void {
  if (timer !== null) return
  timer = setTimeout(() => {
    timer = null
    void flush()
  }, FLUSH_DELAY_MS)
}

async function flush(): Promise<void> {
  if (flushing || pending.size === 0) return
  flushing = true
  const batch = [...pending.values()]
  pending.clear()
  try {
    await Promise.all(
      batch.map((entry) => {
        // An app can patch `window.fetch` to throw synchronously. That is the
        // page's bug, not the beacon's: never let it escape the flush.
        try {
          return fetch(ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            keepalive: true,
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              message: entry.message,
              stack: entry.stack,
              url: entry.url,
              ua: navigator.userAgent,
              version: OVERLAY_VERSION,
              context: entry.context,
              count: entry.count,
            }),
          }).catch(() => {
            // Offline, a dead session, rate-limited: the report is dropped.
          })
        } catch {
          return Promise.resolve()
        }
      }),
    )
  } finally {
    flushing = false
    // Errors queued while the flush was in flight get their own turn.
    if (pending.size > 0) schedule()
  }
}

/**
 * Report an error an overlay `catch` handled. `context` names the call site
 * (e.g. `api.request`) so identical messages from different paths stay
 * distinguishable. Safe to call from any catch block; it never throws.
 */
export function reportOverlayError(error: unknown, context: string): void {
  try {
    queue(error, context)
  } catch {
    // The beacon must never break the page it reports from.
  }
}

/**
 * `app.config.errorHandler` for the OVERLAY's Vue instance (`main.ts`). Vue
 * calls it only for errors raised inside overlay components, so no stack is
 * consulted: the error is ours by construction. `info` is Vue's own tag
 * ("render function", "setup function", …) and becomes part of `context`.
 */
export function handleOverlayVueError(error: unknown, _instance: unknown, info: string): void {
  try {
    queue(error, info ? `vue:${info}` : 'vue')
  } catch {
    // As above: reporting must never be the thing that breaks the render.
  }
}
