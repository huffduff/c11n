import { expect, test, type Locator, type Page } from '@playwright/test'
import { createUser, resetData, signInAs } from '../fixtures'

/**
 * 6.7 — the overlay on a phone.
 *
 * Runs at 375×812 with mobile emulation (viewport, hasTouch, isMobile, DPR 3)
 * for BOTH fixtures: the demo app and the realworld target. It runs twice per
 * fixture: once in the fixture's Chromium project and once in the
 * `<fixture>-webkit` project, which is `devices['iPhone 13']` with WebKit as
 * the engine (playwright.config.ts). The `test.use` below keeps the 375×812
 * box in both — the iPhone 13 descriptor's 390×664 viewport is overridden —
 * so the same geometry is asserted on both engines. It never asserts on the
 * reviewed app's own DOM — only on the overlay chrome — so the same script is
 * meaningful on either upstream.
 *
 * Real iOS Safari keyboard behaviour is still not covered: the keyboard
 * offset this spec sees is the visualViewport resize driven here, not a real
 * keyboard.
 *
 * The flow is the client's: sign in, open the toolbar, enter comment mode by
 * TAP (not `c`), tap something, write, save, open the sheet, open the thread.
 * Every panel has to be fully inside the viewport, the sheet replaces the
 * toolbar while it is open, and the overlay must not create horizontal page
 * scroll.
 */

test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 })

test.beforeEach(async () => {
  await resetData()
})

async function signedIn(page: Page): Promise<void> {
  const user = await createUser(undefined, 'Mobile Layout')
  await signInAs(page, user.email)
  await page.locator('.c11n-toolbar').waitFor()
}

async function viewport(page: Page): Promise<{ width: number; height: number }> {
  return page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  }))
}

interface Box {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Poll until the element's box is identical across two consecutive reads.
 * The overlay re-renders pins on realtime echoes and re-clamps them from
 * tracker frames, and the sheet slides in with a transform, so a single
 * `boundingBox()` can catch an element mid-update. No fixed sleeps and no
 * `getAnimations()`: "settled" is measured, not assumed.
 */
async function stableBox(locator: Locator, what: string): Promise<Box> {
  let previous: Box | null = null
  let current: Box | null = null
  await expect
    .poll(
      async () => {
        current = await locator.boundingBox()
        if (!current) {
          previous = null
          return false
        }
        const same =
          previous !== null &&
          Math.abs(current.x - previous.x) < 0.5 &&
          Math.abs(current.y - previous.y) < 0.5 &&
          Math.abs(current.width - previous.width) < 0.5 &&
          Math.abs(current.height - previous.height) < 0.5
        previous = current
        return same
      },
      { message: `${what} box is stable`, timeout: 10_000 },
    )
    .toBe(true)
  return current!
}

/** Whole box inside the paintable viewport, allowing a 1px rounding slack. */
async function expectInside(page: Page, locator: Locator, what: string): Promise<Box> {
  await expect(locator, `${what} is visible`).toBeVisible()
  const box = await stableBox(locator, what)
  const vp = await viewport(page)
  expect(box.x, `${what} left edge`).toBeGreaterThanOrEqual(-1)
  expect(box.y, `${what} top edge`).toBeGreaterThanOrEqual(-1)
  expect(box.x + box.width, `${what} right edge`).toBeLessThanOrEqual(vp.width + 1)
  expect(box.y + box.height, `${what} bottom edge`).toBeLessThanOrEqual(vp.height + 1)
  return box
}

/** Every tappable control is a real touch target. */
async function expectTouchTarget(locator: Locator, what: string): Promise<void> {
  const box = await stableBox(locator, what)
  expect(box.width, `${what} width >= 44px`).toBeGreaterThanOrEqual(44)
  expect(box.height, `${what} height >= 44px`).toBeGreaterThanOrEqual(44)
}

/** Tap a stable app link (nav/header) — present on both fixtures, unlike a
 *  transient feed item that a failed API call can replace mid-test. */
async function tapStableAppElement(page: Page): Promise<void> {
  const point = await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll('nav a[href], header a[href], a[href]'))
    for (const el of candidates) {
      const r = el.getBoundingClientRect()
      if (r.width > 20 && r.height > 10 && r.top >= 8 && r.bottom <= innerHeight - 80 && r.left >= 0 && r.right <= innerWidth) {
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      }
    }
    return null
  })
  expect(point, 'a stable app link to comment on').not.toBeNull()
  await page.touchscreen.tap(Math.round(point!.x), Math.round(point!.y))
}

test.describe('6.7 mobile overlay', () => {
  test('comment a point, save it, then open the sheet and the thread inside the viewport', async ({ page }) => {
    await signedIn(page)

    // Toolbar: on screen, all controls touch-sized, no horizontal overflow.
    const toolbar = page.locator('.c11n-toolbar')
    await expectInside(page, toolbar, 'toolbar')
    await expectTouchTarget(page.locator('.c11n-mode-toggle'), 'comment-mode toggle')
    await expectTouchTarget(page.locator('.c11n-sidebar-toggle'), 'sidebar toggle')

    // Comment mode by TAP, then tap the app (not overlay chrome). The capture
    // layer picks the element underneath.
    await page.locator('.c11n-mode-toggle').tap()
    await expect(page.locator('.c11n-capture-layer')).toBeVisible()
    await expect(page.locator('.c11n-mode-banner')).toBeVisible()

    const vp = await viewport(page)
    await tapStableAppElement(page)

    const composer = page.locator('.c11n-composer')
    await expect(composer).toBeVisible()
    const composerBox = await expectInside(page, composer, 'composer')
    // The keyboard-aware offset must not push it off the bottom.
    expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(vp.height)

    await page.locator('.c11n-composer-text').fill('Mobile review comment')
    await page.locator('.c11n-composer-save').tap()
    await expect(page.locator('.c11n-pin')).toHaveCount(1)
    await expectInside(page, page.locator('.c11n-pin'), 'pin')

    // The sheet: full-width, on the bottom edge, scrollable and closeable. The
    // slide-in is a transform animation; stableBox polls until the box stops
    // moving, so no getAnimations() and no fixed sleep.
    await page.locator('.c11n-sidebar-toggle').tap()
    const sheet = page.locator('.c11n-sidebar')
    await expect(sheet).toBeVisible()
    const sheetBox = await expectInside(page, sheet, 'sidebar sheet')
    expect(sheetBox.width, 'the sheet spans the viewport width').toBeGreaterThanOrEqual(vp.width - 16)
    expect(sheetBox.y, 'a bottom sheet, not a full-height right panel').toBeGreaterThan(vp.height * 0.25)
    expect(Math.round(sheetBox.y + sheetBox.height), 'the sheet sits on the bottom edge').toBe(vp.height)
    // The toolbar is hidden while the sheet is open; the sheet's own close
    // button is the way back, and it is a touch target.
    await expect(toolbar, 'no toolbar while the sheet is open').toHaveCount(0)
    await expectTouchTarget(page.locator('.c11n-sidebar-close'), 'sheet close')
    await page.locator('.c11n-sidebar-close').tap()
    await expect(sheet).toHaveCount(0)
    await expectInside(page, toolbar, 'toolbar after the sheet closes')

    // Thread popover from the pin: inside the viewport AND above the toolbar
    // band, so the toolbar stays visible and tappable while a thread is open.
    const pin = page.locator('.c11n-pin')
    await expect(pin, `pin style: ${await pin.getAttribute('style')}`).toBeVisible()
    await pin.tap()
    const popover = page.locator('.c11n-popover')
    const popoverBox = await expectInside(page, popover, 'thread popover')
    const popoverToolbar = await expectInside(page, page.locator('.c11n-sidebar-toggle'), 'toolbar toggle with a thread open')
    expect(popoverBox.y + popoverBox.height, 'the popover sits above the toolbar band').toBeLessThanOrEqual(
      popoverToolbar.y + 1,
    )
    // "Tappable" means the point at the button's centre hits the button, not
    // the popover layered above it (the overlay lives in a shadow root, so the
    // hit test is taken there).
    const hitsToolbar = await page.evaluate(() => {
      const host = document.getElementById('c11n-root')
      const root = host?.shadowRoot
      const button = root?.querySelector('.c11n-sidebar-toggle')
      if (!root || !button) return false
      const r = button.getBoundingClientRect()
      const top = root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return top === button || button.contains(top)
    })
    expect(hitsToolbar, 'the toolbar toggle is the topmost element at its centre').toBe(true)
    await page.locator('.c11n-popover-close').tap()
    await expect(page.locator('.c11n-popover')).toHaveCount(0)

    // The overlay must not make the reviewed page scroll sideways.
    const widths = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }))
    expect(widths.scroll, 'no horizontal page scroll from the overlay').toBeLessThanOrEqual(widths.client)
  })
})
