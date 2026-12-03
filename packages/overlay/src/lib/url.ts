/**
 * URL normalization + SPA navigation hook.
 *
 * Paths are identity here, not origins — the overlay runs behind a proxy,
 * so only `pathname + search` matters.
 */

/** Query params that never contribute to page identity. */
const TRACKING_PARAMS = new Set(['_ga', '_gid', 'sessionId', 'fbclid', 'gclid'])

function isTrackingParam(key: string): boolean {
  return key.startsWith('utm_') || TRACKING_PARAMS.has(key)
}

/**
 * A fragment that looks like a router path: `#/route` or `#!/route`. Any other
 * fragment (`#pricing`, `#`, empty) is an in-page anchor and not identity.
 */
const ROUTER_FRAGMENT = /^#!?\//

/**
 * Drop tracking params and sort the rest by key. Empty result yields `''`.
 *
 * Repeated keys: `URLSearchParams.sort()` is stable, so entries sharing a key
 * keep their original relative order (e.g. `t=2&t=1` stays `t=2&t=1`).
 */
function normalizeSearch(search: string): string {
  const params = new URLSearchParams(search)
  for (const key of [...new Set(params.keys())]) {
    if (isTrackingParam(key)) params.delete(key)
  }
  params.sort()
  return params.toString()
}

/**
 * Normalize a full href or path+query to `pathname + search`:
 * tracking params dropped, remaining params sorted by key.
 *
 * A fragment is part of the identity only when it looks like a router path
 * (`#/route`, ADR 0010): hash-routed SPAs (vue-router `createWebHashHistory`,
 * Angular's hash strategy, `#!` apps) keep the whole route in the fragment, so
 * `pathname` is `/` on every page. There the canonical form is `#/` + the
 * route path, with `#!/` folded to `#/`; a `?query` inside the router part is
 * normalized exactly like the real query. Anything after that query is left
 * as-is (vue-router hash mode has no nested anchors; we do not invent a
 * canonicalization for something that should not occur).
 *
 * Any other fragment is an anchor and is stripped. Empty search yields no
 * trailing `?`.
 */
export function normalizePath(href: string): string {
  let url: URL
  try {
    // The base makes relative input parseable; the origin is discarded anyway.
    url = new URL(href, 'http://x')
  } catch {
    // Malformed absolute-URL-shaped input ('http://[bad', 'https://').
    // Never produced by location.href; degrade to the raw input as identity
    // rather than throwing inside the overlay.
    return href
  }
  const search = normalizeSearch(url.search)
  let path = search ? `${url.pathname}?${search}` : url.pathname

  const fragment = url.hash
  if (ROUTER_FRAGMENT.test(fragment)) {
    // Strip the `#/` or `#!/` marker; the remainder is the route path.
    const route = fragment.slice(fragment.startsWith('#!/') ? 3 : 2)
    const queryAt = route.indexOf('?')
    const routePath = queryAt === -1 ? route : route.slice(0, queryAt)
    const routeSearch = queryAt === -1 ? '' : normalizeSearch(route.slice(queryAt + 1))
    path += `#/${routePath}${routeSearch ? `?${routeSearch}` : ''}`
  }
  return path
}

/**
 * Page identity for the error beacon: `pathname` plus a router fragment, and
 * nothing else.
 *
 * The real query is never identity here and is always dropped — a review link
 * can carry a token. A fragment is kept only under the ADR 0010 rule (`#/` or
 * `#!/`, hash-routed apps), and even then a query INSIDE the router part
 * (`#/reset?token=x`, c11n's own magic link `#t=<token>`, OAuth's
 * `#access_token=…`) is removed rather than normalized: any of those can hold
 * a bearer, and the beacon has no use for it. Non-router fragments are anchors
 * and are dropped with the query.
 *
 * Malformed input degrades to `''` (identity unknown), never to the raw href:
 * the whole point is that an unparseable string might still leak a token.
 */
export function beaconPageKey(href?: string): string {
  let input = href
  if (input === undefined) {
    try {
      input = location.href
    } catch {
      return ''
    }
  }
  let url: URL
  try {
    url = new URL(input, 'http://x')
  } catch {
    return ''
  }
  const fragment = url.hash
  if (!ROUTER_FRAGMENT.test(fragment)) return url.pathname
  const route = fragment.slice(fragment.startsWith('#!/') ? 3 : 2)
  const queryAt = route.indexOf('?')
  const routePath = queryAt === -1 ? route : route.slice(0, queryAt)
  return `${url.pathname}#/${routePath}`
}

/**
 * Fire `cb` with `normalizePath(location.href)` whenever the SPA navigates
 * (pushState / replaceState / popstate / hashchange), but only when the
 * normalized path actually changed since the last emit.
 *
 * `hashchange` matters twice over: browsers fire it (instead of popstate) for
 * plain fragment navigations such as `location.hash = '#/x'` or an anchor
 * click, and hash-routed apps (ADR 0010) are navigated that way by hand — the
 * normalized key includes the router part now, so those navigations are real
 * page changes. Deduped by the same `last` comparison, so the popstate that
 * an in-app `pushState` to a new hash route may also trigger costs nothing.
 *
 * Keeps no module-global state: each call wraps the *current* history
 * methods. The returned cleanup restores what it saved only when its own
 * wrapper is still installed — under out-of-order cleanup of nested
 * subscriptions it skips the restore (never resurrects a stale chain) and
 * always removes its popstate and hashchange listeners.
 */
export function onNavigate(cb: (path: string) => void): () => void {
  let last = normalizePath(location.href)
  let active = true

  const emitIfChanged = () => {
    if (!active) return
    const path = normalizePath(location.href)
    if (path !== last) {
      last = path
      cb(path)
    }
  }

  const originalPushState = history.pushState
  const originalReplaceState = history.replaceState

  const wrappedPushState = function (this: History, ...args: Parameters<History['pushState']>) {
    originalPushState.apply(this, args)
    emitIfChanged()
  } as typeof history.pushState

  const wrappedReplaceState = function (this: History, ...args: Parameters<History['replaceState']>) {
    originalReplaceState.apply(this, args)
    emitIfChanged()
  } as typeof history.replaceState

  history.pushState = wrappedPushState
  history.replaceState = wrappedReplaceState

  window.addEventListener('popstate', emitIfChanged)
  window.addEventListener('hashchange', emitIfChanged)

  return () => {
    // Kill the callback unconditionally — our wrapper may live on inside a
    // later subscriber's chain, where method restoration can't reach it.
    active = false
    // Only restore if our wrapper is still the installed one; otherwise a
    // later subscriber wrapped us and restoring would resurrect our callback
    // in its chain (or clobber theirs).
    if (history.pushState === wrappedPushState) history.pushState = originalPushState
    if (history.replaceState === wrappedReplaceState) history.replaceState = originalReplaceState
    window.removeEventListener('popstate', emitIfChanged)
    window.removeEventListener('hashchange', emitIfChanged)
  }
}
