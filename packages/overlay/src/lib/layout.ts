/**
 * Small-screen layout math (6.7).
 *
 * Pure on purpose — jsdom has no layout, so the numbers are unit-tested here
 * and the mobile e2e proves the result on a real 375px viewport. The CSS that
 * paints the mobile chrome lives in styles.css; this module is the single
 * source of the breakpoint and the geometry both sides must agree on (a pin
 * clamp that still reserved a 320px right sidebar on a phone would hide pins
 * under a sheet that is actually at the bottom).
 *
 * The mobile sidebar is a bottom sheet: `left:0; right:0`, clear of the
 * toolbar at the bottom, `MOBILE_SHEET_FRACTION` of the viewport tall. Pins
 * therefore keep their right edge free (rightInset 0) and reserve the sheet's
 * height plus the toolbar offset at the bottom.
 */
import { PIN_SIZE, SIDEBAR_WIDTH, TOOLBAR_RESERVE } from './pins'

/** Below this width the overlay switches to the phone layout (styles.css). */
export const MOBILE_BREAKPOINT = 600

/** Mobile toolbar height plus its 8px gaps: a sheet sits above this band. */
export const MOBILE_TOOLBAR_OFFSET = 64

/** Touch-sized pin (styles.css `.c11n-pin` under the mobile media query). */
export const MOBILE_PIN_SIZE = 32

/** Share of the viewport height the sidebar sheet may occupy. */
export const MOBILE_SHEET_FRACTION = 0.62

export function isMobileLayout(width: number): boolean {
  return width > 0 && width < MOBILE_BREAKPOINT
}

/** Height of the mobile sidebar sheet for a given viewport. */
export function mobileSheetHeight(viewportHeight: number): number {
  return Math.max(0, Math.round(viewportHeight * MOBILE_SHEET_FRACTION))
}

/** Edge length of a pin at this viewport width. */
export function pinSizeFor(viewportWidth: number): number {
  return isMobileLayout(viewportWidth) ? MOBILE_PIN_SIZE : PIN_SIZE
}

export interface ChromeInsets {
  /** Space reserved on the right by fixed chrome (the desktop sidebar). */
  rightInset: number
  /** Space reserved at the bottom by fixed chrome (toolbar, mobile sheet). */
  bottomInset: number
}

/**
 * Fixed chrome a pin must stay clear of. On mobile the sidebar is at the
 * bottom, so its reservation moves to `bottomInset`; on desktop it is a
 * right-hand panel, so it stays `rightInset`. The sheet starts above the
 * toolbar, so its reservation is the sheet height PLUS the toolbar band.
 */
export function chromeInsets(input: {
  viewportWidth: number
  viewportHeight: number
  sidebarOpen: boolean
}): ChromeInsets {
  const mobile = isMobileLayout(input.viewportWidth)
  const toolbar = mobile ? MOBILE_TOOLBAR_OFFSET : TOOLBAR_RESERVE
  if (!input.sidebarOpen) return { rightInset: 0, bottomInset: toolbar }
  if (mobile) {
    return { rightInset: 0, bottomInset: toolbar + mobileSheetHeight(input.viewportHeight) }
  }
  return { rightInset: SIDEBAR_WIDTH, bottomInset: toolbar }
}

/**
 * Keep a panel (composer / thread popover) fully inside the paintable
 * viewport. Floating-ui's `shift` handles the anchor-relative case, but on a
 * viewport narrower than the panel the clamp still has to be structural: this
 * never returns a negative left/top, and it prefers the margin over the right
 * edge when the panel cannot fit.
 */
export function clampPanelPosition(
  x: number,
  y: number,
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { x: number; y: number } {
  const maxX = Math.max(margin, viewport.width - margin - panel.width)
  const maxY = Math.max(margin, viewport.height - margin - panel.height)
  return {
    x: Math.min(Math.max(x, margin), maxX),
    y: Math.min(Math.max(y, margin), maxY),
  }
}

export interface VisualViewportBox {
  offsetTop: number
  height: number
}

/**
 * How much of the layout viewport is covered at the bottom by the on-screen
 * keyboard (or any other visual-viewport shrink). `position: fixed` is laid
 * out in the layout viewport, so a composer pinned to its bottom would sit
 * under the keyboard; a panel adds this many pixels to its `bottom` offset.
 *
 * It is `innerHeight - (offsetTop + height)`, not `innerHeight - height`:
 * when the browser scrolls the layout viewport up to reveal a focused input,
 * the visual viewport's offsetTop grows and the two stop being equal.
 */
export function keyboardInset(layoutViewportHeight: number, visual?: VisualViewportBox | null): number {
  if (!visual) return 0
  const visibleBottom = visual.offsetTop + visual.height
  return Math.max(0, Math.round(layoutViewportHeight - visibleBottom))
}
