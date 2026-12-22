import { expect, test, type Page } from '@playwright/test'
import { createUser, resetData, signInAs } from '../fixtures'

/**
 * The toolbar's drag handle: six docks on desktop, top/bottom on a phone,
 * remembered in the reviewed site's localStorage under one c11n key.
 */

const DOCK_KEY = 'c11n:toolbar-dock'

test.beforeEach(async () => {
  await resetData()
})

async function signedIn(page: Page) {
  const user = await createUser(undefined, 'Dock Mover')
  await signInAs(page, user.email)
  await page.locator('.c11n-toolbar').waitFor()
}

/** Drag the grip so the bar's centre lands at (x, y), in steps like a hand. */
async function dragBarTo(page: Page, x: number, y: number) {
  const grip = (await page.locator('.c11n-grip').boundingBox())!
  const bar = (await page.locator('.c11n-toolbar').boundingBox())!
  const gripX = grip.x + grip.width / 2
  const gripY = grip.y + grip.height / 2
  // Keep the pointer's offset inside the bar, as the component does.
  const dx = gripX - (bar.x + bar.width / 2)
  const dy = gripY - (bar.y + bar.height / 2)
  await page.mouse.move(gripX, gripY)
  await page.mouse.down()
  await page.mouse.move(x + dx, y + dy, { steps: 12 })
  await expect(page.locator('.c11n-dock-ghost')).toBeVisible()
  await page.mouse.up()
}

const dock = (page: Page) => page.locator('.c11n-toolbar').getAttribute('data-dock')

test.describe('desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('defaults to bottom-right and snaps to each of the six docks', async ({ page }) => {
    await signedIn(page)
    expect(await dock(page)).toBe('bottom-right')

    const targets: Array<[number, number, string]> = [
      [150, 100, 'top-left'],
      [640, 100, 'top-center'],
      [1130, 100, 'top-right'],
      [150, 700, 'bottom-left'],
      [640, 700, 'bottom-center'],
      [1130, 700, 'bottom-right'],
    ]
    for (const [x, y, name] of targets) {
      await dragBarTo(page, x, y)
      await expect.poll(() => dock(page)).toBe(name)
      const box = (await page.locator('.c11n-toolbar').boundingBox())!
      // Snapped, fully on screen, 16px from its edge.
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(1280)
      if (name.startsWith('top')) expect(Math.round(box.y)).toBe(16)
      else expect(Math.round(800 - box.y - box.height)).toBe(16)
    }
  })

  test('the dock survives a reload; a corrupt value falls back to the default', async ({ page }) => {
    await signedIn(page)
    await dragBarTo(page, 150, 100)
    await expect.poll(() => dock(page)).toBe('top-left')
    expect(await page.evaluate((k) => localStorage.getItem(k), DOCK_KEY)).toBe('top-left')

    await page.reload()
    await page.locator('.c11n-toolbar').waitFor()
    expect(await dock(page)).toBe('top-left')

    await page.evaluate((k) => localStorage.setItem(k, 'nowhere'), DOCK_KEY)
    await page.reload()
    await page.locator('.c11n-toolbar').waitFor()
    expect(await dock(page)).toBe('bottom-right')
  })

  test('a click on the grip is not a drag, and arrow keys move the bar', async ({ page }) => {
    await signedIn(page)
    await page.locator('.c11n-grip').click()
    expect(await dock(page)).toBe('bottom-right')

    await page.locator('.c11n-grip').focus()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => dock(page)).toBe('top-center')
  })

  test('a top toolbar moves the comment-mode banner to the bottom and pins below it', async ({ page }) => {
    await signedIn(page)
    await dragBarTo(page, 1130, 100)
    await page.locator('.c11n-mode-toggle').click()
    const banner = (await page.locator('.c11n-mode-banner').boundingBox())!
    expect(Math.round(banner.y + banner.height)).toBe(800)
    const bar = (await page.locator('.c11n-toolbar').boundingBox())!
    expect(bar.y).toBeLessThan(100)
  })

  test('dragging never reaches the page, even in comment mode', async ({ page }) => {
    await signedIn(page)
    await page.locator('.c11n-mode-toggle').click()
    // Like any toolbar click, the drag's closing click is overlay chrome: the
    // page may see it retargeted to the #c11n-root host (ADR 0004), never on
    // one of its own elements.
    await page.evaluate(() => {
      const w = window as unknown as { pageTargets: string[] }
      w.pageTargets = []
      document.addEventListener('click', (e) => w.pageTargets.push((e.target as Element).id || (e.target as Element).tagName))
    })
    await dragBarTo(page, 640, 100)
    await expect.poll(() => dock(page)).toBe('top-center')
    const targets = await page.evaluate(() => (window as unknown as { pageTargets: string[] }).pageTargets)
    expect(targets.filter((t) => t !== 'c11n-root')).toEqual([])
    // The picker did not pick the element under the drop point.
    await expect(page.locator('.c11n-composer')).toHaveCount(0)
  })
})

test.describe('phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })

  test('drags between top and bottom only, full width, and the sheet replaces the bar', async ({ page }) => {
    await signedIn(page)
    expect(await dock(page)).toBe('bottom-center')

    await dragBarTo(page, 40, 120) // a corner on desktop; the top edge on a phone
    await expect.poll(() => dock(page)).toBe('top-center')
    const bar = (await page.locator('.c11n-toolbar').boundingBox())!
    expect(Math.round(bar.x)).toBe(8)
    expect(Math.round(bar.width)).toBe(375 - 16)
    for (const control of ['.c11n-mode-toggle', '.c11n-sidebar-toggle', '.c11n-self-toggle']) {
      const box = (await page.locator(control).boundingBox())!
      expect(box.height, `${control} is a touch target`).toBeGreaterThanOrEqual(44)
    }

    // The sheet sits on the bottom edge and the bar is hidden while it is
    // open; closing the sheet brings the bar back where it was docked.
    await page.locator('.c11n-sidebar-toggle').click()
    const sheet = page.locator('.c11n-sidebar')
    await expect(sheet).toBeVisible()
    await expect
      .poll(async () => {
        const s = (await sheet.boundingBox())!
        return Math.round(s.y + s.height)
      })
      .toBe(812)
    await expect(page.locator('.c11n-toolbar')).toHaveCount(0)
    await page.locator('.c11n-sidebar-close').click()
    await expect(sheet).toHaveCount(0)
    expect(await dock(page)).toBe('top-center')

    await dragBarTo(page, 300, 700)
    await expect.poll(() => dock(page)).toBe('bottom-center')
  })
})
