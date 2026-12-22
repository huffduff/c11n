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
 * The toolbar docks at the top or the bottom (lib/dock.ts); the pins reserve
 * its band on that edge only. The toolbar is hidden while the sidebar is open
 * (App.vue), so an open sidebar reserves no toolbar band at all.
 *
 * The mobile sidebar is a bottom sheet: `left:0; right:0; bottom:0`. Its
 * height is NOT a formula here: the sheet is capped
 * in CSS (`min(62dvh, …)`) but a short list makes it shorter, so the clamp
 * reserves the sheet's measured `getBoundingClientRect().height` (lib/chrome.ts
 * reads it from the shadow root). Likewise the toolbar band — 64px plus
 * `env(safe-area-inset-bottom)` — is measured from a probe element rather than
 * computed, so a notched phone and the CSS cannot disagree.
 */
import { PIN_SIZE, SIDEBAR_WIDTH, TOOLBAR_RESERVE } from './pins'
import type { DockEdge } from './dock'

/** Below this width the overlay switches to the phone layout (styles.css). */
export const MOBILE_BREAKPOINT = 600

/**
 * Fallback toolbar band (64px + its gaps), used only until the probe has been
 * measured. The CSS declaration of the same name is the real value:
 * `--c11n-toolbar-offset: calc(64px + env(safe-area-inset-bottom))`.
 */
export const MOBILE_TOOLBAR_OFFSET = 64

/** Touch-sized pin (styles.css `.c11n-pin` under the mobile media query). */
export const MOBILE_PIN_SIZE = 32

export function isMobileLayout(width: number): boolean {
  return width > 0 && width < MOBILE_BREAKPOINT
}

/** Edge length of a pin at this viewport width. */
export function pinSizeFor(viewportWidth: number): number {
  return isMobileLayout(viewportWidth) ? MOBILE_PIN_SIZE : PIN_SIZE
}

/** What the overlay measured about its own fixed chrome (lib/chrome.ts). */
export interface ChromeMeasurement {
  /** Rendered height of the open bottom sheet; 0 when it is closed. */
  sheetHeight: number
  /** Toolbar band incl. the safe-area inset; 0 when not measurable yet. */
  toolbarOffset: number
}

export interface ChromeInsets {
  /** Space reserved on the right by fixed chrome (the desktop sidebar). */
  rightInset: number
  /** Space reserved at the bottom by fixed chrome (bottom toolbar, mobile sheet). */
  bottomInset: number
  /** Space reserved at the top by fixed chrome (a top toolbar). */
  topInset: number
}

/**
 * Fixed chrome a pin must stay clear of. With the sidebar closed, that is the
 * toolbar band on the edge it is docked to. With it open, the toolbar is
 * hidden and only the sidebar counts: on mobile a bottom sheet (its MEASURED
 * height at the bottom), on desktop a right-hand panel (`rightInset`).
 */
export function chromeInsets(input: {
  viewportWidth: number
  sidebarOpen: boolean
  measurement: ChromeMeasurement
  toolbarEdge: DockEdge
}): ChromeInsets {
  const mobile = isMobileLayout(input.viewportWidth)
  if (input.sidebarOpen) {
    return mobile
      ? { rightInset: 0, bottomInset: Math.max(0, input.measurement.sheetHeight), topInset: 0 }
      : { rightInset: SIDEBAR_WIDTH, bottomInset: 0, topInset: 0 }
  }
  const top = input.toolbarEdge === 'top'
  const toolbar = !mobile
    ? TOOLBAR_RESERVE
    : input.measurement.toolbarOffset > 0
      ? input.measurement.toolbarOffset
      : MOBILE_TOOLBAR_OFFSET
  return {
    rightInset: 0,
    bottomInset: top ? 0 : toolbar,
    topInset: top ? toolbar : 0,
  }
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
