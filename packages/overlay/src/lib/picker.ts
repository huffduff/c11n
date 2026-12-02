/**
 * Element-picking interaction layer for comment mode (task 6.3).
 *
 * Comment mode is a transparent, full-viewport capture layer drawn inside the
 * overlay's shadow root. Events targeted at the layer are consumed by
 * `lib/global-input.ts`, whose window-capture listeners are installed at
 * overlay module init. The contract is about listener ORDER, not event phase:
 *
 * - App listeners on `window` in the CAPTURE phase that were registered
 *   BEFORE the overlay module ran do see comment-mode pointer/mouse/click/
 *   touch/wheel events, targeted at the `#c11n-root` host — and that is not
 *   rare: the proxy injects the overlay as a deferred classic script before
 *   </head>, so it runs after parser-blocking scripts and after module/deferred
 *   scripts earlier in the document, which includes the standard production
 *   Vite build (module entry in <head>) and Vite dev's @vite/client. Such a
 *   listener calling stopImmediatePropagation() starves the overlay. Accepted
 *   residual (Tom, 2026-12-02, ADR 0004).
 * - Every other app listener — on `document` in either phase, on bubble, or on
 *   `window` capture registered later — never sees those events, because the
 *   overlay's window-capture listener ends the dispatch first. (For `wheel`,
 *   whose listener is installed at mode entry, "later" means after comment
 *   mode started.) (Events on the shadow-root layer are composed, so without
 *   this the app's document-capture listeners would still fire on the
 *   retargeted host, and a document-capture stopPropagation() would starve the
 *   layer's own handlers.)
 *
 * What the layer does NOT cover: an app node whose z-index is >= the layer's
 * 2147483644 paints above it and receives the pointer directly; iframes are
 * only ever the `<iframe>` element (their documents are not inspected); and
 * `document.elementsFromPoint()` omits `pointer-events:none` elements, so the
 * ring anchors to the nearest element that can be hit.
 *
 * Deliberately thin: all state decisions live in the comments store; this
 * module owns the picker's state machine and the pure helpers worth
 * unit-testing.
 *
 * Scrolling has to be forwarded by hand: the wheel is over the layer, not the
 * app, so the browser's own scroll-into-view of the nearest scroll container
 * under the pointer would target the layer's ancestors instead. The wheel
 * delta is resolved PER AXIS to the nearest scrollable ancestor that can still
 * move in that direction, falling through to the next one (and finally the
 * document scroller) at a container edge. Touch: a one-finger drag past a
 * small threshold scrolls (same forwarding), a tap picks; two fingers are left
 * to the browser (pinch-zoom). Limits: rubber-banding and momentum are not
 * emulated, and the forwarding is synchronous per event (no smooth-scroll
 * easing).
 */
import { createHighlightBox, overlayRoot } from './highlight'
import { acquirePointerSession, clearPointerSession } from './global-input'
import { isImeComposing } from './keys'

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
 * the overlay host first (shadow content is not exposed to the light DOM) and
 * omits `pointer-events:none` elements — so the ring anchors to the nearest
 * element that can actually be hit. An iframe is reported as the `<iframe>`
 * element itself; its document is never inspected.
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
 *
 * Residual: `c` is swallowed while the reviewer types inside a CLOSED shadow
 * root or an iframe. Focus there is reported to `document.activeElement` as
 * the host / the `<iframe>` element, never as the text control, so no focus
 * heuristic can tell typing from a bare key. Open shadow roots (including the
 * overlay's own) are crossed correctly by focusedElement().
 */
export function isCommentShortcut(e: KeyboardEvent, doc: Document = document): boolean {
  if (isImeComposing(e)) return false // IME composition in progress
  if (e.key.toLowerCase() !== 'c') return false
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false
  return !isTypingTarget(focusedElement(doc))
}

/** Wheel delta in CSS px, honouring DOM_DELTA_LINE / DOM_DELTA_PAGE. */
export function scaledWheelDelta(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  pageWidth: number,
  pageHeight: number,
): { dx: number; dy: number } {
  if (deltaMode === 1) return { dx: deltaX * LINE_HEIGHT_PX, dy: deltaY * LINE_HEIGHT_PX }
  if (deltaMode === 2) {
    // Both axes scale by their own page dimension: a page-scroll deltaX is one
    // viewport WIDE, not one viewport tall.
    return {
      dx: deltaX * (pageWidth > 0 ? pageWidth : 800),
      dy: deltaY * (pageHeight > 0 ? pageHeight : 800),
    }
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

/** True when `el` is scrollable along `axis` and not already at the edge `delta` moves toward. */
export function canScroll(el: Element, axis: 'x' | 'y', delta: number): boolean {
  if (!isScrollable(el, axis)) return false
  if (delta === 0) return true
  if (axis === 'y') {
    return delta > 0
      ? el.scrollTop + el.clientHeight < el.scrollHeight - 1
      : el.scrollTop > 0
  }
  return delta > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0
}

/**
 * The nearest ancestor of `el` (light-DOM walk) that can take a delta of
 * `delta` along `axis`, or null for the document scroller.
 *
 * A container that is scrollable but already at the edge in that direction is
 * skipped, so the wheel chains to the next scrollable ancestor exactly like
 * native scrolling would. Axes are resolved independently: a vertical-only
 * container never absorbs a horizontal delta.
 */
export function scrollTargetForAxis(
  el: Element | null,
  axis: 'x' | 'y',
  delta: number,
  doc: Document = document,
): Element | null {
  let node: Element | null = el
  while (node && node !== doc.documentElement && node !== doc.body) {
    if (canScroll(node, axis, delta)) return node
    node = node.parentElement
  }
  return null
}

/**
 * Forward one scroll delta to the elements under the point: x and y are routed
 * separately, so a diagonal wheel moves a horizontal container and the page
 * (or two nested containers) independently. Anything no element can take goes
 * to the document scroller.
 */
export function forwardScroll(doc: Document, x: number, y: number, dx: number, dy: number): void {
  const el = elementAtPoint(x, y, doc)
  const targetX = dx !== 0 ? scrollTargetForAxis(el, 'x', dx, doc) : null
  const targetY = dy !== 0 ? scrollTargetForAxis(el, 'y', dy, doc) : null

  // One call when both axes land on the same element (the common case), so a
  // scroll listener sees a single scrollBy and not two.
  if (dx !== 0 && dy !== 0 && targetX && targetX === targetY) {
    targetX.scrollBy(dx, dy)
    return
  }
  if (dx !== 0) {
    if (targetX) targetX.scrollBy(dx, 0)
    else doc.defaultView?.scrollBy(dx, 0)
  }
  if (dy !== 0) {
    if (targetY) targetY.scrollBy(0, dy)
    else doc.defaultView?.scrollBy(0, dy)
  }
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
  // A second finger turns the gesture into a pinch: no scroll forwarding and
  // no synthetic click; the browser zooms (styles.css `touch-action:pinch-zoom`).
  let pinching = false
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

  // The dispatcher in global-input.ts has already stopped propagation and
  // cancelled the default action for these events; these functions are the
  // picker's logic only.
  const onClick = (e: MouseEvent) => {
    if (performance.now() < ignoreClickUntil) return // synthetic click after a touch
    pickAt(e.clientX, e.clientY)
  }

  const onPointerMove = (e: PointerEvent) => {
    if (touch && touch.id === e.pointerId) {
      if (pinching) return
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

  /**
   * The ring clears when the pointer leaves the layer. pointerout is bound
   * DIRECTLY to the layer: pointerout IS composed, but Chromium only
   * dispatches a composed boundary event when the pointer crosses a shadow
   * boundary. Moving layer -> toolbar keeps both target and relatedTarget
   * inside the same shadow tree, so no boundary is crossed and the
   * window-capture listener never sees the event (verified over CDP: the
   * layer gets `pointerout` with the toolbar as relatedTarget; the window
   * listener sees nothing). RelatedTarget outside the layer — the toolbar, a
   * pin, another document, or null when the pointer leaves the window — means
   * nothing is hovered any more.
   */
  const onPointerOut = (e: PointerEvent) => {
    if (touch) return
    const next = e.relatedTarget as Node | null
    // Moving between the layer and something it contains is not leaving.
    if (next && next instanceof Node && layer.contains(next)) return
    clearHighlight()
  }
  layer.addEventListener('pointerout', onPointerOut)

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return
    if (touch) {
      // A second finger: a pinch, not a second drag. Keep the first drag where
      // it was and stop forwarding until the gesture ends.
      pinching = true
      return
    }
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
    const drag = touch
    touch = null
    pinching = false
    ignoreClickUntil = performance.now() + CLICK_AFTER_TOUCH_MS
    if (!pick) return
    if (drag.moved) return // the drag scrolled; a tap is what picks
    pickAt(e.clientX, e.clientY)
  }

  const onPointerUp = (e: PointerEvent) => endTouch(e, true)
  const onPointerCancel = (e: PointerEvent) => endTouch(e, false)

  const onWheel = (e: WheelEvent) => {
    const pageWidth = doc.defaultView?.innerWidth ?? 0
    const pageHeight = doc.defaultView?.innerHeight ?? 0
    const { dx, dy } = scaledWheelDelta(e.deltaX, e.deltaY, e.deltaMode, pageWidth, pageHeight)
    forwardScroll(doc, e.clientX, e.clientY, dx, dy)
  }

  /** Dispatch the events the picker has logic for; everything else is just consumed. */
  const onCaptureEvent = (e: Event) => {
    switch (e.type) {
      case 'click':
        return onClick(e as MouseEvent)
      case 'pointermove':
        return onPointerMove(e as PointerEvent)
      case 'pointerdown':
        return onPointerDown(e as PointerEvent)
      case 'pointerup':
        return onPointerUp(e as PointerEvent)
      case 'pointercancel':
        return onPointerCancel(e as PointerEvent)
      // Belt and braces: pointerout from the shadow root does not reach a
      // window listener when the pointer stays inside the shadow tree (see
      // onPointerOut above — the layer listener above is what runs); where
      // the pointer crosses a shadow boundary and it does reach us, this
      // keeps the app from seeing it and clears the ring.
      case 'pointerout':
        return onPointerOut(e as PointerEvent)
      case 'wheel':
        return onWheel(e as WheelEvent)
      default:
        return // mousedown/up, contextmenu, auxclick, dblclick, touch*, …
    }
  }

  const session = { layer, handle: onCaptureEvent }
  acquirePointerSession(session)

  return () => {
    // Only clear the session we installed; a later startPicking owns the slot
    // (and its own cleanup is the one that removes the wheel listener).
    clearPointerSession(session)
    clearHighlight()
    highlight.destroy()
    layer.remove()
    banner.remove()
    touch = null
    pinching = false
  }
}
