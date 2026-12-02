/**
 * Element-picking interaction layer for comment mode (task 6.3).
 *
 * Comment mode is a transparent, full-viewport capture layer drawn inside the
 * overlay's shadow root. The layer owns the cursor and every pointer/mouse/
 * touch/click event, so a click in comment mode can never reach the reviewed
 * app (no navigation, no button, no context menu). The target is resolved with
 * document.elementsFromPoint(), skipping the overlay host, and hover reuses
 * the shadow-root highlight ring (ADR 0004).
 *
 * Deliberately thin: all state decisions live in the comments store; this
 * module owns raw DOM listeners and the pure helpers worth unit-testing.
 *
 * Scrolling has to be forwarded by hand: the wheel is over the layer, not the
 * app, so the browser's own scroll-into-view of the nearest scroll container
 * under the pointer would target the layer's ancestors instead. The wheel
 * delta goes to the nearest scrollable ancestor of the element under the
 * point, else the document scroller. Touch: a one-finger drag past a small
 * threshold scrolls (same forwarding), a tap picks. Limits: multi-touch,
 * rubber-banding and momentum are not emulated, and the forwarding is
 * synchronous per event (no smooth-scroll easing).
 */
import { createHighlightBox, overlayRoot } from './highlight'

const HOST_ID = 'c11n-root'

const HIGHLIGHT_COLOR = '#4f6df5'

/** The layer's class (styles.css, e2e selectors). */
export const CAPTURE_LAYER_CLASS = 'c11n-capture-layer'
/** The banner's class (styles.css, e2e selectors). */
export const CAPTURE_BANNER_CLASS = 'c11n-mode-banner'
export const CAPTURE_BANNER_TEXT = 'Comment mode — click anything to comment · Esc to exit'

/** A finger has to travel this far before a drag counts as a scroll, not a tap. */
const TOUCH_SLOP_PX = 8
/** One DOM_DELTA_LINE in CSS px (Chromium's line scroll is ~16px per line). */
const LINE_HEIGHT_PX = 16
/** After a touch sequence the browser may synthesize a click; ignore it. */
const CLICK_AFTER_TOUCH_MS = 500

// The most recently picked element, for Composer positioning. Element refs
// don't belong in Pinia state (non-serializable, devtools noise); a
// module-level slot is the simplest correct home for this single value.
let lastPicked: Element | null = null

export function getLastPickedElement(): Element | null {
  return lastPicked
}

export function setLastPickedElement(el: Element | null): void {
  lastPicked = el
}

/** True when an element is the overlay's own chrome (host or capture layer). */
function isOverlayElement(el: Element): boolean {
  return el.id === HOST_ID || el.classList.contains(CAPTURE_LAYER_CLASS)
}

/**
 * The app element under a viewport point. document.elementsFromPoint() lists
 * the overlay host first (shadow content is not exposed to the light DOM);
 * skipping it leaves the reviewed app's element — which the overlay only
 * reads.
 */
export function elementAtPoint(x: number, y: number, doc: Document = document): Element | null {
  if (typeof doc.elementsFromPoint !== 'function') return null
  for (const el of doc.elementsFromPoint(x, y)) {
    if (el instanceof Element && !isOverlayElement(el)) return el
  }
  return null
}

/**
 * The element that really has focus, crossing into the overlay's shadow root:
 * `document.activeElement` is the host for anything focused inside it, and the
 * keyboard shortcut must not fire while an overlay input is being typed in.
 */
function focusedElement(doc: Document): Element | null {
  let el: Element | null = doc.activeElement
  while (el && (el as HTMLElement).shadowRoot?.activeElement) {
    el = (el as HTMLElement).shadowRoot!.activeElement
  }
  return el
}

/** True for the control types a reviewer types into (app or overlay). */
export function isTypingTarget(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  if ((el as HTMLElement).isContentEditable) return true
  return el.closest('[contenteditable]:not([contenteditable="false"])') !== null
}

/**
 * True when a keydown should ENTER comment mode: a bare `c`, no modifiers, not
 * during IME composition, and not while a text control has focus. Entering is
 * the only shortcut here; `Esc` is handled by the caller because it must work
 * while focus is anywhere (including a textarea).
 */
export function isCommentShortcut(e: KeyboardEvent, doc: Document = document): boolean {
  if (e.isComposing || e.keyCode === 229) return false // IME composition in progress
  if (e.key.toLowerCase() !== 'c') return false
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false
  return !isTypingTarget(focusedElement(doc))
}

/** Wheel delta in CSS px, honouring DOM_DELTA_LINE / DOM_DELTA_PAGE. */
export function scaledWheelDelta(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  pageSize: number,
): { dx: number; dy: number } {
  if (deltaMode === 1) return { dx: deltaX * LINE_HEIGHT_PX, dy: deltaY * LINE_HEIGHT_PX }
  if (deltaMode === 2) {
    const page = pageSize > 0 ? pageSize : 800
    return { dx: deltaX * page, dy: deltaY * page }
  }
  return { dx: deltaX, dy: deltaY }
}

function isScrollable(el: Element, axis: 'x' | 'y'): boolean {
  const view = el.ownerDocument.defaultView
  const style = view ? view.getComputedStyle(el) : null
  const overflow = style ? (axis === 'y' ? style.overflowY : style.overflowX) : ''
  if (!/(auto|scroll|overlay)/.test(overflow)) return false
  return axis === 'y'
    ? el.scrollHeight > el.clientHeight + 1
    : el.scrollWidth > el.clientWidth + 1
}

/**
 * The nearest ancestor of `el` that can scroll along `axis`, or null when the
 * document scroller should take the delta. Walks the light-DOM ancestry; the
 * overlay's own shadow-root chrome is never under the pointer in comment mode.
 */
export function scrollableAncestor(
  el: Element | null,
  axis: 'x' | 'y',
  doc: Document = document,
): Element | null {
  let node: Element | null = el
  while (node && node !== doc.documentElement && node !== doc.body) {
    if (isScrollable(node, axis)) return node
    node = node.parentElement
  }
  return null
}

/**
 * Where a wheel delta should land: the nearest scrollable ancestor of the
 * element under the point, in the axis the wheel actually moves. Null means
 * the document scroller.
 */
export function wheelScrollTarget(el: Element | null, dx: number, dy: number): Element | null {
  if (!el) return null
  if (dy !== 0) {
    const vertical = scrollableAncestor(el, 'y')
    if (vertical) return vertical
  }
  if (dx !== 0) return scrollableAncestor(el, 'x')
  return null
}

/** Forward one scroll delta to the target under the point, else the document. */
function forwardScroll(doc: Document, x: number, y: number, dx: number, dy: number): void {
  const target = wheelScrollTarget(elementAtPoint(x, y, doc), dx, dy)
  if (target) {
    target.scrollBy(dx || 0, dy || 0)
    return
  }
  doc.defaultView?.scrollBy(dx || 0, dy || 0)
}

interface TouchDrag {
  id: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  moved: boolean
}

/**
 * Start comment mode: create the capture layer + banner, draw the hover ring,
 * and take over pointer input until the returned cleanup runs.
 *
 * Clicks whose point resolves to the overlay host are ignored (that is the
 * toolbar/pins above the layer); everything else picks the app element under
 * the point exactly as the old document-level picker did.
 */
export function startPicking(onPick: (el: Element) => void): () => void {
  const doc = document
  const root = overlayRoot()

  const layer = doc.createElement('div')
  layer.className = CAPTURE_LAYER_CLASS
  // Presentational: the keyboard contract is the banner's status text, not a
  // viewport-sized focusable region.
  layer.setAttribute('aria-hidden', 'true')

  const banner = doc.createElement('div')
  banner.className = CAPTURE_BANNER_CLASS
  banner.setAttribute('role', 'status')
  banner.textContent = CAPTURE_BANNER_TEXT

  root.appendChild(layer)
  root.appendChild(banner)

  const highlight = createHighlightBox()
  let highlighted: Element | null = null
  let touch: TouchDrag | null = null
  let ignoreClickUntil = 0

  const clearHighlight = () => {
    highlighted = null
    highlight.hide()
  }

  const pickAt = (x: number, y: number) => {
    const el = elementAtPoint(x, y, doc)
    if (!el) return
    clearHighlight()
    lastPicked = el
    onPick(el)
  }

  const onClick = (e: MouseEvent) => {
    // A click in comment mode is the overlay's, never the app's.
    e.preventDefault()
    e.stopPropagation()
    if (performance.now() < ignoreClickUntil) return // synthetic click after a touch
    pickAt(e.clientX, e.clientY)
  }

  const onPointerMove = (e: PointerEvent) => {
    e.stopPropagation()
    if (touch && touch.id === e.pointerId) {
      const dx = e.clientX - touch.lastX
      const dy = e.clientY - touch.lastY
      touch.lastX = e.clientX
      touch.lastY = e.clientY
      if (!touch.moved && Math.hypot(e.clientX - touch.startX, e.clientY - touch.startY) > TOUCH_SLOP_PX) {
        touch.moved = true
      }
      if (touch.moved) forwardScroll(doc, e.clientX, e.clientY, -dx, -dy)
      return
    }
    if (e.pointerType === 'touch') return // touch hover would be noise

    const el = elementAtPoint(e.clientX, e.clientY, doc)
    if (el === highlighted) return
    highlighted = el
    if (el) highlight.show(el, { color: HIGHLIGHT_COLOR, width: 2, pad: 1 })
    else highlight.hide()
  }

  const onPointerLeave = () => {
    if (touch) return
    clearHighlight()
  }

  const onPointerDown = (e: PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (e.pointerType !== 'touch') return
    touch = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
    }
    try {
      layer.setPointerCapture(e.pointerId)
    } catch {
      // Pointer already released (or not capturable): the drag still works
      // through pointermove; only capture-dependent delivery is lost.
    }
  }

  const endTouch = (e: PointerEvent, pick: boolean) => {
    if (!touch || touch.id !== e.pointerId) return
    e.preventDefault()
    e.stopPropagation()
    const drag = touch
    touch = null
    ignoreClickUntil = performance.now() + CLICK_AFTER_TOUCH_MS
    if (!pick) return
    if (drag.moved) return // the drag scrolled; a tap is what picks
    pickAt(e.clientX, e.clientY)
  }

  const onPointerUp = (e: PointerEvent) => endTouch(e, true)
  const onPointerCancel = (e: PointerEvent) => endTouch(e, false)

  const onWheel = (e: WheelEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const pageHeight = doc.defaultView?.innerHeight ?? 0
    const { dx, dy } = scaledWheelDelta(e.deltaX, e.deltaY, e.deltaMode, pageHeight)
    forwardScroll(doc, e.clientX, e.clientY, dx, dy)
  }

  // Anything the layer does not otherwise use is still the overlay's: cancel
  // it so the reviewed app cannot see selection, aux clicks or a context menu.
  const block = (e: Event) => {
    e.preventDefault()
    e.stopPropagation()
  }

  layer.addEventListener('click', onClick)
  layer.addEventListener('pointermove', onPointerMove)
  layer.addEventListener('pointerdown', onPointerDown)
  layer.addEventListener('pointerup', onPointerUp)
  layer.addEventListener('pointercancel', onPointerCancel)
  layer.addEventListener('pointerleave', onPointerLeave)
  layer.addEventListener('wheel', onWheel, { passive: false })
  for (const type of ['mousedown', 'mouseup', 'dblclick', 'auxclick', 'contextmenu']) {
    layer.addEventListener(type, block)
  }
  for (const type of ['touchstart', 'touchmove']) {
    layer.addEventListener(type, block, { passive: false })
  }

  return () => {
    layer.removeEventListener('click', onClick)
    layer.removeEventListener('pointermove', onPointerMove)
    layer.removeEventListener('pointerdown', onPointerDown)
    layer.removeEventListener('pointerup', onPointerUp)
    layer.removeEventListener('pointercancel', onPointerCancel)
    layer.removeEventListener('pointerleave', onPointerLeave)
    layer.removeEventListener('wheel', onWheel)
    for (const type of ['mousedown', 'mouseup', 'dblclick', 'auxclick', 'contextmenu']) {
      layer.removeEventListener(type, block)
    }
    for (const type of ['touchstart', 'touchmove']) {
      layer.removeEventListener(type, block)
    }
    clearHighlight()
    highlight.destroy()
    layer.remove()
    banner.remove()
    touch = null
  }
}
