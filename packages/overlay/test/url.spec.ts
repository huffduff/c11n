import { describe, it, expect, vi, afterEach } from 'vitest'
import { beaconPageKey, normalizePath, onNavigate } from '../src/lib/url'

describe('beaconPageKey', () => {
  it('never includes the real query string', () => {
    expect(beaconPageKey('/checkout?token=x')).toBe('/checkout')
    expect(beaconPageKey('/?token=x')).toBe('/')
    expect(beaconPageKey('https://app.example/a?utm_source=x&email=a%40b.c')).toBe('/a')
  })

  it('drops fragments that are not router paths (they can carry bearers)', () => {
    // c11n's own magic link and OAuth implicit flow both put tokens here.
    expect(beaconPageKey('/#t=abc')).toBe('/')
    expect(beaconPageKey('/#access_token=x&y')).toBe('/')
    expect(beaconPageKey('/#section')).toBe('/')
    expect(beaconPageKey('/')).toBe('/')
  })

  it('keeps a router fragment but removes a query inside it', () => {
    expect(beaconPageKey('/#/reset?token=x')).toBe('/#/reset')
    expect(beaconPageKey('/#!/invoices/7?access_token=x')).toBe('/#/invoices/7')
    expect(beaconPageKey('/app#/users/42')).toBe('/app#/users/42')
    expect(beaconPageKey('/#/')).toBe('/#/')
  })

  it('degrades to empty identity for unparseable input, never the raw href', () => {
    expect(beaconPageKey('http://[bad')).toBe('')
  })
})

describe('normalizePath', () => {
  it('strips the hash', () => {
    expect(normalizePath('/a#sec')).toBe('/a')
  })

  it('drops tracking params, keeping the rest', () => {
    expect(normalizePath('/a?utm_source=x&keep=1')).toBe('/a?keep=1')
    expect(normalizePath('/a?utm_campaign=c&keep=1')).toBe('/a?keep=1')
    expect(normalizePath('/a?fbclid=f&keep=1')).toBe('/a?keep=1')
    expect(normalizePath('/a?gclid=g&keep=1')).toBe('/a?keep=1')
    expect(normalizePath('/a?_ga=1&keep=1')).toBe('/a?keep=1')
    expect(normalizePath('/a?_gid=1&keep=1')).toBe('/a?keep=1')
    expect(normalizePath('/a?sessionId=s&keep=1')).toBe('/a?keep=1')
  })

  it('drops trailing ? when all params are tracking params', () => {
    expect(normalizePath('/a?utm_source=x')).toBe('/a')
  })

  it('sorts remaining params by key', () => {
    expect(normalizePath('/a?b=2&a=1')).toBe('/a?a=1&b=2')
  })

  it('treats absolute and relative input identically (origin-independent)', () => {
    expect(normalizePath('https://any.host/p?x=1')).toBe(normalizePath('/p?x=1'))
    expect(normalizePath('https://any.host/p?x=1')).toBe('/p?x=1')
  })

  it('leaves no-param paths unchanged', () => {
    expect(normalizePath('/x')).toBe('/x')
    expect(normalizePath('/')).toBe('/')
  })

  it('preserves repeated keys in insertion order after stable sort', () => {
    // Locked behavior: URLSearchParams.sort() is stable — same-key entries
    // keep their original relative order.
    expect(normalizePath('/a?t=2&t=1')).toBe('/a?t=2&t=1')
    expect(normalizePath('/a?t=2&s=0&t=1')).toBe('/a?s=0&t=2&t=1')
  })

  it('returns malformed absolute-URL input as-is instead of throwing', () => {
    // Never produced by location.href; lib-API safety net.
    expect(normalizePath('http://[bad')).toBe('http://[bad')
    expect(normalizePath('https://')).toBe('https://')
  })

  it('canonicalizes equivalent encodings to one identity', () => {
    // Load-bearing for room-per-URL matching: %20 and + normalize the same.
    expect(normalizePath('/a?x=a%20b')).toBe(normalizePath('/a?x=a+b'))
  })

  it('ignores ordinary anchors and lone # (they are not page identity)', () => {
    expect(normalizePath('/pricing#faq')).toBe('/pricing')
    expect(normalizePath('/pricing#')).toBe('/pricing')
    expect(normalizePath('/pricing')).toBe('/pricing')
    expect(normalizePath('/#')).toBe('/')
    // A '#' fragment that is not a router path ('#!foo', not '#!/foo').
    expect(normalizePath('/p#!foo')).toBe('/p')
  })

  it('keeps hash-router fragments as part of the key (ADR 0010)', () => {
    expect(normalizePath('/#/article/x')).toBe('/#/article/x')
    // '#!/' (the old hashbang) is the same route as '#/'.
    expect(normalizePath('/#!/article/x')).toBe('/#/article/x')
    expect(normalizePath('/#/')).toBe('/#/')
    expect(normalizePath('/#!/')).toBe('/#/')
  })

  it('normalizes the query inside a hash-router fragment like the real query', () => {
    expect(normalizePath('/app/#/a?utm_source=x&b=2&a=1')).toBe('/app/#/a?a=1&b=2')
    // All-tracking hash query leaves no trailing '?'.
    expect(normalizePath('/#/a?utm_source=x')).toBe('/#/a')
    // Repeated keys keep insertion order after the stable sort.
    expect(normalizePath('/#/a?t=2&t=1')).toBe('/#/a?t=2&t=1')
  })

  it('normalizes a real query and a hash-router query independently', () => {
    expect(normalizePath('/s?z=1&utm_source=q#/r?b=2&utm_medium=m&a=1')).toBe('/s?z=1#/r?a=1&b=2')
  })
})

describe('onNavigate', () => {
  let cleanup: (() => void) | null = null

  afterEach(() => {
    cleanup?.()
    cleanup = null
    history.replaceState(null, '', '/')
  })

  it('fires once with the normalized path on pushState', () => {
    history.replaceState(null, '', '/start')
    const cb = vi.fn()
    cleanup = onNavigate(cb)
    history.pushState(null, '', '/new?utm_source=z&q=1')
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith('/new?q=1')
  })

  it('does not fire again when the normalized path is unchanged', () => {
    history.replaceState(null, '', '/same?q=1')
    const cb = vi.fn()
    cleanup = onNavigate(cb)
    history.pushState(null, '', '/same?q=1&utm_source=a')
    expect(cb).toHaveBeenCalledTimes(0)
    history.pushState(null, '', '/same?utm_source=b&q=1')
    expect(cb).toHaveBeenCalledTimes(0)
  })

  it('fires on replaceState when the normalized path changed', () => {
    history.replaceState(null, '', '/r1')
    const cb = vi.fn()
    cleanup = onNavigate(cb)
    history.replaceState(null, '', '/r2')
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith('/r2')
  })

  it('fires on popstate with the current location', () => {
    history.replaceState(null, '', '/p1')
    const cb = vi.fn()
    cleanup = onNavigate(cb)
    history.pushState(null, '', '/p2')
    history.pushState(null, '', '/p3')
    expect(cb).toHaveBeenCalledTimes(2)
    // jsdom's history.back() is flaky; simulate the browser having moved
    // back by replacing state and dispatching popstate manually.
    history.replaceState(null, '', '/p2')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(cb).toHaveBeenCalledTimes(3)
    expect(cb).toHaveBeenLastCalledWith('/p2')
  })

  it('cleanup restores history methods and stops callbacks', () => {
    history.replaceState(null, '', '/c1')
    const originalPush = history.pushState
    const cb = vi.fn()
    const unsub = onNavigate(cb)
    expect(history.pushState).not.toBe(originalPush)
    unsub()
    expect(history.pushState).toBe(originalPush)
    history.pushState(null, '', '/c2')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(cb).toHaveBeenCalledTimes(0)
  })

  it('supports independent double-subscribe with independent cleanup', () => {
    history.replaceState(null, '', '/d1')
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const unsub1 = onNavigate(cb1)
    const unsub2 = onNavigate(cb2)
    history.pushState(null, '', '/d2')
    expect(cb1).toHaveBeenCalledTimes(1)
    expect(cb2).toHaveBeenCalledTimes(1)
    // unsubscribe in LIFO order (nested wrapping restores correctly)
    unsub2()
    history.pushState(null, '', '/d3')
    expect(cb1).toHaveBeenCalledTimes(2)
    expect(cb2).toHaveBeenCalledTimes(1)
    unsub1()
    history.pushState(null, '', '/d4')
    expect(cb1).toHaveBeenCalledTimes(2)
  })

  it('fires on hashchange when the hash route changed', () => {
    // Captured BEFORE subscribing: calling the saved original changes the URL
    // while bypassing onNavigate's wrapper, which is exactly what
    // `location.hash = '#/b'` (or an anchor click) does in a browser — same
    // document, no history method call, one hashchange afterwards. Driving it
    // through `history.replaceState` instead would let the wrapper do the
    // emitting and keep this test green with the hashchange listener deleted.
    const original = history.replaceState
    original.call(history, null, '', '/#/a')
    const cb = vi.fn()
    cleanup = onNavigate(cb)
    original.call(history, null, '', '/#/b')
    expect(cb, 'the URL changed behind the wrapper: nothing may emit yet').toHaveBeenCalledTimes(0)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenLastCalledWith('/#/b')
  })

  it('fires on pushState to a new hash route', () => {
    history.replaceState(null, '', '/#/')
    const cb = vi.fn()
    cleanup = onNavigate(cb)
    history.pushState(null, '', '/#/article/x')
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenLastCalledWith('/#/article/x')
  })

  it('does not fire for an anchor-only change', () => {
    const original = history.replaceState
    original.call(history, null, '', '/pricing')
    const cb = vi.fn()
    cleanup = onNavigate(cb)
    original.call(history, null, '', '/pricing#faq')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(cb).toHaveBeenCalledTimes(0)
  })

  it('cleanup removes the hashchange listener', () => {
    const original = history.replaceState
    const pristinePush = history.pushState
    original.call(history, null, '', '/#/a')
    const cb = vi.fn()
    const unsub = onNavigate(cb)
    // Live first: a behind-the-back change plus hashchange emits exactly once,
    // so the "nothing after cleanup" below is about the removal, not about a
    // listener that was never installed.
    original.call(history, null, '', '/#/b')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(cb).toHaveBeenCalledTimes(1)
    unsub()
    // Sanity: the wrapper really is gone too, so a later change cannot emit
    // through it instead of through the listener.
    expect(history.pushState).toBe(pristinePush)
    original.call(history, null, '', '/#/c')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenLastCalledWith('/#/b')
  })

  it('never resurrects a callback under out-of-order cleanup', () => {
    history.replaceState(null, '', '/o1')
    const originalPush = history.pushState
    const cbA = vi.fn()
    const cbB = vi.fn()
    const unsubA = onNavigate(cbA)
    const unsubB = onNavigate(cbB)
    // Out of order: A first. A's wrapper isn't installed (B wrapped it),
    // so A must NOT restore — doing so would clobber B's wrapper.
    unsubA()
    history.pushState(null, '', '/o2')
    // A is unsubscribed from pushState emits... but its wrapper is still in
    // B's chain; the guarantee we lock is: after BOTH cleanups, no callback
    // ever fires again and pushState behaves like the original.
    unsubB()
    const aCalls = cbA.mock.calls.length
    const bCalls = cbB.mock.calls.length
    history.pushState(null, '', '/o3')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(cbA).toHaveBeenCalledTimes(aCalls) // no resurrection
    expect(cbB).toHaveBeenCalledTimes(bCalls)
    // Restore the pristine method for subsequent tests.
    history.pushState = originalPush
  })
})
