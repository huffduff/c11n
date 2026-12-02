/**
 * The one place that knows the sign-in page's URL contract (task 3.7).
 *
 * `reason` selects the copy; `next` is not used by the MVP page (there is no
 * email form to submit), but the gate and the session hook already put it in
 * the URL, and the post-MVP "send me a new link" form will read it back.
 */
export type SignInReason = 'expired' | 'signed-out' | 'invalid'

export function signInUrl(reason: SignInReason = 'expired', next?: string): string {
  const params = new URLSearchParams({ reason })
  if (next) params.set('next', next)
  return `/__c11n/auth/?${params.toString()}`
}

/** Navigate to the sign-in page, remembering where the user was. */
export function goToSignIn(reason: SignInReason = 'expired', next?: string): void {
  // The fragment is part of where the user was: since ADR 0010 a hash-router
  // route (`#/article/x`) is the page, so without it a reviewer signing in
  // again after an expired session landed back on `/`.
  //
  // Raw `location.hash`, deliberately not `normalizePath()`'s key: `next` is
  // a URL to return to, not an identity key. The app must receive exactly the
  // URL it had — `#!/x` stays `#!/x`, tracking params stay in the query — and
  // normalizing would silently rewrite the reviewer's location. Anchors
  // (`#faq`) are carried along for the same reason: they round-trip, and the
  // sign-in URL encodes the whole value as ONE query parameter (`%23`), so a
  // `#` in `next` can never start a fragment on the sign-in page itself.
  const from = next ?? location.pathname + location.search + location.hash
  location.assign(signInUrl(reason, from))
}
