import { expect, test, type Page } from '@playwright/test'
import { createUser, resetData, seedComment, signInAs } from '../fixtures'

/**
 * 6.2: a pin is placed at the anchored element's top-right corner, but a
 * full-width element (the demo's #wide-banner, which spans the viewport) used
 * to push it past the right edge. The pin must stay fully inside the viewport
 * from 1280px down to 375px, and clear of the overlay's own fixed chrome.
 *
 * "Viewport" here is the *paintable* viewport: document.documentElement
 * clientWidth/clientHeight, which exclude the scrollbar gutter that
 * window.innerWidth/innerHeight include. A pin clamped to innerWidth sits
 * under the scrollbar on any page that scrolls.
 */

test.beforeEach(async () => {
  await resetData()
})

/** The area a fixed element can actually be seen in (no scrollbar gutter). */
async function paintableViewport(page: Page) {
  return page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  }))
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
