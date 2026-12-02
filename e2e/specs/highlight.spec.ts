import { expect, test, type Page } from '@playwright/test'
import { createUser, resetData, seedComment, signInAs } from '../fixtures'

/**
 * ADR 0004: the overlay never mutates the reviewed DOM. The pick-mode hover
 * ring and the sidebar flash are both .c11n-highlight, drawn inside the
 * overlay's shadow root, so the anchored element's `style` and `class`
 * attributes must be byte-identical before and after — and the ring must
 * actually be visible over the element it points at, from the shadow root and
 * from nowhere else.
 */

test.beforeEach(async () => {
  await resetData()
})

/** The attributes the reviewed page owns; the overlay must not touch them. */
async function markup(locator: import('@playwright/test').Locator) {
  return locator.evaluate((el) => ({
    style: el.getAttribute('style'),
    cls: el.getAttribute('class'),
    outline: getComputedStyle(el).outlineStyle,
  }))
}

/**
 * Where the ring lives. One copy, inside #c11n-root's shadow root: a copy in
 * the light DOM would be styled by the customer's CSS and would show up as a
 * mutation of the reviewed page.
 */
async function ringPlacement(page: Page) {
  return page.evaluate(() => {
    const host = document.getElementById('c11n-root')
    return {
      inLightDom: document.body.querySelectorAll('.c11n-highlight').length,
      inShadowRoot: host?.shadowRoot?.querySelectorAll('.c11n-highlight').length ?? 0,
      inHostLightDom: host?.querySelectorAll('.c11n-highlight').length ?? 0,
    }
  })
}

/** Two boxes overlap (the ring is the target's rect expanded by a few px). */
function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

test.describe('6.1 highlight without DOM mutation', () => {
  test('pick-mode hover draws a shadow-root ring and leaves the element byte-identical', async ({
    page,
  }) => {
    const user = await createUser(undefined, 'HL Picker')
    await signInAs(page, user.email)

    const target = page.locator('#hero-title')
    // Captured BEFORE entering pick mode: a write on mode entry (not only on
    // hover) is a mutation too, and would otherwise land in the baseline.
    const before = await markup(target)
    const targetBox = (await target.boundingBox())!

    await page.locator('.c11n-mode-toggle').click()
    expect(await markup(target), 'entering pick mode writes nothing').toEqual(before)
    await target.hover()

    const ring = page.locator('.c11n-highlight')
    await expect(ring).toBeVisible()
    await expect(ring).toHaveCSS('pointer-events', 'none')

    // The ring exists inside the overlay's shadow root and only there: nothing
    // in the light DOM, nothing inside the host element's light children.
    const placement = await ringPlacement(page)
    expect(placement.inLightDom, '.c11n-highlight in the reviewed document').toBe(0)
    expect(placement.inHostLightDom, '.c11n-highlight in the host light DOM').toBe(0)
    expect(placement.inShadowRoot, '.c11n-highlight in the overlay shadow root').toBe(1)
    await expect
      .poll(() => page.evaluate(() => document.body.querySelector('.c11n-highlight') === null))
      .toBe(true)

    const ringBox = (await ring.boundingBox())!
    expect(overlaps(ringBox, targetBox), 'the ring covers the hovered element').toBe(true)

    // The point of the task: hovering is a read-only operation.
    expect(await markup(target)).toEqual(before)

    // ...and leaving pick mode tears the ring down without a cleanup write.
    await page.locator('.c11n-mode-toggle').click()
    await expect(page.locator('.c11n-highlight')).toHaveCount(0)
    expect(await markup(target)).toEqual(before)
  })

  test('a sidebar flash draws a ring and leaves the element byte-identical', async ({ page }) => {
    const user = await createUser(undefined, 'HL Flash')
    await seedComment({ author: user.id, path: '/', selector: '#hero-title', body: 'flash this' })
    await signInAs(page, user.email)

    await page.locator('.c11n-sidebar-toggle').click()
    await expect(page.locator('.c11n-sidebar-row')).toHaveCount(1)

    const target = page.locator('#hero-title')
    const before = await markup(target)

    await page.locator('.c11n-sidebar-row').click()

    const ring = page.locator('.c11n-highlight')
    await expect(ring).toBeVisible({ timeout: 1_000 })
    expect((await ringPlacement(page)).inLightDom, 'the flash ring is shadow-root only').toBe(0)
    // scrollIntoView({behavior:'smooth'}) is still moving when the click
    // returns; the ring follows the rect, so let it settle before measuring.
    await page.waitForTimeout(350)

    const targetBox = (await target.boundingBox())!
    const ringBox = (await ring.boundingBox())!
    expect(overlaps(ringBox, targetBox), 'the flash ring covers the anchored element').toBe(true)

    expect(await markup(target)).toEqual(before)

    // The flash is a pulse, not a state: it hides itself and writes nothing.
    await expect(ring).toBeHidden({ timeout: 3_000 })
    expect(await markup(target)).toEqual(before)
  })
})
