import PocketBase, { BaseAuthStore } from 'pocketbase'
import { reportOverlayError } from '../errors'

/** A non-2xx answer from a c11n route. `status` is what the UI branches on. */
export class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

/**
 * The HTTP status of a thrown value. `HttpError` and the SDK's
 * `ClientResponseError` both carry one; 0 means no answer arrived at all.
 */
export function statusOf(err: unknown): number {
  return (err as { status?: number } | null)?.status ?? 0
}

export interface FailurePolicy {
  /**
   * A 401 is an expected answer here (`me()` probing, `logout()` of a dead
   * session), not a session that died mid-use.
   */
  signedOutOk?: boolean
}

export interface RequestOptions extends FailurePolicy {
  method?: 'GET' | 'POST'
  /** Sent as JSON. */
  body?: unknown
}

export interface Client {
  /** The SDK, for collections and realtime. */
  readonly pb: PocketBase
  /** A c11n hook route under the PocketBase mount (`/__c11n/pb/api/c11n/...`). */
  hookUrl(path: string): string
  /** A public identity route beside the mount (`/__c11n/auth/...`). */
  authUrl(path: string): string
  /** Run an SDK call under the shared failure policy. */
  call<T>(run: () => Promise<T>, policy?: FailurePolicy): Promise<T>
  /**
   * A JSON request to a c11n route under the shared failure policy. A body
   * that isn't JSON (a 204, an error page) reads as `{}`.
   */
  request<T>(url: string, options?: RequestOptions): Promise<T>
}

/**
 * Everything that goes over the wire, and the one place that decides what a
 * failure means:
 *
 * - M-4: a 401 means the session cookie died (it expired, or a sign-out in
 *   another tab rotated the user's tokenKey), so `onUnauthorized` runs.
 * - 6.8: server faults and dead links (5xx, no answer) are reported to the
 *   error beacon. A 4xx answers the user's input, so it is not reported.
 *
 * The error is always rethrown for the caller to show.
 */
export function createClient(baseUrl: string, onUnauthorized: () => void): Client {
  // The auth store is in memory on purpose. The SDK's default LocalAuthStore
  // keeps a token in localStorage, which is the exposure ADR 0006 removes.
  // This page never authenticates: the proxy turns the httpOnly
  // c11n_session cookie into Authorization for /__c11n/pb/*.
  const pb = new PocketBase(baseUrl, new BaseAuthStore())

  // The identity routes sit one level above the PocketBase mount
  // (`/__c11n/pb` -> `/__c11n`).
  const root = baseUrl.replace(/\/pb\/?$/, '')

  async function call<T>(run: () => Promise<T>, { signedOutOk = false }: FailurePolicy = {}): Promise<T> {
    try {
      return await run()
    } catch (err) {
      const status = statusOf(err)
      if (status === 401 && !signedOutOk) onUnauthorized()
      if (status === 0 || status >= 500) reportOverlayError(err, 'api.request')
      throw err
    }
  }

  async function json<T>(url: string, { method = 'GET', body }: RequestOptions): Promise<T> {
    const res = await fetch(url, {
      method,
      headers:
        body === undefined
          ? { Accept: 'application/json' }
          : { 'Content-Type': 'application/json', Accept: 'application/json' },
      // Same origin, and the cookie is httpOnly: the browser attaches it and
      // the proxy turns it into Authorization before PocketBase sees it.
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const data = ((await res.json().catch(() => null)) ?? {}) as T & { message?: string }
    if (!res.ok) throw new HttpError(res.status, data.message || `Request failed (${res.status})`)
    return data
  }

  return {
    pb,
    hookUrl: (path) => `${baseUrl}/api/c11n${path}`,
    authUrl: (path) => `${root}/auth${path}`,
    call,
    request: (url, options = {}) => call(() => json(url, options), options),
  }
}
