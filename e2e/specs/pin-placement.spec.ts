import { expect, test, type Page } from '@playwright/test'
import { createUser, resetData, seedComment, signInAs } from '../fixtures'

/**
 * 6.2: a pin is placed at the anchored element's top-right corner, but a
 * full-width element (the demo's #wide-banner, which spans the viewport) used
 * to push it past the right edge. The pin must stay fully inside the viewport
 * from 1280px down to 375px, and clear of the overlay's own fixed chrome.
 *
 * "Viewport" here is the *paintable* viewport, the one a `position: fixed`
 * pin is painted in: documentElement.clientWidth/clientHeight in standards
 * mode, which exclude the scrollbar gutter that window.innerWidth/innerHeight
 * include (a pin clamped to innerWidth sits under the scrollbar). Quirks mode
 * is the exception — there documentElement.clientHeight is the DOCUMENT
 * height — so the body element is the viewport box; see paintableViewport()
 * and packages/overlay/src/lib/pins.ts.
 */

test.beforeEach(async () => {
  await resetData()
})

/**
 * The area a fixed element can actually be seen in, mirroring the overlay's
 * own paintableViewport() (pins.ts): standards mode uses documentElement,
 * quirks mode (a reviewed page with no doctype) uses body, where
 * documentElement.clientHeight is the document height. Getting this wrong
 * makes a placement assertion vacuous.
 */
async function paintableViewport(page: Page) {
  return page.evaluate(() => {
    const el = document.compatMode === 'BackCompat' ? document.body : document.documentElement
    return { width: el.clientWidth, height: el.clientHeight }
  })
}

/**
 * The demo's home page fits in 720px, so it does not scroll and has no
 * scrollbar gutter — the case this spec is about. Append a spacer to the
 * reviewed page, then prove the gutter exists before asserting on pins (a
 * silent fallback to the no-gutter case would make the check vacuous).
 */
async function makePageScroll(page: Page): Promise<void> {
  await page.evaluate(() => {
    const spacer = document.createElement('div')
    spacer.id = 'e2e-tall-spacer'
    spacer.style.height = '2400px'
    document.body.appendChild(spacer)
  })
  await expect
    .poll(
      () => page.evaluate(() => document.documentElement.clientWidth < window.innerWidth),
      { message: 'the test page scrolls, so the viewport has a scrollbar gutter' },
    )
    .toBe(true)
}

/** Assert the pin's box is wholly inside the paintable viewport. */
async function expectInsideViewport(pin: import('@playwright/test').Locator, page: Page) {
  await expect(pin).toBeVisible()
  const box = (await pin.boundingBox())!
  const vp = await paintableViewport(page)
  expect(box, 'the pin has a box').not.toBeNull()
  expect(box.x, 'left edge is on screen').toBeGreaterThanOrEqual(0)
  expect(box.y, 'top edge is on screen').toBeGreaterThanOrEqual(0)
  expect(box.x + box.width, 'right edge is clear of the scrollbar').toBeLessThanOrEqual(vp.width)
  expect(box.y + box.height, 'bottom edge is on screen').toBeLessThanOrEqual(vp.height)
  return box
}

test.describe('6.2 pins stay inside the viewport', () => {
  test('a full-width element keeps its pin on screen at 1280 and 375', async ({ page }) => {
    const user = await createUser(undefined, 'Pin Wide')
    await seedComment({ author: user.id, path: '/', selector: '#wide-banner', body: 'wide anchor' })
    await signInAs(page, user.email)
    await makePageScroll(page)

    const pin = page.locator('.c11n-pin')
    await expect(pin).toHaveCount(1)
    await page.locator('#wide-banner').scrollIntoViewIfNeeded()

    // Desktop, then the phone width the review overlay must survive. Each
    // resize re-measures through the tracker, so the clamp runs again.
    for (const width of [1280, 375, 1280]) {
      await page.setViewportSize({ width, height: 720 })
      await page.locator('#wide-banner').scrollIntoViewIfNeeded()
      await page.waitForTimeout(250)
      const box = await expectInsideViewport(pin, page)
      const vp = await paintableViewport(page)
      // It is a clamp, not a re-anchor: the pin stays just inside the right
      // edge — of the paintable viewport, not of the scrollbar.
      expect(box.x + box.width).toBeLessThanOrEqual(vp.width - 4)
      expect(box.x + box.width).toBeGreaterThan(width / 2)
    }
  })

  test('the open sidebar reserves the right edge for the pin', async ({ page }) => {
    const user = await createUser(undefined, 'Pin Sidebar')
    await seedComment({ author: user.id, path: '/', selector: '#wide-banner', body: 'wide + sidebar' })
    await signInAs(page, user.email)
    await makePageScroll(page)

    const pin = page.locator('.c11n-pin')
    await page.locator('#wide-banner').scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)

    await page.locator('.c11n-sidebar-toggle').click()
    await expect(page.locator('.c11n-sidebar')).toBeVisible()
    await page.waitForTimeout(250)

    const box = await expectInsideViewport(pin, page)
    const vp = await paintableViewport(page)
    // The sidebar is 320px of fixed chrome on the right; a pin under it is as
    // lost as one off-screen.
    expect(box.x + box.width).toBeLessThanOrEqual(vp.width - 320)
  })
})

/**
 * Round-3 review: a reviewed page may ship without a doctype, which puts the
 * document in quirks mode. There `documentElement.clientHeight` is the
 * DOCUMENT height (measured in Chromium: ~4000 here vs a 720px window), so a
 * pin clamped to it is placed at document coordinates — off screen — and an
 * anchor below the fold is never recognised as outside the viewport. The
 * overlay must use body.clientWidth/clientHeight, the quirks-mode viewport box.
 *
 * examples/demo-vue/public/quirks.html is that page; the proxy injects the
 * overlay into any text/html response, so it gets the overlay like the SPA.
 */
test.describe('6.2 pins on a quirks-mode page (no doctype)', () => {
  test('a full-width pin stays inside the viewport and hides when scrolled out', async ({
    page,
  }) => {
    const user = await createUser(undefined, 'Pin Quirks Wide')
    await seedComment({
      author: user.id,
      path: '/quirks.html',
      selector: '#quirks-wide',
      body: 'quirks wide anchor',
    })
    await signInAs(page, user.email)
    await page.goto('/quirks.html')

    // Prove the premise before asserting on pins: BackCompat, and the
    // documentElement height is the document, not the window. The body box is
    // the viewport; the bounds are sanity checks on this fixture, not the
    // regression assertions — pre-fix the clamp used the document height, so
    // a wide pin could still land "inside" it. The scroll-out check below is
    // the half that fails pre-fix; the placement half guards against the
    // fixture silently shrinking the viewport.
    const geometry = await page.evaluate(() => ({
      compatMode: document.compatMode,
      htmlHeight: document.documentElement.clientHeight,
      bodyHeight: document.body.clientHeight,
    }))
    expect(geometry.compatMode).toBe('BackCompat')
    expect(geometry.bodyHeight, 'body.clientHeight is the viewport').toBeLessThanOrEqual(720)
    expect(geometry.bodyHeight, 'and it is a real viewport, not a collapsed body').toBeGreaterThan(600)
    expect(
      geometry.htmlHeight,
      'documentElement.clientHeight is the document height in quirks mode',
    ).toBeGreaterThan(1_000)

    const pin = page.locator('.c11n-pin')
    await expect(pin).toHaveCount(1)
    await expect(pin).toBeVisible()

    // Sanity check (see above): the pin's box is on screen in the viewport box.
    const box = (await pin.boundingBox())!
    const vp = await paintableViewport(page)
    expect(box.x, 'left edge is on screen').toBeGreaterThanOrEqual(0)
    expect(box.y, 'top edge is on screen').toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, 'right edge is inside the viewport').toBeLessThanOrEqual(vp.width)
    expect(box.y + box.height, 'bottom edge is inside the viewport').toBeLessThanOrEqual(vp.height)

    // Scroll the anchor (0–80px) fully out of the real viewport: the pin hides.
    await page.evaluate(() => window.scrollTo(0, 900))
    await expect(pin).toBeHidden()
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
  })

  test('a pin for an anchor below the fold is hidden, not painted at document coordinates', async ({
    page,
  }) => {
    const user = await createUser(undefined, 'Pin Quirks Below')
    await seedComment({
      author: user.id,
      path: '/quirks.html',
      selector: '#quirks-below',
      body: 'quirks below-fold anchor',
    })
    await signInAs(page, user.email)
    await page.goto('/quirks.html')

    expect(await page.evaluate(() => document.compatMode)).toBe('BackCompat')
    // The anchor is there and genuinely below the visible viewport; with the
    // document height as the viewport it would be "inside" and its pin drawn
    // at ~1600px.
    const anchor = (await page.locator('#quirks-below').boundingBox())!
    expect(anchor.y).toBeGreaterThan(720)

    const pin = page.locator('.c11n-pin')
    await expect(pin).toHaveCount(1)
    await expect(pin).toBeHidden()
  })
})
