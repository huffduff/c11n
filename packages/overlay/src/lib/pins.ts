/**
 * Pin placement math.
 *
 * A pin is drawn just outside the anchored element's top-right corner. For a
 * full-width element (a hero band, a footer) `right + gap` lands at or past the
 * viewport edge, and the pin is unreachable. clampPin() keeps it fully inside
 * the viewport, with a margin, while reserving the fixed overlay chrome on the
 * right (the open sidebar) and along the bottom (the toolbar) — a pin under
 * either is just as lost as one off-screen.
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
  /** Extra space reserved at the bottom by fixed chrome (the toolbar). */
  bottomInset?: number
}

/** .c11n-pin is 22×22 (styles.css). */
export const PIN_SIZE = 22
/** Space between the element's edge and the pin. */
export const PIN_GAP = 4
/** Breathing room from the viewport edge. */
export const PIN_MARGIN = 4
/** .c11n-sidebar width (styles.css). */
export const SIDEBAR_WIDTH = 320
/** The toolbar is bottom:16, ~34px tall; keep pins out from under it. */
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

  const maxLeft = options.viewportWidth - margin - (options.rightInset ?? 0) - size
  const maxTop = options.viewportHeight - margin - (options.bottomInset ?? 0) - size

  // Math.max keeps the floor authoritative on a viewport too small for both
  // insets (375px with the 320px sidebar open still has 55px to work with).
  const left = Math.min(Math.max(rect.right + gap, margin), Math.max(maxLeft, margin))
  const top = Math.min(Math.max(rect.top - gap, margin), Math.max(maxTop, margin))

  return { left, top }
}
