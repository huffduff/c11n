import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installErrorBeacon, reportOverlayError } from '../src/lib/errors'

/**
 * 6.8 client side: only the overlay's own failures leave the page, identical
 * reports collapse, and nothing thrown while reporting escapes.
 */
const OVERLAY = 'http://127.0.0.1:18080/__c11n/overlay.js'

function overlayErrorEvent(message: string): ErrorEvent {
  const error = new Error(message)
  error.stack = `Error: ${message}\n    at overlay (${OVERLAY}:1:1)`
  return new ErrorEvent('error', { message, filename: OVERLAY, error })
}

describe('overlay error beacon', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    installErrorBeacon()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function flush(): Promise<void> {
    await vi.advanceTimersByTimeAsync(2100)
    await Promise.resolve()
    await Promise.resolve()
  }

  it('never reports the reviewed app’s errors', async () => {
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'host app exploded',
        filename: 'http://127.0.0.1:15173/src/App.vue',
        error: new Error('host app exploded'),
      }),
    )
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports an error whose stack is in the overlay bundle', async () => {
    window.dispatchEvent(overlayErrorEvent('overlay boom'))
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/__c11n/pb/api/c11n/errors')
    const body = JSON.parse(String(init.body))
    expect(body.message).toBe('overlay boom')
    expect(body.count).toBe(1)
    expect(body.url).not.toContain('?') // path/hash only, never the query
  })

  it('collapses identical reports into one request with a count', async () => {
    for (let i = 0; i < 5; i++) window.dispatchEvent(overlayErrorEvent('same failure'))
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))
    expect(body.count).toBe(5)
  })

  it('explicit reports from the overlay catch paths are sent', async () => {
    reportOverlayError(new Error('api 500'))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))
    expect(body.message).toBe('api 500')
  })

  it('never throws, even for values that are not errors', async () => {
    expect(() => reportOverlayError(undefined)).not.toThrow()
    expect(() => reportOverlayError({ nope: true })).not.toThrow()
    await flush()
  })
})
