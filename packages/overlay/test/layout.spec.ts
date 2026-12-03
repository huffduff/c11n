import { describe, expect, it } from 'vitest'
import {
  MOBILE_BREAKPOINT,
  MOBILE_PIN_SIZE,
  MOBILE_TOOLBAR_OFFSET,
  chromeInsets,
  clampPanelPosition,
  isMobileLayout,
  keyboardInset,
  mobileSheetHeight,
  pinSizeFor,
} from '../src/lib/layout'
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

  it('sizes the sheet as a fraction of the viewport height', () => {
    expect(mobileSheetHeight(812)).toBe(Math.round(812 * 0.62))
    expect(mobileSheetHeight(0)).toBe(0)
  })

  it('reserves the toolbar only, on either layout, when the sidebar is closed', () => {
    expect(chromeInsets({ viewportWidth: 375, viewportHeight: 812, sidebarOpen: false })).toEqual({
      rightInset: 0,
      bottomInset: MOBILE_TOOLBAR_OFFSET,
    })
    expect(chromeInsets({ viewportWidth: 1280, viewportHeight: 720, sidebarOpen: false })).toEqual({
      rightInset: 0,
      bottomInset: TOOLBAR_RESERVE,
    })
  })

  it('moves the sidebar reservation to the BOTTOM on mobile (sheet, not a 320px right panel)', () => {
    const insets = chromeInsets({ viewportWidth: 375, viewportHeight: 812, sidebarOpen: true })
    // MUTATION GUARD: swapping this back to the desktop 320px right inset
    // (or a desktop-only bottom reserve) fails here.
    expect(insets.rightInset).toBe(0)
    expect(insets.bottomInset).toBe(MOBILE_TOOLBAR_OFFSET + mobileSheetHeight(812))
    expect(insets.bottomInset).toBeGreaterThan(400)
  })

  it('keeps the desktop right-hand sidebar reservation at 1280', () => {
    expect(chromeInsets({ viewportWidth: 1280, viewportHeight: 720, sidebarOpen: true })).toEqual({
      rightInset: SIDEBAR_WIDTH,
      bottomInset: TOOLBAR_RESERVE,
    })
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
