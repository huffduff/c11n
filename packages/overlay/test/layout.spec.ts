import { describe, expect, it } from 'vitest'
import {
  MOBILE_BREAKPOINT,
  MOBILE_PIN_SIZE,
  MOBILE_TOOLBAR_OFFSET,
  chromeInsets,
  clampPanelPosition,
  isMobileLayout,
  keyboardInset,
  pinSizeFor,
} from '../src/lib/layout'
import { measureChrome } from '../src/lib/chrome'
import { PIN_SIZE, SIDEBAR_WIDTH, TOOLBAR_RESERVE } from '../src/lib/pins'

describe('small-screen layout math (6.7)', () => {
  it('switches at the 600px breakpoint', () => {
    expect(MOBILE_BREAKPOINT).toBe(600)
    expect(isMobileLayout(375)).toBe(true)
    expect(isMobileLayout(599)).toBe(true)
    expect(isMobileLayout(600)).toBe(false)
    expect(isMobileLayout(1280)).toBe(false)
    expect(isMobileLayout(0)).toBe(false) // no layout measured yet
  })

  it('uses a touch-sized pin only on mobile', () => {
    expect(pinSizeFor(375)).toBe(MOBILE_PIN_SIZE)
    expect(pinSizeFor(375)).toBeGreaterThanOrEqual(32)
    expect(pinSizeFor(1280)).toBe(PIN_SIZE)
  })

  it('reserves the MEASURED toolbar band (safe-area inset included)', () => {
    expect(
      chromeInsets({ viewportWidth: 375, sidebarOpen: false, measurement: { sheetHeight: 0, toolbarOffset: 78 }, toolbarEdge: 'bottom' }),
    ).toEqual({ rightInset: 0, bottomInset: 78, topInset: 0 })
    // A notch adds to the band; the CSS probe is the only place that knows.
    expect(
      chromeInsets({ viewportWidth: 375, sidebarOpen: false, measurement: { sheetHeight: 0, toolbarOffset: 98 }, toolbarEdge: 'bottom' })
        .bottomInset,
    ).toBe(98)
    // Not measured yet (first frame, jsdom) -> the CSS fallback constant.
    expect(
      chromeInsets({ viewportWidth: 375, sidebarOpen: false, measurement: { sheetHeight: 0, toolbarOffset: 0 }, toolbarEdge: 'bottom' })
        .bottomInset,
    ).toBe(MOBILE_TOOLBAR_OFFSET)
    expect(
      chromeInsets({ viewportWidth: 1280, sidebarOpen: false, measurement: { sheetHeight: 0, toolbarOffset: 0 }, toolbarEdge: 'bottom' }),
    ).toEqual({ rightInset: 0, bottomInset: TOOLBAR_RESERVE, topInset: 0 })
  })

  it('moves the sidebar reservation to the BOTTOM on mobile (sheet, not a 320px right panel)', () => {
    // The sheet is shorter than its CSS cap here (few comments): the clamp must
    // reserve what is actually painted, not 62% of the viewport.
    const insets = chromeInsets({ viewportWidth: 375, sidebarOpen: true, measurement: { sheetHeight: 340, toolbarOffset: 72 }, toolbarEdge: 'bottom' })
    // MUTATION GUARD: swapping this back to the desktop 320px right inset
    // (or a viewport-fraction formula) fails here.
    expect(insets.rightInset).toBe(0)
    expect(insets.bottomInset).toBe(340)
    expect(insets.bottomInset).toBeLessThan(0.62 * 812)
  })

  it('keeps the desktop right-hand sidebar reservation at 1280', () => {
    expect(
      chromeInsets({ viewportWidth: 1280, sidebarOpen: true, measurement: { sheetHeight: 0, toolbarOffset: 0 }, toolbarEdge: 'bottom' }),
    ).toEqual({ rightInset: SIDEBAR_WIDTH, bottomInset: 0, topInset: 0 })
  })

  it('an open sidebar hides the toolbar, so its band is not reserved on either edge', () => {
    for (const toolbarEdge of ['top', 'bottom'] as const) {
      expect(
        chromeInsets({ viewportWidth: 1280, sidebarOpen: true, measurement: { sheetHeight: 0, toolbarOffset: 0 }, toolbarEdge }),
      ).toEqual({ rightInset: SIDEBAR_WIDTH, bottomInset: 0, topInset: 0 })
      expect(
        chromeInsets({ viewportWidth: 375, sidebarOpen: true, measurement: { sheetHeight: 340, toolbarOffset: 78 }, toolbarEdge }),
      ).toEqual({ rightInset: 0, bottomInset: 340, topInset: 0 })
    }
  })

  it('a top toolbar moves the band to the top; the mobile sheet then sits on the bottom edge', () => {
    expect(
      chromeInsets({ viewportWidth: 1280, sidebarOpen: false, measurement: { sheetHeight: 0, toolbarOffset: 0 }, toolbarEdge: 'top' }),
    ).toEqual({ rightInset: 0, bottomInset: 0, topInset: TOOLBAR_RESERVE })
    expect(
      chromeInsets({ viewportWidth: 375, sidebarOpen: false, measurement: { sheetHeight: 0, toolbarOffset: 78 }, toolbarEdge: 'top' }),
    ).toEqual({ rightInset: 0, bottomInset: 0, topInset: 78 })
  })

  it('measures the probe height and the rendered sheet box', () => {
    const root = {
      querySelector(selector: string) {
        if (selector === '[data-c11n-probe]') return { getBoundingClientRect: () => ({ height: 84.4 }) }
        if (selector === '.c11n-sidebar') return { getBoundingClientRect: () => ({ height: 431.6 }) }
        return null
      },
    } as unknown as ParentNode
    expect(measureChrome(root)).toEqual({ toolbarOffset: 84, sheetHeight: 432 })
    // No DOM: fall back to the constant and treat the sheet as closed.
    expect(measureChrome(null)).toEqual({ toolbarOffset: MOBILE_TOOLBAR_OFFSET, sheetHeight: 0 })
  })

  it('clamps a panel fully inside the viewport', () => {
    const viewport = { width: 375, height: 812 }
    const panel = { width: 260, height: 180 }
    expect(clampPanelPosition(12, 34, panel, viewport)).toEqual({ x: 12, y: 34 })
    expect(clampPanelPosition(360, 700, panel, viewport)).toEqual({ x: 375 - 8 - 260, y: 812 - 8 - 180 })
    expect(clampPanelPosition(-40, -10, panel, viewport)).toEqual({ x: 8, y: 8 })
  })

  it('pins a too-large panel to the margin instead of a negative edge', () => {
    expect(
      clampPanelPosition(100, 100, { width: 400, height: 900 }, { width: 375, height: 812 }),
    ).toEqual({ x: 8, y: 8 })
  })

  it('turns a visual-viewport shrink into the keyboard offset', () => {
    // Keyboard open, layout viewport not scrolled: 812 -> 500 visible.
    expect(keyboardInset(812, { offsetTop: 0, height: 500 })).toBe(312)
    // The browser scrolled the layout viewport up by 100px to reveal the field.
    expect(keyboardInset(812, { offsetTop: 100, height: 500 })).toBe(212)
    // No keyboard (or no visualViewport in this browser): zero.
    expect(keyboardInset(812, { offsetTop: 0, height: 812 })).toBe(0)
    expect(keyboardInset(812, null)).toBe(0)
    // A visual viewport taller than the layout viewport (pinch-zoomed out)
    // must not produce a negative bottom offset.
    expect(keyboardInset(812, { offsetTop: 0, height: 900 })).toBe(0)
  })
})
