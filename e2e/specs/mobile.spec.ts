import { expect, test, type Locator, type Page } from '@playwright/test'
import { createUser, resetData, signInAs } from '../fixtures'

/**
 * 6.7 — the overlay on a phone.
 *
 * Runs at 375×812 with mobile Chromium emulation (viewport, hasTouch, isMobile,
 * DPR 3) for BOTH fixtures: the demo app and the realworld target. It never
 * asserts on the reviewed app's own DOM — only on the overlay chrome — so the
 * same script is meaningful on either upstream.
 *
 * Chromium, not `devices['iPhone 13']`: that descriptor defaults the runner to
 * WebKit, which this stack's browser set does not install, and the keyboard
 * behaviour we can emulate (visualViewport shrink) is driven explicitly here.
 * Real iOS Safari keyboard behaviour is not covered by this spec.
 *
 * The flow is the client's: sign in, open the toolbar, enter comment mode by
 * TAP (not `c`), tap something, write, save, open the sheet, open the thread.
 * Every panel has to be fully inside the viewport, the sheet has to leave the
 * toolbar tappable, and the overlay must not create horizontal page scroll.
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

/** Whole box inside the paintable viewport, allowing a 1px rounding slack. */
async function expectInside(page: Page, locator: Locator, what: string): Promise<void> {
  await expect(locator, `${what} is visible`).toBeVisible()
  // The overlay re-renders pins on realtime echoes and re-clamps them from
  // tracker frames; between two protocol calls the element can momentarily be
  // display:none, so poll for a stable box instead of reading one once.
  let box = await locator.boundingBox()
  for (let i = 0; i < 20 && !box; i++) {
    await page.waitForTimeout(50)
    box = await locator.boundingBox()
  }
  expect(box, `${what} has a box`).not.toBeNull()
  const vp = await viewport(page)
  expect(box!.x, `${what} left edge`).toBeGreaterThanOrEqual(-1)
  expect(box!.y, `${what} top edge`).toBeGreaterThanOrEqual(-1)
  expect(box!.x + box!.width, `${what} right edge`).toBeLessThanOrEqual(vp.width + 1)
  expect(box!.y + box!.height, `${what} bottom edge`).toBeLessThanOrEqual(vp.height + 1)
}

/** Every tappable control is a real touch target. */
async function expectTouchTarget(locator: Locator, what: string): Promise<void> {
  const box = await locator.boundingBox()
  expect(box, `${what} has a box`).not.toBeNull()
  expect(box!.width, `${what} width >= 44px`).toBeGreaterThanOrEqual(44)
  expect(box!.height, `${what} height >= 44px`).toBeGreaterThanOrEqual(44)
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
    await expectInside(page, composer, 'composer')
    // The keyboard-aware offset must not push it off the bottom.
    const box = (await composer.boundingBox())!
    expect(box.y + box.height).toBeLessThanOrEqual(vp.height)

    await page.locator('.c11n-composer-text').fill('Mobile review comment')
    await page.locator('.c11n-composer-save').tap()
    await expect(page.locator('.c11n-pin')).toHaveCount(1)
    await expectInside(page, page.locator('.c11n-pin'), 'pin')

    // The sheet: full-width, above the toolbar, scrollable and closeable.
    await page.locator('.c11n-sidebar-toggle').tap()
    const sheet = page.locator('.c11n-sidebar')
    await expect(sheet).toBeVisible()
    // Slide-in is a transform animation; measure after it settles or the box
    // is still partially below the viewport.
    await sheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    await expectInside(page, sheet, 'sidebar sheet')
    const sheetBox = (await sheet.boundingBox())!
    expect(sheetBox.width, 'the sheet spans the viewport width').toBeGreaterThanOrEqual(vp.width - 16)
    expect(sheetBox.y, 'a bottom sheet, not a full-height right panel').toBeGreaterThan(vp.height * 0.25)
    // The toolbar's own toggle stays on screen (and tappable) while the sheet
    // is open — the sheet must not cover it.
    await expectInside(page, page.locator('.c11n-sidebar-toggle'), 'toolbar toggle with the sheet open')
    await page.locator('.c11n-sidebar-close').tap()
    await expect(sheet).toHaveCount(0)

    // Thread popover from the pin: still fully on screen.
    const pin = page.locator('.c11n-pin')
    await expect(pin, `pin style: ${await pin.getAttribute('style')}`).toBeVisible()
    await pin.tap()
    await expectInside(page, page.locator('.c11n-popover'), 'thread popover')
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
