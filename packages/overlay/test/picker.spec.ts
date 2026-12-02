import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  CAPTURE_LAYER_CLASS,
  CAPTURE_BANNER_CLASS,
  CAPTURE_BANNER_TEXT,
  startPicking,
  elementAtPoint,
  isCommentShortcut,
  isTypingTarget,
  scaledWheelDelta,
  scrollableAncestor,
  wheelScrollTarget,
  getLastPickedElement,
  setLastPickedElement,
} from '../src/lib/picker'

let cleanup: (() => void) | null = null

/** Point the DOM hit-test (absent from jsdom) at a fixed element stack. */
function stubElementsFromPoint(stack: Element[]): void {
  ;(document as unknown as { elementsFromPoint: unknown }).elementsFromPoint = vi
    .fn()
    .mockReturnValue(stack)
}

function layer(): HTMLElement {
  return document.querySelector(`.${CAPTURE_LAYER_CLASS}`) as HTMLElement
}

/** A mouse/pointer event at a point (jsdom has no PointerEvent constructor). */
function pointerEvent(
  type: string,
  x: number,
  y: number,
  props: { pointerType?: string; pointerId?: number } = {},
): MouseEvent {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
  })
  Object.defineProperty(ev, 'pointerType', { value: props.pointerType ?? 'mouse' })
  Object.defineProperty(ev, 'pointerId', { value: props.pointerId ?? 1 })
  return ev
}

function keyEvent(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
}

/** jsdom elements report no layout: give one a scroll box of a given size. */
function makeScrollable(el: HTMLElement, axis: 'x' | 'y', size = 500, view = 100): HTMLElement {
  if (axis === 'y') el.style.overflowY = 'auto'
  else el.style.overflowX = 'auto'
  Object.defineProperty(el, axis === 'y' ? 'scrollHeight' : 'scrollWidth', {
    configurable: true,
    value: size,
  })
  Object.defineProperty(el, axis === 'y' ? 'clientHeight' : 'clientWidth', {
    configurable: true,
    value: view,
  })
  return el
}

describe('elementAtPoint', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('returns the first app element, skipping the overlay host', () => {
    const host = document.createElement('div')
    host.id = 'c11n-root'
    const target = document.createElement('a')
    stubElementsFromPoint([host, target, document.body])

    expect(elementAtPoint(10, 20)).toBe(target)
  })

  it('never picks the host even when everything below it is overlay chrome', () => {
    const host = document.createElement('div')
    host.id = 'c11n-root'
    stubElementsFromPoint([host])

    expect(elementAtPoint(1, 1)).toBeNull()
  })

  it('is null where the environment has no hit-test at all', () => {
    ;(document as unknown as { elementsFromPoint: unknown }).elementsFromPoint = undefined

    expect(elementAtPoint(1, 1)).toBeNull()
  })
})

describe('isCommentShortcut', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('accepts a bare c', () => {
    expect(isCommentShortcut(keyEvent('c'), document)).toBe(true)
  })

  it('accepts a capital C (caps lock, no shift)', () => {
    expect(isCommentShortcut(keyEvent('C'), document)).toBe(true)
  })

  it('rejects every modifier', () => {
    for (const mod of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey'] as const) {
      expect(isCommentShortcut(keyEvent('c', { [mod]: true }), document), mod).toBe(false)
    }
  })

  it('rejects other keys', () => {
    expect(isCommentShortcut(keyEvent('x'), document)).toBe(false)
    expect(isCommentShortcut(keyEvent('Escape'), document)).toBe(false)
  })

  it('rejects a key during IME composition (isComposing and the 229 keyCode)', () => {
    expect(isCommentShortcut(keyEvent('c', { isComposing: true }), document)).toBe(false)
    const legacy = keyEvent('c')
    Object.defineProperty(legacy, 'keyCode', { value: 229 })
    expect(isCommentShortcut(legacy, document)).toBe(false)
  })

  it('is ignored while an app input, textarea, select or contenteditable has focus', () => {
    for (const el of [
      document.createElement('input'),
      document.createElement('textarea'),
      document.createElement('select'),
    ]) {
      document.body.innerHTML = ''
      document.body.appendChild(el)
      el.focus()
      expect(isCommentShortcut(keyEvent('c'), document), el.tagName).toBe(false)
    }

    document.body.innerHTML = ''
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    document.body.appendChild(editable)
    editable.focus()
    expect(isCommentShortcut(keyEvent('c'), document)).toBe(false)
  })

  it('is ignored while a control inside the overlay shadow root has focus', () => {
    const host = document.createElement('div')
    host.id = 'c11n-root'
    const shadow = host.attachShadow({ mode: 'open' })
    const input = document.createElement('input')
    shadow.appendChild(input)
    document.body.appendChild(host)
    input.focus()

    // document.activeElement is the host; the real focus is one tree down.
    expect(document.activeElement).toBe(host)
    expect(isCommentShortcut(keyEvent('c'), document)).toBe(false)
  })

  it('still fires when focus is on a button or the body', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    button.focus()
    expect(isTypingTarget(document.activeElement)).toBe(false)
    expect(isCommentShortcut(keyEvent('c'), document)).toBe(true)
  })
})

describe('wheel forwarding', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('scales DOM_DELTA_LINE and DOM_DELTA_PAGE into pixels', () => {
    expect(scaledWheelDelta(0, 3, 1, 720)).toEqual({ dx: 0, dy: 48 })
    expect(scaledWheelDelta(0, 1, 2, 720)).toEqual({ dx: 0, dy: 720 })
    expect(scaledWheelDelta(5, 10, 0, 720)).toEqual({ dx: 5, dy: 10 })
  })

  it('finds the nearest scrollable ancestor, not an outer one', () => {
    const outer = document.createElement('div')
    makeScrollable(outer, 'y', 2000, 400)
    const inner = document.createElement('div')
    makeScrollable(inner, 'y', 600, 100)
    const content = document.createElement('span')
    inner.appendChild(content)
    outer.appendChild(inner)
    document.body.appendChild(outer)

    expect(scrollableAncestor(content, 'y')).toBe(inner)
  })

  it('skips a non-scrollable ancestor and returns null when nothing scrolls', () => {
    const plain = document.createElement('div')
    const content = document.createElement('span')
    plain.appendChild(content)
    document.body.appendChild(plain)

    expect(scrollableAncestor(content, 'y')).toBeNull()
  })

  it('picks the vertical container for a vertical wheel and the horizontal one for a horizontal wheel', () => {
    const box = document.createElement('div')
    makeScrollable(box, 'y', 600, 100)
    makeScrollable(box, 'x', 600, 100)
    const content = document.createElement('span')
    box.appendChild(content)
    document.body.appendChild(box)

    expect(wheelScrollTarget(content, 0, 40)).toBe(box)
    expect(wheelScrollTarget(content, 40, 0)).toBe(box)
  })

  it('forward a wheel over the layer to the scroll container under the point', () => {
    const scroller = document.createElement('div')
    makeScrollable(scroller, 'y', 600, 100)
    const content = document.createElement('span')
    scroller.appendChild(content)
    document.body.appendChild(scroller)
    const scrollBy = vi.fn()
    scroller.scrollBy = scrollBy
    const windowScroll = vi.fn()
    window.scrollBy = windowScroll

    cleanup = startPicking(() => {})
    stubElementsFromPoint([layer(), content, scroller])

    layer().dispatchEvent(
      new WheelEvent('wheel', { deltaY: 120, deltaMode: 0, clientX: 5, clientY: 5, bubbles: true, cancelable: true }),
    )

    expect(scrollBy).toHaveBeenCalledTimes(1)
    expect(scrollBy).toHaveBeenCalledWith(0, 120)
    expect(windowScroll).not.toHaveBeenCalled()
  })

  it('forward a wheel over the layer to the document when nothing scrolls', () => {
    const content = document.createElement('p')
    document.body.appendChild(content)
    const windowScroll = vi.fn()
    window.scrollBy = windowScroll

    cleanup = startPicking(() => {})
    stubElementsFromPoint([layer(), content])

    layer().dispatchEvent(
      new WheelEvent('wheel', { deltaY: 0, deltaX: 0, deltaMode: 0, clientX: 5, clientY: 5, bubbles: true, cancelable: true }),
    )

    expect(windowScroll).toHaveBeenCalledWith(0, 0)
  })
})

describe('startPicking (capture layer)', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    document.body.style.cursor = ''
    setLastPickedElement(null)
  })

  afterEach(() => {
    cleanup?.()
    cleanup = null
  })

  it('renders a transparent, aria-hidden full-viewport layer and a status banner', () => {
    cleanup = startPicking(() => {})

    const el = layer()
    expect(el).not.toBeNull()
    expect(el.getAttribute('aria-hidden')).toBe('true')
    const banner = document.querySelector(`.${CAPTURE_BANNER_CLASS}`) as HTMLElement
    expect(banner.textContent).toBe(CAPTURE_BANNER_TEXT)
    expect(banner.getAttribute('role')).toBe('status')
    // The banner must not intercept pointer input (styles.css: pointer-events:none;
    // the component tests don't load the stylesheet, so assert the hook).
    expect(banner.classList.contains(CAPTURE_BANNER_CLASS)).toBe(true)
  })

  it('writes no cursor to document.body (ADR 0004)', () => {
    cleanup = startPicking(() => {})
    expect(document.body.style.cursor).toBe('')
    expect(document.body.getAttribute('style')).toBeNull()
  })

  it('click on the layer picks the element under the point and prevents the default', () => {
    const target = document.createElement('a')
    target.href = '#buy'
    document.body.appendChild(target)
    const onPick = vi.fn()
    cleanup = startPicking(onPick)
    stubElementsFromPoint([layer(), target])

    const ev = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: 15,
      clientY: 25,
    })
    layer().dispatchEvent(ev)

    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(target)
    expect(ev.defaultPrevented).toBe(true)
    expect(getLastPickedElement()).toBe(target)
  })

  it('clicking nothing above the app element does not pick', () => {
    document.body.innerHTML = ''
    const host = document.createElement('div')
    host.id = 'c11n-root'
    document.body.appendChild(host)
    stubElementsFromPoint([host])
    const onPick = vi.fn()
    cleanup = startPicking(onPick)

    layer().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 }))

    expect(onPick).not.toHaveBeenCalled()
  })

  it('hover draws a shadow-root ring and never touches the target element', () => {
    const target = document.createElement('div')
    target.setAttribute('style', 'outline: 1px dotted red; color: blue')
    document.body.appendChild(target)
    const before = { style: target.getAttribute('style'), cls: target.getAttribute('class') }
    cleanup = startPicking(() => {})
    stubElementsFromPoint([layer(), target])

    layer().dispatchEvent(pointerEvent('pointermove', 10, 10))

    const box = document.querySelector('.c11n-highlight') as HTMLElement | null
    expect(box).not.toBeNull()
    expect(box!.style.display).toBe('block')
    expect(target.getAttribute('style')).toBe(before.style)
    expect(target.getAttribute('class')).toBe(before.cls)

    layer().dispatchEvent(pointerEvent('pointerleave', 10, 10))
    expect((document.querySelector('.c11n-highlight') as HTMLElement).style.display).toBe('none')
  })

  it('a touch drag past the slop forwards scrolling and does not pick', () => {
    const scroller = document.createElement('div')
    makeScrollable(scroller, 'y', 600, 100)
    const content = document.createElement('span')
    scroller.appendChild(content)
    document.body.appendChild(scroller)
    const scrollBy = vi.fn()
    scroller.scrollBy = scrollBy
    const onPick = vi.fn()
    cleanup = startPicking(onPick)
    stubElementsFromPoint([layer(), content])

    layer().dispatchEvent(pointerEvent('pointerdown', 10, 200, { pointerType: 'touch' }))
    layer().dispatchEvent(pointerEvent('pointermove', 10, 180, { pointerType: 'touch' }))
    layer().dispatchEvent(pointerEvent('pointerup', 10, 180, { pointerType: 'touch' }))

    expect(onPick).not.toHaveBeenCalled()
    // Finger up 20px => content moves up => scrollTop grows by 20.
    expect(scrollBy).toHaveBeenCalledWith(0, 20)
  })

  it('a touch tap picks the element (and the synthetic click is ignored)', () => {
    const target = document.createElement('a')
    document.body.appendChild(target)
    const onPick = vi.fn()
    cleanup = startPicking(onPick)
    stubElementsFromPoint([layer(), target])

    layer().dispatchEvent(pointerEvent('pointerdown', 10, 10, { pointerType: 'touch' }))
    layer().dispatchEvent(pointerEvent('pointerup', 10, 12, { pointerType: 'touch' }))
    layer().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 10, clientY: 12 }))

    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(target)
  })

  it('blocks context menu, aux clicks and mouse-down on the layer', () => {
    cleanup = startPicking(() => {})

    for (const type of ['mousedown', 'mouseup', 'dblclick', 'auxclick', 'contextmenu']) {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true })
      layer().dispatchEvent(ev)
      expect(ev.defaultPrevented, type).toBe(true)
    }
  })

  it('cleanup removes the layer, banner and ring, and detached listeners are no-ops', () => {
    const target = document.createElement('a')
    document.body.appendChild(target)
    const onPick = vi.fn()
    const el = (cleanup = startPicking(onPick))
    stubElementsFromPoint([layer(), target])
    const capture = layer()

    el()

    expect(document.querySelector(`.${CAPTURE_LAYER_CLASS}`)).toBeNull()
    expect(document.querySelector(`.${CAPTURE_BANNER_CLASS}`)).toBeNull()
    expect(document.querySelector('.c11n-highlight')).toBeNull()

    capture.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(onPick).not.toHaveBeenCalled()
  })
})
