import { expect, test, type Page } from '@playwright/test'
import { createUser, resetData, seedComment, signInAs } from '../fixtures'

/**
 * 6.2: a pin is placed at the anchored element's top-right corner, but a
 * full-width element (the demo's #wide-banner, which spans the viewport) used
 * to push it past the right edge. The pin must stay fully inside the viewport
 * from 1280px down to 375px, and clear of the overlay's own fixed chrome.
 */

test.beforeEach(async () => {
  await resetData()
})

/** Assert the pin's box is wholly inside the viewport. */
async function expectInsideViewport(pin: import('@playwright/test').Locator, page: Page) {
  await expect(pin).toBeVisible()
  const box = (await pin.boundingBox())!
  const vp = page.viewportSize()!
  expect(box, 'the pin has a box').not.toBeNull()
  expect(box.x, 'left edge is on screen').toBeGreaterThanOrEqual(0)
  expect(box.y, 'top edge is on screen').toBeGreaterThanOrEqual(0)
  expect(box.x + box.width, 'right edge is on screen').toBeLessThanOrEqual(vp.width)
  expect(box.y + box.height, 'bottom edge is on screen').toBeLessThanOrEqual(vp.height)
  return box
}

test.describe('6.2 pins stay inside the viewport', () => {
  test('a full-width element keeps its pin on screen at 1280 and 375', async ({ page }) => {
    const user = await createUser(undefined, 'Pin Wide')
    await seedComment({ author: user.id, path: '/', selector: '#wide-banner', body: 'wide anchor' })
    await signInAs(page, user.email)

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
      // It is a clamp, not a re-anchor: the pin stays just inside the right edge.
      expect(box.x + box.width).toBeLessThanOrEqual(width - 4)
      expect(box.x + box.width).toBeGreaterThan(width / 2)
    }
  })

  test('the open sidebar reserves the right edge for the pin', async ({ page }) => {
    const user = await createUser(undefined, 'Pin Sidebar')
    await seedComment({ author: user.id, path: '/', selector: '#wide-banner', body: 'wide + sidebar' })
    await signInAs(page, user.email)

    const pin = page.locator('.c11n-pin')
    await page.locator('#wide-banner').scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)

    await page.locator('.c11n-sidebar-toggle').click()
    await expect(page.locator('.c11n-sidebar')).toBeVisible()
    await page.waitForTimeout(250)

    const box = await expectInsideViewport(pin, page)
    // The sidebar is 320px of fixed chrome on the right; a pin under it is as
    // lost as one off-screen.
    expect(box.x + box.width).toBeLessThanOrEqual(1280 - 320)
  })
})
