import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { setKeySession } from '../src/lib/global-input'

/**
 * The keyboard half of the comment-mode contract: the listener is installed at
 * module init (imported first by main.ts), and it consumes a keydown only when
 * the overlay acts on it. Everything else stays the app's.
 */
function keydown(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
}

describe('global-input keydown ownership', () => {
  let seen: string[] = []
  const record = (e: KeyboardEvent) => seen.push(e.key)

  beforeEach(() => {
    seen = []
    window.addEventListener('keydown', record)
  })

  afterEach(() => {
    window.removeEventListener('keydown', record)
    setKeySession(null)
  })

  it('consumes only keys the overlay acts on; other keys reach the app untouched', () => {
    setKeySession({ handle: (e) => e.key === 'c' })

    const c = keydown('c')
    window.dispatchEvent(c)
    expect(c.defaultPrevented).toBe(true)
    expect(seen, 'a consumed key never reaches a later app listener').toEqual([])

    const x = keydown('x')
    window.dispatchEvent(x)
    expect(x.defaultPrevented).toBe(false)
    expect(seen).toEqual(['x'])
  })

  it('ends the dispatch before document listeners in either phase when it acts', () => {
    setKeySession({ handle: (e) => e.key === 'Escape' })
    const atDocument: string[] = []
    const docCapture = (e: KeyboardEvent) => atDocument.push(`capture:${e.key}`)
    const docBubble = (e: KeyboardEvent) => atDocument.push(`bubble:${e.key}`)
    document.addEventListener('keydown', docCapture, true)
    document.addEventListener('keydown', docBubble)
    try {
      window.dispatchEvent(keydown('Escape'))
      expect(atDocument).toEqual([])
    } finally {
      document.removeEventListener('keydown', docCapture, true)
      document.removeEventListener('keydown', docBubble)
    }
  })

  it('is a no-op with no session (browse mode)', () => {
    setKeySession(null)
    const e = keydown('c')
    window.dispatchEvent(e)
    expect(e.defaultPrevented).toBe(false)
    expect(seen).toEqual(['c'])
  })
})
