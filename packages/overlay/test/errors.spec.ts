import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 6.8 client side, structural attribution: only errors that reach the overlay
 * are reported — from its own catch blocks and from Vue's errorHandler for the
 * overlay's app. There is no window listener, so no host error is ATTRIBUTED to
 * the overlay globally; an exception that passes through an overlay catch or
 * the overlay's errorHandler is reported, with overlay-only stack frames. A
 * stack never decides whether to report. Identical reports collapse, and
 * nothing thrown while reporting escapes.
 */
const ORIGIN = 'http://127.0.0.1:18080'
const OVERLAY = `${ORIGIN}/__c11n/overlay.js`
const APP = 'https://app.example/checkout?token=SUPERSECRET&email=a@b.c'

type Errors = typeof import('../src/lib/errors')

let beacon: Errors
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(async () => {
  vi.useFakeTimers()
  fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  // Fresh module state per test (queue, timer, dedupe map).
  vi.resetModules()
  beacon = await import('../src/lib/errors')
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

interface SentBody {
  message: string
  stack: string
  url: string
  context: string
  count: number
}

function sentBodies(): SentBody[] {
  return fetchMock.mock.calls.map((call) => JSON.parse(String((call as [string, RequestInit])[1].body)))
}

function sentBody(): SentBody {
  return sentBodies()[0]
}

function thrown(message: string, stack: string): Error {
  return Object.assign(new Error(message), { stack: `Error: ${message}\n${stack}` })
}

describe('overlay error beacon (structural attribution)', () => {
  it('has no global error/unhandledrejection listener', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    vi.resetModules()
    await import('../src/lib/errors')
    const types = add.mock.calls.map((c) => String(c[0]))
    expect(types).not.toContain('error')
    expect(types).not.toContain('unhandledrejection')
    add.mockRestore()
  })

  it('reports an overlay catch that saw an app-patched fetch throw, keeping only overlay frames', async () => {
    const stack = [
      `    at patchedFetch (${APP}:4:36)`,
      `    at writeComment (${OVERLAY}?build=7:82:9)`,
      `    at createComment (${OVERLAY}:70:3)`,
      '    at async save (https://cdn.example/chunk-9.js:2:2)',
    ].join('\n')
    beacon.reportOverlayError(thrown('app fetch refused', stack), 'api.request')
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = sentBody()
    expect(body.message).toBe('app fetch refused')
    expect(body.context).toBe('api.request')
    const payload = JSON.stringify(body)
    expect(payload).not.toContain('app.example')
    expect(payload).not.toContain('SUPERSECRET')
    expect(payload).not.toContain('email=')
    expect(payload).not.toContain('chunk-9.js')
    expect(body.stack).toContain(`${OVERLAY}:82:9`)
    expect(body.stack).toContain(`${OVERLAY}:70:3`)
    expect(body.stack).not.toContain('?build=7')
    expect(body.stack).not.toContain('app frame omitted')
    expect(body.stack.split('\n')).toHaveLength(2)
  })

  it('does not keep a frame whose QUERY merely mentions the overlay path', async () => {
    const stack = [
      '    at steal (https://app.example/redirect?next=/__c11n/overlay.js:1:1)',
      '    at evil (/__c11n/overlay.js.evil:1:1)',
      '    at prefix (/assets/__c11n/overlay.js:1:1)',
    ].join('\n')
    beacon.reportOverlayError(thrown('query spoof', stack), 'api.request')
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = sentBody()
    expect(body.message).toBe('query spoof')
    expect(body.stack).toBe('')
  })

  it('does not treat prose mentioning the bundle path as a stack frame', async () => {
    const prose = ['see /__c11n/overlay.js for details', 'and https://app.example/a?b=1', 'no frames here'].join('\n')
    beacon.reportOverlayError(thrown('prose', prose), 'api.request')
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody().stack).toBe('')
  })

  it('reports an error from the overlay Vue app’s errorHandler', async () => {
    const err = thrown('render failed', `    at render (${OVERLAY}:3:1)`)
    beacon.handleOverlayVueError(err, {}, 'render function')
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = sentBody()
    expect(body.message).toBe('render failed')
    expect(body.context).toBe('vue:render function')
    expect(body.stack).toContain(`${OVERLAY}:3:1`)
  })

  it('never reports a host-app error thrown anywhere', async () => {
    // A throwing script, a rejected promise, an inline throw: no listener
    // exists that could attribute them to the overlay, whatever the filename
    // says. jsdom surfaces an uncaught error event on its own; this local
    // listener only silences that test-runner noise and is not the beacon's.
    const swallow = (event: Event) => event.preventDefault()
    window.addEventListener('error', swallow)
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'host app exploded',
        filename: 'http://127.0.0.1:15173/src/App.vue',
        error: thrown('host app exploded', '    at App (http://127.0.0.1:15173/src/App.vue:1:1)'),
      }),
    )
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'overlay-path host error',
        filename: OVERLAY,
        error: thrown('overlay-path host error', `    at boom (${OVERLAY}:1:1)`),
      }),
    )
    window.dispatchEvent(
      new PromiseRejectionEvent('unhandledrejection', {
        promise: Promise.resolve(),
        reason: new Error('host rejection'),
      }),
    )
    await flush()
    window.removeEventListener('error', swallow)

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps WebKit/Firefox (`fn@url:l:c`) overlay frames and drops the app frame', async () => {
    const stack = [
      `renderComment@${OVERLAY}:3:1`,
      `patchedFetch@${APP}:4:36`,
      'global code@https://app.example/checkout:1:1',
      `async* save@${OVERLAY}?v=2:9:4`,
    ].join('\n')
    beacon.reportOverlayError(thrown('save failed', stack), 'api.request')
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = sentBody()
    expect(body.stack.split('\n')).toHaveLength(2)
    expect(body.stack).toContain(`${OVERLAY}:3:1`)
    expect(body.stack).toContain(`${OVERLAY}:9:4`)
    expect(body.stack).not.toContain('?v=2')
    expect(JSON.stringify(body)).not.toContain('app.example')
    expect(JSON.stringify(body)).not.toContain('SUPERSECRET')
  })

  it('sends the ADR 0010 page key: no query, no non-router fragment, no token', async () => {
    history.replaceState(null, '', '/page?token=SECRET#t=abc')
    beacon.reportOverlayError(new Error('fragment bearer'), 'api.request')
    await flush()
    expect(sentBody().url).toBe('/page')

    history.replaceState(null, '', '/#/reset?token=SECRET')
    beacon.reportOverlayError(new Error('router fragment'), 'api.request')
    await flush()
    const urls = sentBodies().map((b) => b.url)
    expect(urls).toContain('/#/reset')
    expect(urls.join(' ')).not.toContain('SECRET')
  })

  it('collapses identical reports into one request with a count', async () => {
    for (let i = 0; i < 5; i++) beacon.reportOverlayError(new Error('same failure'), 'api.request')
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody().count).toBe(5)
  })

  it('keeps identical messages from different call sites apart', async () => {
    beacon.reportOverlayError(new Error('same failure'), 'api.request')
    beacon.reportOverlayError(new Error('same failure'), 'api.identity')
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentBodies().map((b) => b.context).sort()).toEqual(['api.identity', 'api.request'])
  })

  it('scrubs a query string that appears in the message itself', async () => {
    beacon.reportOverlayError(new Error(`failed to load ${APP}`), 'api.request')
    await flush()
    const body = sentBody()
    expect(body.message).toContain('checkout?…')
    expect(JSON.stringify(body)).not.toContain('SECRET')
    expect(JSON.stringify(body)).not.toContain('email=')
  })

  it('scrubs the query/fragment of a RELATIVE path token in a message', async () => {
    beacon.reportOverlayError(new Error('failed: api/orders?token=abc'), 'api.request')
    beacon.reportOverlayError(new Error('see https://x/y#t=abc'), 'api.request')
    await flush()
    const messages = sentBodies().map((b) => b.message)
    expect(messages).toContain('failed: api/orders?…')
    expect(messages).toContain('see https://x/y#…')
    expect(messages.join(' ')).not.toContain('token=abc')
    expect(messages.join(' ')).not.toContain('t=abc')
  })

  it('leaves prose that merely contains a question mark alone', async () => {
    beacon.reportOverlayError(new Error('why? because the host said so'), 'api.request')
    await flush()
    expect(sentBody().message).toBe('why? because the host said so')
  })

  it('never throws, even for values that are not errors', async () => {
    expect(() => beacon.reportOverlayError(undefined, 'api.request')).not.toThrow()
    expect(() => beacon.reportOverlayError({ nope: true }, 'api.request')).not.toThrow()
    expect(() => beacon.reportOverlayError('plain string', 'api.request')).not.toThrow()
    expect(() => beacon.handleOverlayVueError(null, null, '')).not.toThrow()
    await flush()
    expect(sentBodies().map((b) => b.message)).toEqual(expect.arrayContaining(['plain string']))
  })

  it('survives an app that patches window.fetch to throw synchronously', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('patched')
      }),
    )
    beacon.reportOverlayError(new Error('flush survives'), 'api.request')
    await expect(flush()).resolves.toBeUndefined()
  })
})
