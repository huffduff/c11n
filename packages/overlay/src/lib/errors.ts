/**
 * Overlay error beacon (6.8).
 *
 * The overlay runs inside somebody else's page; a thrown render or a failed
 * API call there is invisible to the team. This module reports ONLY failures
 * that belong to the overlay bundle:
 *
 * - `window.onerror` / `unhandledrejection` are filtered on the filename or
 *   stack containing `/__c11n/overlay.js`. An error thrown by the reviewed app
 *   is never sent — its message could contain anything the client typed, and
 *   watching another app's errors is not this product's business.
 * - Explicit reports come from the overlay's own catch paths (the API guard),
 *   which are by construction overlay code.
 *
 * Transport is a small client-side batch: identical message+stack pairs are
 * counted locally, flushed once after a short delay, and sent as one POST.
 * The server dedupes again (5-minute window) so two tabs or two flushes still
 * collapse. Nothing here ever throws into the page: a failed report is
 * dropped, because the beacon must not become the error.
 */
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

/** The page PATH and hash, never the query string (it can carry a token). */
function pageKey(): string {
  try {
    return location.pathname + location.hash
  } catch {
    return ''
  }
}

function queue(message: string, stack: string): void {
  if (!message) return
  const key = message + '\n' + stack
  const existing = pending.get(key)
  if (existing) {
    existing.count = Math.min(existing.count + 1, MAX_COUNT)
    return
  }
  if (pending.size >= MAX_UNIQUE) return
  pending.set(key, {
    message: truncate(message, 1024),
    stack: truncate(stack, 4096),
    url: truncate(pageKey(), 1024),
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
      batch.map((entry) =>
        fetch(ENDPOINT, {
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
        }),
      ),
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
      queue(message, stack)
    }
  } catch {
    // The beacon must never break the page it reports from.
  }
}

function fromBundle(source: { filename?: string; stack?: string }): boolean {
  return (
    (source.filename ?? '').indexOf(OVERLAY_MARKER) !== -1 ||
    (source.stack ?? '').indexOf(OVERLAY_MARKER) !== -1
  )
}

/** Install the window listeners once, at overlay module init. */
export function installErrorBeacon(): void {
  if (installed) return
  installed = true
  try {
    window.addEventListener('error', (event) => {
      try {
        const err = event.error instanceof Error ? event.error : null
        if (!fromBundle({ filename: event.filename, stack: err?.stack })) return
        queue(event.message || err?.message || 'overlay error', err?.stack || '')
      } catch {
        // ignore
      }
    })
    window.addEventListener('unhandledrejection', (event) => {
      try {
        const reason = event.reason
        const err = reason instanceof Error ? reason : null
        if (!err || !fromBundle({ stack: err.stack })) return
        queue(err.message || 'unhandled rejection', err.stack || '')
      } catch {
        // ignore
      }
    })
  } catch {
    // No window (tests) or listeners denied: nothing to install.
  }
}
