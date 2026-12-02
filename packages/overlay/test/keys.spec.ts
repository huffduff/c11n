import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMPOSITION_ENTER_GUARD, isImeComposing } from '../src/lib/keys'

/**
 * The IME Enter guard (6.6 follow-up): besides `isComposing` and keyCode 229,
 * WebKit sends the committing Enter as a plain keydown just after
 * `compositionend`. The helper remembers that moment per element.
 */
describe('isImeComposing', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Dispatch a keydown at `el` and return what the guard decided for it. */
  function enterDecision(el: HTMLElement): boolean {
    let decision: boolean | null = null
    const handler = (event: KeyboardEvent) => {
      decision = isImeComposing(event)
    }
    el.addEventListener('keydown', handler)
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    el.removeEventListener('keydown', handler)
    if (decision === null) throw new Error('the keydown handler did not run')
    return decision
  }

  it('is false for an ordinary Enter', () => {
    const el = document.createElement('textarea')
    expect(enterDecision(el)).toBe(false)
  })

  it('treats an Enter immediately after compositionend as composing', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))
    const el = document.createElement('textarea')
    document.body.appendChild(el)

    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    expect(enterDecision(el)).toBe(true)

    // Still inside the guard window.
    vi.advanceTimersByTime(COMPOSITION_ENTER_GUARD - 1)
    expect(enterDecision(el)).toBe(true)
    el.remove()
  })

  it('lets a deliberate Enter through once the guard window has passed', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))
    const el = document.createElement('textarea')
    document.body.appendChild(el)

    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    vi.advanceTimersByTime(COMPOSITION_ENTER_GUARD)
    expect(enterDecision(el)).toBe(false)
    el.remove()
  })

  it('scopes the timestamp to the element that finished composing', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))
    const composing = document.createElement('textarea')
    const other = document.createElement('textarea')
    document.body.append(composing, other)

    composing.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    expect(enterDecision(composing)).toBe(true)
    expect(enterDecision(other)).toBe(false)

    composing.remove()
    other.remove()
  })

  it('still honours the event flags (isComposing, keyCode 229)', () => {
    const el = document.createElement('textarea')
    const composing = new KeyboardEvent('keydown', { key: 'Enter' })
    Object.defineProperty(composing, 'isComposing', { value: true })
    expect(isImeComposing(composing)).toBe(true)

    const legacy = new KeyboardEvent('keydown', { key: 'Enter' })
    Object.defineProperty(legacy, 'keyCode', { value: 229 })
    expect(isImeComposing(legacy)).toBe(true)
    expect(el.isConnected).toBe(false)
  })
})
