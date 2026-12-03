/**
 * Measure the overlay's own fixed chrome (6.7).
 *
 * The phone toolbar sits above `env(safe-area-inset-bottom)`, and the bottom
 * sheet can be shorter than its CSS cap. Neither number is knowable from JS
 * arithmetic, so both are read from the shadow root:
 *
 * - the toolbar band from a zero-width probe element whose CSS height is
 *   `var(--c11n-toolbar-offset)` (`calc(64px + env(safe-area-inset-bottom))`
 *   under the mobile media query). A custom property's computed value is a
 *   token stream (`calc(... + env(...))`), not pixels, so the probe's own
 *   `getBoundingClientRect().height` is what resolves it — that is why a probe
 *   element exists at all;
 * - the sheet height from the `.c11n-sidebar` box itself, when it is open.
 *
 * Returned zeros mean "not measurable right now" (jsdom, no sheet): callers
 * fall back to constants instead of treating 0 as a real height, so this module
 * stays pure enough to unit test with fake elements.
 */
import { MOBILE_TOOLBAR_OFFSET, type ChromeMeasurement } from './layout'

interface Measurable {
  getBoundingClientRect(): { height: number }
}

/** Height of the first matching element, or 0. */
function heightOf(root: ParentNode | null | undefined, selector: string): number {
  const element = root?.querySelector?.(selector) as Measurable | null
  if (!element || typeof element.getBoundingClientRect !== 'function') return 0
  const height = element.getBoundingClientRect().height
  return Number.isFinite(height) && height > 0 ? height : 0
}

/**
 * Read the chrome geometry. `root` is the overlay's shadow root (or any
 * parent); passing `null` yields the fallbacks, which is what a non-DOM test
 * environment gets.
 */
export function measureChrome(root: ParentNode | null | undefined): ChromeMeasurement {
  const toolbarOffset = heightOf(root, '[data-c11n-probe]')
  const sheetHeight = heightOf(root, '.c11n-sidebar')
  return {
    toolbarOffset: toolbarOffset > 0 ? Math.round(toolbarOffset) : MOBILE_TOOLBAR_OFFSET,
    sheetHeight: Math.round(sheetHeight),
  }
}

/** The overlay's shadow root, for measuring and for probes. */
export function overlayRoot(): ParentNode | null {
  const host = typeof document === 'undefined' ? null : document.getElementById('c11n-root')
  return host?.shadowRoot ?? null
}
