import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  HIGHLIGHT_CLASS,
  createHighlightBox,
  highlightRect,
  overlayRoot,
  type HighlightBox,
} from '../src/lib/highlight'

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect

describe('highlightRect', () => {
  it('is the target rect with no padding by default', () => {
    expect(highlightRect({ left: 10, top: 20, width: 100, height: 40 })).toEqual({
      left: 10,
      top: 20,
      width: 100,
      height: 40,
    })
  })

  it('expands by `pad` on every side (the ring sits outside the element)', () => {
    expect(highlightRect({ left: 10, top: 20, width: 100, height: 40 }, 2)).toEqual({
      left: 8,
      top: 18,
      width: 104,
      height: 44,
    })
  })

  it('never produces a negative size for a collapsed rect', () => {
    const box = highlightRect({ left: 5, top: 5, width: 0, height: 0 }, 2)
    expect(box.width).toBeGreaterThanOrEqual(0)
    expect(box.height).toBeGreaterThanOrEqual(0)
  })
})

describe('overlayRoot', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('falls back to document.body when the overlay host is not mounted', () => {
    expect(overlayRoot()).toBe(document.body)
  })

  it('uses the host shadow root when the overlay is mounted', () => {
    const host = document.createElement('div')
    host.id = 'c11n-root'
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })

    expect(overlayRoot()).toBe(shadow)
  })
})

describe('createHighlightBox', () => {
  let box: HighlightBox | null = null
  let host: HTMLElement
  // Manual frame queue: show()/tick() schedule the next frame, so the loop can
  // be stepped deterministically (and a synchronous stub would recurse).
  let queue: Array<{ id: number; cb: FrameRequestCallback }> = []
  let nextId = 1
  let scheduled = 0

  const flush = () => {
    const frames = queue
    queue = []
    for (const f of frames) f.cb(0)
  }

  beforeEach(() => {
    queue = []
    nextId = 1
    scheduled = 0
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      scheduled += 1
      const id = nextId++
      queue.push({ id, cb })
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      queue = queue.filter((f) => f.id !== id)
    })
    document.body.innerHTML = ''
    host = document.createElement('div')
    document.body.appendChild(host)
  })

  afterEach(() => {
    box?.destroy()
    box = null
    vi.unstubAllGlobals()
  })

  function mountBox(): HighlightBox {
    box = createHighlightBox(host)
    return box
  }

  it('appends a hidden ring to the container it is given', () => {
    const b = mountBox()
    const el = host.querySelector(`.${HIGHLIGHT_CLASS}`)
    expect(el).toBe(b.element)
    expect(el?.getAttribute('aria-hidden')).toBe('true')
    expect(b.element.style.display).toBe('none')
    expect(queue).toHaveLength(0) // no loop until shown
  })

  it('show() draws the ring around the target rect and never writes to the target', () => {
    const target = document.createElement('div')
    target.className = 'customer-thing'
    target.setAttribute('style', 'color: red')
    host.appendChild(target)
    target.getBoundingClientRect = () => rect(100, 50, 200, 30)
    const before = { style: target.getAttribute('style'), cls: target.getAttribute('class') }

    const b = mountBox()
    b.show(target, { color: '#4f6df5', width: 2, pad: 1 })

    // 100/50 expanded by pad 1, sized rect+2*pad.
    expect(b.element.style.display).toBe('block')
    expect(b.element.style.left).toBe('99px')
    expect(b.element.style.top).toBe('49px')
    expect(b.element.style.width).toBe('202px')
    expect(b.element.style.height).toBe('32px')
    expect(b.element.style.border).toContain('2px solid')

    // ADR 0004: the reviewed element is read, never written.
    expect(target.getAttribute('style')).toBe(before.style)
    expect(target.getAttribute('class')).toBe(before.cls)
    expect(target.style.outline).toBe('')
  })

  it('follows the target on the next frame (motion without a scroll event)', () => {
    const target = document.createElement('div')
    host.appendChild(target)
    let current = rect(0, 0, 10, 10)
    target.getBoundingClientRect = () => current

    const b = mountBox()
    b.show(target, { color: '#000' })
    expect(b.element.style.left).toBe('0px')

    // A CSS transition / sticky header moves the rect with no scroll or
    // resize dispatch: the loop must still pick it up.
    current = rect(40, 60, 10, 10)
    flush()

    expect(b.element.style.left).toBe('40px')
    expect(b.element.style.top).toBe('60px')
  })

  it('does not write styles on a frame where the rect has not changed', () => {
    const target = document.createElement('div')
    host.appendChild(target)
    target.getBoundingClientRect = () => rect(5, 6, 7, 8)

    const b = mountBox()
    b.show(target, { color: '#000' })
    b.element.style.left = '999px' // a write the loop must not make
    flush()
    expect(b.element.style.left).toBe('999px')
  })

  it('stops the frame loop on hide() and does not follow the target again', () => {
    const target = document.createElement('div')
    host.appendChild(target)
    let current = rect(1, 2, 3, 4)
    target.getBoundingClientRect = () => current

    const b = mountBox()
    b.show(target, { color: '#000' })
    expect(queue).toHaveLength(1) // one frame scheduled, not a burst
    flush()
    expect(queue).toHaveLength(1) // the loop re-arms itself

    b.hide()
    expect(queue).toHaveLength(0) // pending frame cancelled
    const afterHide = scheduled

    // Moving the rect and stepping frames cannot resurrect the ring.
    current = rect(50, 50, 10, 10)
    flush()
    expect(scheduled).toBe(afterHide)
    expect(b.element.style.display).toBe('none')
    expect(b.element.style.left).toBe('1px')
  })

  it('hides itself when the target leaves the document', () => {
    const target = document.createElement('div')
    host.appendChild(target)
    const b = mountBox()
    b.show(target, { color: '#000' })

    target.remove()
    flush()

    expect(b.element.style.display).toBe('none')
    expect(queue).toHaveLength(0)
  })

  it('destroy() removes the ring from the DOM', () => {
    const b = mountBox()
    const el = b.element
    b.destroy()
    box = null

    expect(el.isConnected).toBe(false)
    expect(host.querySelector(`.${HIGHLIGHT_CLASS}`)).toBeNull()
  })
})
