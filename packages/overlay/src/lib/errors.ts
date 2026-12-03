/**
 * Overlay error beacon (6.8).
 *
 * The overlay runs inside somebody else's page; a thrown render or a failed
 * API call there is invisible to the team. This module reports ONLY failures
 * that belong to the overlay bundle:
 *
 * - The TOP frame of the stack (or the throwing script the browser reports)
 *   must be the overlay bundle. An error thrown by the reviewed app is never
 *   sent — its message could contain anything the client typed, and watching
 *   another app's errors is not this product's business. That includes a
 *   mixed stack where overlay code calls an app-patched `fetch`: the throw
 *   site is app code, so it is dropped (privacy first), even though overlay
 *   code was on the way out.
 * - Explicit reports come from the overlay's own catch paths (the API guard),
 *   which are by construction overlay code; they get the same top-frame check
 *   when the stack names an http(s) script, so an app exception that merely
 *   passed through an overlay `catch` still stays local.
 * - Nothing app-side is forwarded verbatim: only frames that reference the
 *   overlay bundle are kept (one `<app frame omitted>` marker replaces all
 *   others), URLs in frames lose their query/fragment, and the message has
 *   query strings replaced with `?…`. Only the query/fragment is scrubbed:
 *   path segments (including hash-route paths such as `#/reset/:token`) are
 *   kept as identity, an accepted residual documented in ADR 0010. Script
 *   URLs can carry tokens.
 *
 * Frames are recognised in V8, JavaScriptCore and SpiderMonkey syntax. A
 * stack whose format we do not recognise at all is treated as private
 * (fail-safe): the beacon reports an error only when it can positively see
 * the overlay in it.
 *
 * Transport is a small client-side batch: identical message+stack pairs are
 * counted locally, flushed once after a short delay, and sent as one POST.
 * The server dedupes again (unique signature per user) so two tabs or two
 * flushes still collapse. Nothing here ever throws into the page: a failed
 * report is dropped, because the beacon must not become the error.
 */
import { beaconPageKey } from './url'
import { OVERLAY_VERSION } from './version'

/** The bundle Caddy serves and injects (deploy/Caddyfile). */
const OVERLAY_MARKER = '/__c11n/overlay.js'
/** Same-origin PocketBase route, behind the session gate. */
const ENDPOINT = '/__c11n/pb/api/c11n/errors'
/** Wait this long after the first queued error before flushing. */
const FLUSH_DELAY_MS = 2000
/** A page that throws in a loop cannot grow the queue without bound. */
const MAX_UNIQUE = 20
/** Matches the route's per-request cap. */
const MAX_COUNT = 1000
/** Stands in for every stack frame outside the overlay bundle. */
const APP_FRAME = '    at <app frame omitted>'

/**
 * One stack frame line, in any of the three engines' formats:
 *
 * - V8 (Chromium, Node): `    at fn (url:line:col)`, `    at url:line:col`,
 *   `    at async fn (url:line:col)`, `    at <anonymous>:1:1`.
 * - JavaScriptCore / SpiderMonkey (Safari, Firefox): `fn@url:line:col`,
 *   `global code@url:1:1`, `eval code@url:1:1`, `module code@url:1:2`, and
 *   the anonymous `@url:1:2` (function name absent).
 *
 * A bare `@` prefix is not enough: a message line may contain an `@`
 * (`bob@customer.example`), and treating that as a frame is what made the
 * old detector keep app frames verbatim on Firefox/Safari. The named form
 * therefore requires `url:line(:col)` after the `@`, and the `global/eval/
 * module code` forms are matched explicitly (`[^\s()]*` cannot span the space
 * in `global code`, so they need their own alternative).
 */
const FRAME_LINE = /^\s*(?:at\s|[^\s()]*@\S+:\d+(?::\d+)?\s*$|(?:global|eval|module) code@\S+)/

/**
 * A URL followed by a query or fragment. Matched only when it looks like a
 * URL (scheme:// or a leading `/`), so prose like "why? because" survives.
 *
 * This is the ONLY scrubbing applied to free text: the query/fragment of a
 * URL-shaped token is replaced with `?…`/`#…`. Path segments are never
 * rewritten (that needs site knowledge — see ADR 0010's residual), so a
 * token that lives in a route path or a hash route (`/#/reset/SECRET`) is
 * stored as-is in a message, a page key or a comment's page key.
 */
const URL_WITH_QUERY = /((?:[a-z][a-z0-9+.-]*:\/\/|\/)[^\s?#)"]*)([?#])[^\s)"]+/gi

interface Pending {
  message: string
  stack: string
  url: string
  count: number
}

const pending = new Map<string, Pending>()
let timer: ReturnType<typeof setTimeout> | null = null
let flushing = false
let installed = false

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/** Replace the query/fragment of any URL in free text with `?…` / `#…`. */
function scrubText(text: string): string {
  return text.replace(URL_WITH_QUERY, (_all, base: string, sep: string) => `${base}${sep}…`)
}

/** The URL part of one stack frame (drops the `at fn (` wrapper and `:l:c`). */
function frameLocation(frame: string): string {
  const paren = /\(([^()]*)\)\s*$/.exec(frame)
  let raw = paren ? paren[1] : frame.replace(/^\s*at\s+/, '').trim()
  if (!paren && raw.includes('@')) raw = raw.slice(raw.lastIndexOf('@') + 1)
  return raw.replace(/:\d+:\d+$/, '')
}

function isFrame(line: string): boolean {
  return FRAME_LINE.test(line)
}

function isOverlayFrame(frame: string): boolean {
  return frameLocation(frame).indexOf(OVERLAY_MARKER) !== -1
}

/** Top-most stack frame, or `''` when the stack carries none. */
function topFrame(stack: string): string {
  for (const line of stack.split('\n')) {
    if (isFrame(line)) return line
  }
  return ''
}

/** The script a report is attributed to: the browser's filename, else the
 *  stack's top frame. Falls back to `''` (unknown). */
function reportSource(source: { filename?: string; stack?: string }): string {
  const filename = (source.filename ?? '').trim()
  if (filename) return filename
  const top = topFrame(source.stack ?? '')
  return top ? frameLocation(top) : ''
}

/** A window error/rejection: only a positive overlay match is reported. A
 *  throwing eval/inline script has no useful URL, and that is app code. */
function eventFromOverlay(source: { filename?: string; stack?: string }): boolean {
  const where = reportSource(source)
  return where !== '' && where.indexOf(OVERLAY_MARKER) !== -1
}

/**
 * An explicit report comes from an overlay `catch`, so the caller is trusted
 * when it cannot be judged: no stack at all, or a stack from a local file (the
 * unit tests, `file://`). An http(s) script other than the bundle — including
 * `eval`/`<anonymous>` frames, whose stack has no URL at all — means the throw
 * happened in the app, and the report is dropped even though overlay code was
 * on the way out (privacy first).
 *
 * Fail-safe on an unrecognised format: when the stack is non-empty but NOT ONE
 * line is a frame we understand, we cannot say where the throw happened, so it
 * is treated as private unless the raw stack carries a positive overlay
 * marker. That is what keeps a future engine's new frame syntax from turning
 * into "report everything".
 */
function explicitFromOverlay(stack: string | undefined): boolean {
  const raw = stack ?? ''
  if (!raw.trim()) return true
  const top = topFrame(raw)
  if (!top) return raw.indexOf(OVERLAY_MARKER) !== -1
  const where = frameLocation(top)
  if (where.indexOf(OVERLAY_MARKER) !== -1) return true
  // A frame whose location is empty (`eval code@`, `@`) names no script; it
  // is not evidence of the overlay, so it is evidence of the app.
  if (!where) return raw.indexOf(OVERLAY_MARKER) !== -1
  return /^(?:file:\/\/|\/)/i.test(where)
}

/**
 * Keep the overlay's own frames; drop every app frame behind one marker.
 *
 * The message is never parsed out of the stack — `queue` takes
 * `error.message` — so a multi-line message (whose continuation may itself
 * start with `at `) cannot be truncated here. Pre-frame lines of the stack are
 * carried along only until the first recognised frame.
 */
function sanitizeStack(stack: string): string {
  if (!stack) return ''
  const lines = stack.split('\n')
  const out: string[] = []
  let dropped = false
  let sawFrame = false
  for (const line of lines) {
    if (!isFrame(line)) {
      // The header (message continuation lines) is kept until the first frame;
      // anything after that is not ours.
      if (!sawFrame) out.push(scrubText(line))
      continue
    }
    sawFrame = true
    if (isOverlayFrame(line)) {
      // A retained URL can still carry a cache-buster or a token: strip it.
      out.push(scrubFrameUrl(line))
    } else {
      dropped = true
    }
  }
  if (dropped) out.push(APP_FRAME)
  return out.join('\n')
}

/** Remove `?…`/`#…` from a retained frame, keeping its `:line:col` if any. */
function scrubFrameUrl(frame: string): string {
  const at = frame.search(/[?#]/)
  if (at === -1) return frame
  const head = frame.slice(0, at)
  const tail = frame.slice(at)
  const position = /:\d+:\d+(?=\)|$)/.exec(tail)
  return position ? head + position[0] : head
}

function queue(message: string, stack: string): void {
  const cleanMessage = scrubText(message)
  if (!cleanMessage) return
  const cleanStack = sanitizeStack(stack)
  const key = cleanMessage + '\n' + cleanStack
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
 * Report an error the overlay itself raised. `stack` defaults to the Error's
 * own stack. Safe to call from any catch block; it never throws.
 */
export function reportOverlayError(error: unknown): void {
  try {
    if (error instanceof Error) {
      if (!explicitFromOverlay(error.stack)) return
      queue(error.message || String(error), error.stack || '')
      return
    }
    if (typeof error === 'string') {
      queue(error, '')
      return
    }
    if (error && typeof error === 'object') {
      const value = error as { message?: unknown; stack?: unknown }
      const message = typeof value.message === 'string' ? value.message : String(error)
      const stack = typeof value.stack === 'string' ? value.stack : ''
      if (!explicitFromOverlay(stack)) return
      queue(message, stack)
    }
  } catch {
    // The beacon must never break the page it reports from.
  }
}

/** Install the window listeners once, at overlay module init. */
export function installErrorBeacon(): void {
  if (installed) return
  installed = true
  try {
    window.addEventListener('error', (event) => {
      try {
        const err = event.error instanceof Error ? event.error : null
        if (!eventFromOverlay({ filename: event.filename, stack: err?.stack })) return
        queue(event.message || err?.message || 'overlay error', err?.stack || '')
      } catch {
        // ignore
      }
    })
    window.addEventListener('unhandledrejection', (event) => {
      try {
        const reason = event.reason
        const err = reason instanceof Error ? reason : null
        if (!err || !eventFromOverlay({ stack: err.stack })) return
        queue(err.message || 'unhandled rejection', err.stack || '')
      } catch {
        // ignore
      }
    })
  } catch {
    // No window (tests) or listeners denied: nothing to install.
  }
}
