import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installErrorBeacon, reportOverlayError } from '../src/lib/errors'

/**
 * 6.8 client side: only the overlay's own failures leave the page, a mixed
 * stack cannot carry app script URLs (or their query-string bearers), identical
 * reports collapse, and nothing thrown while reporting escapes.
 */
const OVERLAY = 'http://127.0.0.1:18080/__c11n/overlay.js'
const APP = 'https://app.example/checkout?token=SUPERSECRET&email=a@b.c'

function overlayErrorEvent(message: string, stack?: string): ErrorEvent {
  const error = new Error(message)
  error.stack = stack ?? `Error: ${message}\n    at overlay (${OVERLAY}:1:1)`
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
    history.replaceState(null, '', '/')
  })

  async function flush(): Promise<void> {
    await vi.advanceTimersByTimeAsync(2100)
    await Promise.resolve()
    await Promise.resolve()
  }

  function sentBody(): { message: string; stack: string; url: string; count: number } {
    const call = fetchMock.mock.calls[0] as [string, RequestInit]
    return JSON.parse(String(call[1].body))
  }

  it('never reports the reviewed app’s errors', async () => {
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'host app exploded',
        filename: 'http://127.0.0.1:15173/src/App.vue',
        error: new Error('host app exploded'),
      }),
    )
    // An inline/eval throw has no script URL at all; it is still app code.
    const inline = new Error('host inline')
    inline.stack = 'Error: host inline\n    at <anonymous>:1:1'
    window.dispatchEvent(new ErrorEvent('error', { message: 'host inline', filename: '', error: inline }))
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports an error whose stack is in the overlay bundle', async () => {
    window.dispatchEvent(overlayErrorEvent('overlay boom'))
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/__c11n/pb/api/c11n/errors')
    const body = sentBody()
    expect(body.message).toBe('overlay boom')
    expect(body.count).toBe(1)
    expect(body.url).not.toContain('?') // path/hash only, never the query
  })

  it('sends the ADR 0010 page key: no query, no non-router fragment, no token', async () => {
    history.replaceState(null, '', '/page?token=SECRET#t=abc')
    window.dispatchEvent(overlayErrorEvent('fragment bearer'))
    await flush()
    expect(sentBody().url).toBe('/page')

    history.replaceState(null, '', '/#/reset?token=SECRET')
    window.dispatchEvent(overlayErrorEvent('router fragment'))
    await flush()
    const urls = fetchMock.mock.calls.map((c) => JSON.parse(String((c as [string, RequestInit])[1].body)).url)
    expect(urls).toContain('/#/reset')
    expect(urls.join(' ')).not.toContain('SECRET')
  })

  it('keeps only overlay frames from a mixed stack and scrubs URLs', async () => {
    const mixed = [
      'Error: app patch failed',
      `    at writeComment (${OVERLAY}?v=1:82:9)`,
      `    at window.fetch (${APP}:4:36)`,
      '    at async save (https://cdn.example/chunk-9.js:2:2)',
    ].join('\n')
    window.dispatchEvent(overlayErrorEvent('app patch failed', mixed))
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = sentBody()
    const payload = JSON.stringify(body)
    // Reviewer-reproduced leak: an app-patched fetch URL with a token.
    expect(payload).not.toContain('app.example')
    expect(payload).not.toContain('SUPERSECRET')
    expect(payload).not.toContain('email=')
    expect(payload).not.toContain('chunk-9.js')
    // The overlay frame survives (query stripped), the rest collapses to one
    // marker instead of disappearing silently.
    expect(body.stack).toContain(`${OVERLAY}:82:9`)
    expect(body.stack).not.toContain('?v=1')
    expect(body.stack).toContain('at <app frame omitted>')
    expect(body.stack.match(/<app frame omitted>/g)).toHaveLength(1)
  })

  it('scrubs a query string that appears in the message itself', async () => {
    window.dispatchEvent(overlayErrorEvent(`failed to load ${APP}`))
    await flush()
    const body = sentBody()
    expect(body.message).toContain('checkout?…')
    expect(JSON.stringify(body)).not.toContain('SECRET')
    expect(JSON.stringify(body)).not.toContain('email=')
  })

  it('does not report an app-thrown error that merely passed through overlay code', async () => {
    const mixed = [
      'Error: app refused the request',
      `    at window.fetch (${APP}:4:36)`,
      `    at writeComment (${OVERLAY}:1:1)`,
    ].join('\n')
    // The browser attributes the throw to the app script...
    window.dispatchEvent(
      new ErrorEvent('error', { message: 'app refused the request', filename: 'https://app.example/checkout', error: Object.assign(new Error('app refused'), { stack: mixed }) }),
    )
    // ...and an explicit report from an overlay catch has the same stack.
    reportOverlayError(Object.assign(new Error('app refused the request'), { stack: mixed }))
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('still reports an overlay error whose stack top frame is the bundle', async () => {
    // Top frame overlay, app frames behind it: the top-frame rule is not
    // "mentions overlay anywhere", it is "the throwing frame is ours".
    const stack = ['Error: render failed', `    at render (${OVERLAY}:3:1)`, `    at ${APP}:9:9`].join('\n')
    reportOverlayError(Object.assign(new Error('render failed'), { stack }))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody().message).toBe('render failed')
  })

  it('collapses identical reports into one request with a count', async () => {
    for (let i = 0; i < 5; i++) window.dispatchEvent(overlayErrorEvent('same failure'))
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody().count).toBe(5)
  })

  it('explicit reports from the overlay catch paths are sent', async () => {
    reportOverlayError(new Error('api 500'))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody().message).toBe('api 500')
  })

  it('never throws, even for values that are not errors', async () => {
    expect(() => reportOverlayError(undefined)).not.toThrow()
    expect(() => reportOverlayError({ nope: true })).not.toThrow()
    await flush()
  })

  it('survives an app that patches window.fetch to throw synchronously', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('patched')
      }),
    )
    window.dispatchEvent(overlayErrorEvent('flush survives'))
    await expect(flush()).resolves.toBeUndefined()
  })

  // ---------------------------------------------------------------------
  // Round 3: Firefox (SpiderMonkey) and Safari (JavaScriptCore) stacks are
  // `fn@url:line:col`, not V8's `    at fn (url:line:col)`. The old detector
  // matched only a leading `@`, so a named frame was invisible to it and the
  // whole stack — app URLs and all — was carried through as "header".
  // ---------------------------------------------------------------------

  it('reports an overlay-top Firefox/WebKit stack and drops the app frames behind it', async () => {
    const stack = [
      'Error: save failed',
      `renderComment@${OVERLAY}:3:1`,
      `save@${APP}:4:36`,
      'global code@https://app.example/checkout:1:1',
    ].join('\n')
    reportOverlayError(Object.assign(new Error('save failed'), { stack }))
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = sentBody()
    const payload = JSON.stringify(body)
    expect(body.stack).toContain(`${OVERLAY}:3:1`)
    expect(body.stack).toContain('<app frame omitted>')
    expect(body.stack.match(/<app frame omitted>/g)).toHaveLength(1)
    expect(payload).not.toContain('app.example')
    expect(payload).not.toContain('SUPERSECRET')
    expect(payload).not.toContain('email=')
  })

  it('does not report an app-top Firefox/WebKit stack (explicit or window event)', async () => {
    const stack = [
      'Error: declined',
      `patchedFetch@${APP}:4:36`,
      `writeComment@${OVERLAY}:82:9`,
      'global code@https://app.example/checkout:1:1',
    ].join('\n')
    reportOverlayError(Object.assign(new Error('declined'), { stack }))
    // Same stack reported through window.onerror, with the browser attributing
    // it to the app script.
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'declined',
        filename: 'https://app.example/checkout',
        error: Object.assign(new Error('declined'), { stack }),
      }),
    )
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not report a stack in a format it cannot recognise (fail-safe)', async () => {
    // No line is a frame in any engine's syntax: unknown format is private.
    const unknown = ['Error: future engine', 'some new frame syntax here', 'and another line'].join('\n')
    reportOverlayError(Object.assign(new Error('future engine'), { stack: unknown }))
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'future engine',
        filename: '',
        error: Object.assign(new Error('future engine'), { stack: unknown }),
      }),
    )
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()

    // But a positive overlay marker in that same stack is enough to report it.
    const withMarker = ['Error: future engine', `see ${OVERLAY} for details`, 'and another line'].join('\n')
    reportOverlayError(Object.assign(new Error('future engine'), { stack: withMarker }))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody().message).toBe('future engine')
  })

  it('recognises global code, eval code and anonymous @ frames', async () => {
    const cases: Array<[string, string, boolean]> = [
      ['global code', `global code@${OVERLAY}:1:1`, true],
      ['eval code', `eval code@${OVERLAY}:1:2`, true],
      ['module code', `module code@${OVERLAY}:1:2`, true],
      ['anonymous', `@${OVERLAY}:1:2`, true],
      // `eval code@` names no script: not evidence of the overlay.
      ['eval without url', 'eval code@', false],
    ]
    for (const [label, frame, expected] of cases) {
      const stack = `Error: ${label}\n${frame}`
      reportOverlayError(Object.assign(new Error(label), { stack }))
      await flush()
      const messages = fetchMock.mock.calls.map((c) => JSON.parse(String((c as [string, RequestInit])[1].body)).message)
      expect(messages.includes(label), `${label} frame recognised`).toBe(expected)
    }
  })

  it('does not truncate a multi-line message whose continuation starts with "at "', async () => {
    const message = `card 4111111111111111 declined for bob@customer.example\n    at ${APP} (retry 2)`
    reportOverlayError(Object.assign(new Error(message), { stack: `Error: declined\nrenderComment@${OVERLAY}:1:1` }))
    await flush()

    const body = sentBody()
    expect(body.message).toContain('card 4111111111111111 declined')
    expect(body.message).toContain('(retry 2)')
    // The URL's query in the continuation is still scrubbed; the text is not.
    expect(body.message).toContain('checkout?…')
    expect(body.message).not.toContain('SUPERSECRET')
  })
})
