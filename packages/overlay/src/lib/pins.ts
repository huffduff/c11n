/**
 * Pin placement math.
 *
 * A pin is drawn just outside the anchored element's top-right corner. For a
 * full-width element (a hero band, a footer) `right + gap` lands at or past the
 * viewport edge, and the pin is unreachable. clampPin() keeps it fully inside
 * the viewport, with a margin, while reserving the fixed overlay chrome on the
 * right (the open sidebar) and along the toolbar's edge (top or bottom, see
 * lib/dock.ts) — a pin under either is just as lost as one off-screen.
 *
 * Pure on purpose: jsdom has no layout, so the numbers are unit-tested here and
 * the browser e2e (ADR 0007) proves the pins actually land on screen.
 */

export interface RectLike {
  left: number
  top: number
  right: number
  width: number
  height: number
  bottom: number
}

export interface PinPlacement {
  left: number
  top: number
}

export interface PinClampOptions {
  viewportWidth: number
  viewportHeight: number
  /** Pin edge length in CSS px (matches .c11n-pin). */
  pinSize?: number
  /** Distance kept from every boundary, in CSS px. */
  margin?: number
  /** Gap between the element's right edge and the pin, in CSS px. */
  gap?: number
  /** Extra space reserved on the right by fixed chrome (the open sidebar). */
  rightInset?: number
  /** Extra space reserved at the bottom by fixed chrome (a bottom toolbar). */
  bottomInset?: number
  /** Extra space reserved at the top by fixed chrome (a top toolbar). */
  topInset?: number
}

/** .c11n-pin is 22×22 (styles.css). */
export const PIN_SIZE = 22
/** Space between the element's edge and the pin. */
export const PIN_GAP = 4

/** The box `position: fixed` overlay elements are painted in. */
export interface ViewportSize {
  width: number
  height: number
}

/**
 * The paintable viewport: where a `position: fixed` pin can actually be seen,
 * with the scrollbar gutter excluded (window.innerWidth includes it).
 *
 * Standards mode: documentElement.clientWidth/clientHeight.
 *
 * Quirks mode (no doctype on the reviewed page, `compatMode === 'BackCompat'`)
 * is the exception: there documentElement.clientHeight is the DOCUMENT height,
 * not the viewport — measured in Chromium at 2000px on a scrolling page in a
 * 437px window. A pin clamped to that lands far below the fold and is never
 * hidden, because the "outside the viewport" test uses the same bogus height.
 * In quirks mode the body element is the viewport box, so body.client* is the
 * right pair (measured: body 437px, body width equal to the layout viewport).
 *
 * Not visualViewport: it shrinks under pinch-zoom while the fixed pins stay
 * anchored to the layout viewport, so a zoomed pin would be clamped against a
 * box it is not painted in. innerWidth/innerHeight are the last resort for a
 * document whose element reports 0 (detached, or jsdom without layout); they
 * include the scrollbar gutter, so they are a fallback, never the first
 * choice.
 */
export function paintableViewport(doc: Document): ViewportSize {
  const el = doc.compatMode === 'BackCompat' ? doc.body : doc.documentElement
  const view = doc.defaultView
  return {
    width: el?.clientWidth || view?.innerWidth || 0,
    height: el?.clientHeight || view?.innerHeight || 0,
  }
}

/** Breathing room from the viewport edge. */
export const PIN_MARGIN = 4
/** .c11n-sidebar width (styles.css). */
export const SIDEBAR_WIDTH = 320
/** The toolbar is 16px from its edge, ~34px tall; keep pins out from under it. */
export const TOOLBAR_RESERVE = 56

/**
 * Place the pin for `rect`, or return null when the anchor is entirely outside
 * the viewport (nothing sensible to point at — hide the pin rather than glue it
 * to an edge).
 */
export function clampPin(rect: RectLike, options: PinClampOptions): PinPlacement | null {
  const size = options.pinSize ?? PIN_SIZE
  const margin = options.margin ?? PIN_MARGIN
  const gap = options.gap ?? PIN_GAP

  if (
    rect.right < 0 ||
    rect.bottom < 0 ||
    rect.left > options.viewportWidth ||
    rect.top > options.viewportHeight
  ) {
    return null
  }

  const minTop = margin + (options.topInset ?? 0)
  const maxLeft = options.viewportWidth - margin - (options.rightInset ?? 0) - size
  const maxTop = options.viewportHeight - margin - (options.bottomInset ?? 0) - size

  // Math.max keeps the floor authoritative on a viewport too small for both
  // insets (375px with the 320px sidebar open still has 55px to work with).
  const left = Math.min(Math.max(rect.right + gap, margin), Math.max(maxLeft, margin))
  const top = Math.min(Math.max(rect.top - gap, minTop), Math.max(maxTop, minTop))

  return { left, top }
}
