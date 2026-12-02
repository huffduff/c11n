import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { acquirePointerSession, setKeySession } from '../src/lib/global-input'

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
    document.body.innerHTML = ''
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

    // Dispatch on a real element: a keydown dispatched ON window never
    // traverses the document, so the old version of this test passed even
    // without stopImmediatePropagation(). A key typed into the page targets an
    // element, and that is the path the contract has to survive.
    const target = document.createElement('button')
    document.body.appendChild(target)
    try {
      target.dispatchEvent(keydown('Escape'))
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

type Mod = typeof import('../src/lib/global-input')
interface AddCall {
  type: string
  options?: AddEventListenerOptions | boolean
}

/**
 * Scroll cost: a non-passive wheel listener on window disables the compositor
 * scroll fast path for every page the overlay is injected into. It must exist
 * only while comment mode owns the pointer.
 *
 * The module is re-imported with the spies already installed, so its
 * module-init registrations are observed too — a listener re-added at init
 * (the bug) fails the first test, not just a listener added per session.
 */
async function freshModule(): Promise<{ mod: Mod; added: AddCall[]; removed: AddCall[] }> {
  const added: AddCall[] = []
  const removed: AddCall[] = []
  vi.spyOn(window, 'addEventListener').mockImplementation((type, _listener, options) => {
    added.push({ type, options: options as AddEventListenerOptions | undefined })
  })
  vi.spyOn(window, 'removeEventListener').mockImplementation((type, _listener, options) => {
    removed.push({ type, options: options as AddEventListenerOptions | undefined })
  })
  vi.resetModules()
  const mod = (await import('../src/lib/global-input')) as Mod
  return { mod, added, removed }
}

const nonPassive = (calls: AddCall[]) =>
  calls.filter((c) => (c.options as AddEventListenerOptions | undefined)?.passive === false)

describe('global-input scroll cost', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('registers no non-passive wheel/touch listener at module init or outside comment mode', async () => {
    const { mod, added, removed } = await freshModule()

    // Initialisation must not disable the compositor scroll path.
    expect(nonPassive(added), 'module init installs no non-passive listener').toEqual([])
    const touch = added.filter((c) => c.type === 'touchstart' || c.type === 'touchmove')
    expect(
      touch.every((c) => (c.options as AddEventListenerOptions).passive === true),
      'touch listeners are passive: they never cancel a gesture',
    ).toBe(true)

    // Entering comment mode installs exactly the wheel listener...
    const layer = document.createElement('div')
    const session = { layer, handle: () => {} }
    mod.acquirePointerSession(session)
    expect(nonPassive(added).map((c) => c.type)).toEqual(['wheel'])

    // ...and leaving removes it again. Releasing has no null form: it goes
    // through the identity guard, so a stale owner cannot clear a newer one.
    mod.clearPointerSession(session)
    expect(removed.map((c) => c.type)).toContain('wheel')
  })

  it('installs one wheel listener for successive sessions and removes it only for the active owner', async () => {
    const { mod, added, removed } = await freshModule()
    const layer = document.createElement('div')
    const first = { layer, handle: () => {} }
    const second = { layer, handle: () => {} }

    mod.acquirePointerSession(first)
    mod.acquirePointerSession(second)
    expect(added.filter((c) => c.type === 'wheel')).toHaveLength(1)

    // A stale picker's cleanup must not clear the newer owner.
    mod.clearPointerSession(first)
    expect(removed.filter((c) => c.type === 'wheel')).toHaveLength(0)

    mod.clearPointerSession(second)
    expect(removed.filter((c) => c.type === 'wheel')).toHaveLength(1)
  })
})
