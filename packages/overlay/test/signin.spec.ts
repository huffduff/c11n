import { describe, it, expect, vi } from 'vitest'
import { goToSignIn, signInUrl } from '../src/lib/signin'

/**
 * The sign-in URL contract shared by the overlay, the session hook and the
 * gate (tasks 3.5 and 3.7). The page only reads `reason`; `next` is preserved
 * for the post-MVP re-request form.
 */
describe('signInUrl', () => {
  it('defaults to the expired reason', () => {
    expect(signInUrl()).toBe('/__c11n/auth/?reason=expired')
  })

  it('carries the reason', () => {
    expect(signInUrl('signed-out')).toBe('/__c11n/auth/?reason=signed-out')
    expect(signInUrl('invalid')).toBe('/__c11n/auth/?reason=invalid')
  })

  it('encodes next as one parameter, so a query in the path cannot escape', () => {
    const url = signInUrl('expired', '/some/page?x=1&y=2')
    expect(url).toBe('/__c11n/auth/?reason=expired&next=%2Fsome%2Fpage%3Fx%3D1%26y%3D2')
    expect(new URL(url, 'http://x').searchParams.get('next')).toBe('/some/page?x=1&y=2')
  })

  it('omits next when there is nothing to return to', () => {
    expect(signInUrl('expired', '')).toBe('/__c11n/auth/?reason=expired')
  })
})

// goToSignIn writes location.assign; jsdom cannot navigate, so location is
// stubbed and the URL is asserted.
describe('goToSignIn', () => {
  it('keeps the current path (and query) as next', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { pathname: '/pricing', search: '?x=1', hash: '', assign })

    goToSignIn('expired')

    expect(assign).toHaveBeenCalledWith('/__c11n/auth/?reason=expired&next=%2Fpricing%3Fx%3D1')
    vi.unstubAllGlobals()
  })

  it('keeps a hash-router route as next (ADR 0010: the fragment IS the page)', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { pathname: '/', search: '', hash: '#/article/x', assign })

    goToSignIn('expired')

    // One encoded parameter: the '#' travels as %23 and never becomes a
    // fragment of the sign-in URL, so `next` arrives intact.
    expect(assign).toHaveBeenCalledWith(
      '/__c11n/auth/?reason=expired&next=%2F%23%2Farticle%2Fx',
    )
    const url = assign.mock.calls[0][0] as string
    expect(new URL(url, 'http://x').searchParams.get('next')).toBe('/#/article/x')
    expect(new URL(url, 'http://x').hash).toBe('')
    vi.unstubAllGlobals()
  })

  it('carries a plain anchor without breaking the sign-in URL', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { pathname: '/pricing', search: '', hash: '#faq', assign })

    goToSignIn('expired')

    const url = assign.mock.calls[0][0] as string
    // Harmless: still ONE same-origin path parameter (an anchor is not page
    // identity, but returning to it is what the user left behind).
    expect(url).toBe('/__c11n/auth/?reason=expired&next=%2Fpricing%23faq')
    expect(new URL(url, 'http://x').searchParams.get('next')).toBe('/pricing#faq')
    expect(new URL(url, 'http://x').hash).toBe('')
    vi.unstubAllGlobals()
  })

  it('lets the caller override next (the backend does, after a 401)', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { pathname: '/ignored', search: '', hash: '#/ignored', assign })

    goToSignIn('signed-out', '/elsewhere')

    expect(assign).toHaveBeenCalledWith('/__c11n/auth/?reason=signed-out&next=%2Felsewhere')
    vi.unstubAllGlobals()
  })
})
