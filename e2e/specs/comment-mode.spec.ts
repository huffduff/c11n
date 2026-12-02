import { expect, test, type Page } from '@playwright/test'
import { createUser, resetData, signInAs } from '../fixtures'

/**
 * 6.3 — browse vs comment mode.
 *
 * Browse mode is the default: the overlay is passive and the reviewed app is
 * fully usable. Comment mode (toolbar toggle or `c`) puts a transparent
 * capture layer inside the overlay's shadow root over the whole viewport, so
 * no pointer event reaches the app, while hover still draws the shadow-root
 * ring and a click opens the composer exactly as the old picker did.
 *
 * The layer covers the app, so app elements cannot be clicked through
 * Playwright's locator API (its hit-target check would time out); these specs
 * click the real pointer at the element's viewport coordinates instead.
 */

const LAYER = '.c11n-capture-layer'
const BANNER = '.c11n-mode-banner'

test.beforeEach(async () => {
  await resetData()
})

async function signedIn(page: Page): Promise<void> {
  const user = await createUser(undefined, 'Comment Mode')
  await signInAs(page, user.email)
  // A fresh document after the magic-link claim: nothing focused.
  await page.locator('.c11n-toolbar').waitFor()
}

async function box(page: Page, selector: string) {
  const b = await page.locator(selector).first().boundingBox()
  expect(b, `${selector} has a box`).not.toBeNull()
  return b!
}

async function clickPoint(page: Page, selector: string): Promise<void> {
  const b = await box(page, selector)
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2)
}

/** window's registered listeners, with their passive flag (CDP). */
async function windowListeners(page: Page): Promise<Array<{ type: string; passive: boolean }>> {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Runtime.enable')
    const evaluated = (await cdp.send('Runtime.evaluate', { expression: 'window' })) as {
      result: { objectId?: string }
    }
    const got = (await cdp.send('DOMDebugger.getEventListeners', {
      objectId: evaluated.result.objectId!,
    })) as { listeners: Array<{ type: string; passive: boolean }> }
    return got.listeners.map((l) => ({ type: l.type, passive: l.passive }))
  } finally {
    await cdp.detach()
  }
}

/** A real multi-finger gesture over CDP, as the input pipeline sees it. */
async function touchGesture(
  page: Page,
  steps: Array<{ type: 'touchStart' | 'touchMove' | 'touchEnd'; points: Array<{ x: number; y: number; id: number }> }>,
  pauseMs = 30,
): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  try {
    for (const step of steps) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: step.type,
        touchPoints: step.points.map((p) => ({ x: p.x, y: p.y, id: p.id })),
      })
      await page.waitForTimeout(pauseMs)
    }
  } finally {
    await cdp.detach()
  }
}

test.describe('6.3 browse vs comment mode', () => {
  test('browse is the default: a link click navigates and no capture layer exists', async ({ page }) => {
    await signedIn(page)

    await expect(page.locator(LAYER)).toHaveCount(0)
    await expect(page.locator(BANNER)).toHaveCount(0)

    await page.getByRole('link', { name: 'Pricing', exact: true }).click()
    await expect(page).toHaveURL(/\/pricing$/)
    await expect(page.locator('#hero-title')).toHaveCount(0)
  })

  test('`c` enters comment mode: a link click never navigates and opens the composer on it', async ({
    page,
  }) => {
    await signedIn(page)

    // Counters on the app's own link: in comment mode none of these may fire.
    await page.evaluate(() => {
      const link = [...document.querySelectorAll('a')].find((a) => a.textContent?.trim() === 'Pricing')!
      ;(window as unknown as { __appEvents: number }).__appEvents = 0
      for (const type of ['click', 'pointerdown', 'mousedown', 'touchstart', 'auxclick', 'contextmenu']) {
        link.addEventListener(type, () => {
          ;(window as unknown as { __appEvents: number }).__appEvents++
        })
      }
    })

    await page.keyboard.press('c')

    await expect(page.locator(LAYER)).toBeVisible()
    const banner = page.locator(BANNER)
    await expect(banner).toBeVisible()
    await expect(banner).toHaveAttribute('role', 'status')
    await expect(banner).toContainText('Comment mode')
    // The layer, not the reviewed page, owns the cursor.
    await expect(page.locator(LAYER)).toHaveCSS('cursor', 'crosshair')

    const link = await box(page, 'a[href="/pricing"]')
    await clickPoint(page, 'a[href="/pricing"]')

    // Still on the home page; the app saw nothing; the composer opened on the
    // link (bottom-start, offset 8 — so just below it and near its left edge).
    await expect(page).toHaveURL(/\/$/)
    await expect(page.locator('.c11n-composer')).toBeVisible()
    expect(await page.evaluate(() => (window as unknown as { __appEvents: number }).__appEvents)).toBe(0)

    const composer = await box(page, '.c11n-composer')
    expect(composer.y, 'composer sits below the picked link').toBeGreaterThanOrEqual(link.y + link.height)
    // @floating-ui shifts it left when the link is near the right edge, so the
    // check is overlap with the link's horizontal band, not equal x.
    expect(composer.x, 'composer overlaps the link horizontally').toBeLessThan(link.x + link.width)
    expect(composer.x + composer.width).toBeGreaterThan(link.x)
  })

  test('`Esc` leaves comment mode, and `c` typed in an app input only types', async ({ page }) => {
    await signedIn(page)

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.locator(LAYER)).toHaveCount(0)
    await expect(page.locator(BANNER)).toHaveCount(0)

    // A text field in the reviewed app: `c` is a character, not a shortcut.
    const input = page.locator('#reviewer-note')
    await input.click()
    await input.type('c')
    await expect(input).toHaveValue('c')
    await expect(page.locator(LAYER)).toHaveCount(0)

    // ...and with the layer gone the app is clickable again.
    await page.getByRole('link', { name: 'Pricing', exact: true }).click()
    await expect(page).toHaveURL(/\/pricing$/)
  })

  test('the wheel over the layer scrolls the page and an inner scroll container', async ({ page }) => {
    await signedIn(page)

    // Make the document itself scrollable (the demo home page is short).
    await page.evaluate(() => {
      const spacer = document.createElement('div')
      spacer.id = 'comment-mode-spacer'
      spacer.style.height = '2400px'
      document.body.appendChild(spacer)
    })

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()

    // Inner container: the wheel is over the layer, so the layer must forward
    // the delta to the element under the point, not to its own ancestors.
    const panel = await box(page, '#scroll-panel')
    await page.mouse.move(panel.x + panel.width / 2, panel.y + panel.height / 2)
    await page.mouse.wheel(0, 240)
    await expect
      .poll(() => page.evaluate(() => document.querySelector<HTMLElement>('#scroll-panel')!.scrollTop))
      .toBeGreaterThan(0)
    expect(await page.evaluate(() => window.scrollY), 'the inner panel took the wheel').toBe(0)

    // Elsewhere: the document scroller takes it.
    const copy = await box(page, '#hero-copy')
    await page.mouse.move(copy.x + copy.width / 2, copy.y + copy.height / 2)
    await page.mouse.wheel(0, 600)
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
  })

  test('comment-mode pointer, click and wheel events reach no app listener in any phase', async ({ page }) => {
    await signedIn(page)

    // Install the counters AFTER the overlay (page load), i.e. exactly the
    // listeners the overlay must precede. Both phases, window and document,
    // plus the link itself. Wheel is counted separately: the non-passive wheel
    // listener is installed when comment mode starts (browse mode keeps the
    // compositor scroll fast path), so it is registered LATER than a
    // window-capture wheel listener the app added at page load — the same
    // residual class as an app window-capture listener registered before the
    // overlay. Every other phase still sees nothing (asserted below).
    await page.evaluate(() => {
      const w = window as unknown as { __appEvents: string[]; __wheelEvents: string[] }
      w.__appEvents = []
      w.__wheelEvents = []
      const types = ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'contextmenu']
      const add = (label: string, target: EventTarget, capture: boolean) => {
        for (const type of types) {
          target.addEventListener(
            type,
            () => w.__appEvents.push(`${label}:${type}:${capture ? 'capture' : 'bubble'}`),
            capture,
          )
        }
      }
      add('window', window, true)
      add('window', window, false)
      add('document', document, true)
      add('document', document, false)
      const link = [...document.querySelectorAll('a')].find((a) => a.textContent?.trim() === 'Pricing')!
      for (const type of types) link.addEventListener(type, () => w.__appEvents.push(`link:${type}`))
      const wheelAdd = (label: string, target: EventTarget, capture: boolean) =>
        target.addEventListener(
          'wheel',
          () => w.__wheelEvents.push(`${label}:${capture ? 'capture' : 'bubble'}`),
          capture,
        )
      wheelAdd('window', window, true)
      wheelAdd('window', window, false)
      wheelAdd('document', document, true)
      wheelAdd('document', document, false)
      link.addEventListener('wheel', () => w.__wheelEvents.push('link'))
    })

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()

    await clickPoint(page, 'a[href="/pricing"]')
    await expect(page.locator('.c11n-composer')).toBeVisible()
    await page.mouse.move(8, 8)
    await page.mouse.wheel(0, 120)

    expect(
      await page.evaluate(() => (window as unknown as { __appEvents: string[] }).__appEvents),
      'no app listener in either phase saw a comment-mode pointer/click event',
    ).toEqual([])
    const wheelEvents = await page.evaluate(
      () => (window as unknown as { __wheelEvents: string[] }).__wheelEvents,
    )
    expect(
      wheelEvents.filter((e) => e !== 'window:capture'),
      'the wheel reaches no app listener except a window-capture one registered earlier (residual)',
    ).toEqual([])
    await expect(page).toHaveURL(/\/$/)
  })

  test('an app document-capture stopPropagation() cannot block hover or picking', async ({ page }) => {
    await signedIn(page)

    // The pattern review measured: an app stops pointer events at document
    // capture. Target-phase layer handlers would never run; the overlay's
    // window-capture listener runs first, so they do.
    await page.evaluate(() => {
      const stop = (e: Event) => e.stopPropagation()
      document.addEventListener('pointerdown', stop, true)
      document.addEventListener('pointermove', stop, true)
    })

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()

    const link = await box(page, 'a[href="/pricing"]')
    await page.mouse.move(link.x + link.width / 2, link.y + link.height / 2)
    await expect(page.locator('.c11n-highlight'), 'hover ring still appears').toBeVisible()

    await page.mouse.click(link.x + link.width / 2, link.y + link.height / 2)
    await expect(page.locator('.c11n-composer'), 'the click still opens the composer').toBeVisible()
    await expect(page).toHaveURL(/\/$/)
  })

  test('the hover ring clears when the pointer leaves the layer for the toolbar', async ({ page }) => {
    await signedIn(page)

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()

    const title = await box(page, '#hero-title')
    await page.mouse.move(title.x + title.width / 2, title.y + title.height / 2)
    await expect(page.locator('.c11n-highlight'), 'hover ring appears').toBeVisible()

    // pointerout is composed, but Chromium only dispatches a composed
    // boundary event when the pointer crosses a shadow boundary. Layer ->
    // toolbar keeps target and relatedTarget inside the same shadow tree, so
    // a window-capture listener sees nothing (verified over CDP: the layer
    // gets pointerout with the toolbar as relatedTarget), which is why the
    // picker listens on the layer itself. The ring must clear when the
    // pointer moves onto the overlay's own toolbar.
    const toolbar = await box(page, '.c11n-toolbar')
    await page.mouse.move(toolbar.x + toolbar.width / 2, toolbar.y + toolbar.height / 2)
    await expect(page.locator('.c11n-highlight'), 'ring cleared off the layer').toBeHidden()
  })

  test('window has no non-passive wheel/touch listener in browse mode; comment mode installs one', async ({
    page,
  }) => {
    await signedIn(page)

    const scrollBlocking = (ls: Array<{ type: string; passive: boolean }>) =>
      ls.filter((l) => !l.passive && ['wheel', 'touchstart', 'touchmove'].includes(l.type))

    expect(scrollBlocking(await windowListeners(page)), 'browse mode keeps the compositor scroll path').toEqual([])

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()
    const inMode = scrollBlocking(await windowListeners(page))
    expect(inMode.map((l) => l.type), 'comment mode owns the wheel').toContain('wheel')

    await page.keyboard.press('Escape')
    await expect(page.locator(LAYER)).toHaveCount(0)
    expect(scrollBlocking(await windowListeners(page)), 'leaving removes it again').toEqual([])
  })

  test('with the composer open, `Esc` cancels the draft and stays in comment mode', async ({ page }) => {
    await signedIn(page)

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()
    await clickPoint(page, 'a[href="/pricing"]')
    await expect(page.locator('.c11n-composer')).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.locator('.c11n-composer')).toHaveCount(0)
    await expect(page.locator(LAYER), 'still in comment mode after cancelling').toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.locator(LAYER)).toHaveCount(0)
  })

  test('comment mode writes no style to body or html', async ({ page }) => {
    await signedIn(page)

    const styles = () =>
      page.evaluate(() => ({
        body: document.body.getAttribute('style'),
        html: document.documentElement.getAttribute('style'),
        cursor: getComputedStyle(document.body).cursor,
      }))
    const before = await styles()

    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()
    await page.mouse.move(300, 300) // hover resolution runs

    expect(await styles()).toEqual(before)
  })
})

/**
 * Touch is where comments mode's input handling is easiest to get wrong by
 * cancelling too much: a `preventDefault()` on the first finger's touchstart
 * cancels the whole gesture, pinch-zoom included. These tests drive real
 * touch input through CDP on a mobile-emulated context, not synthetic
 * TouchEvents, because only the real pipeline exercises gesture recognition.
 */
test.describe('6.3 mobile touch', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true })

  test.beforeEach(async () => {
    await resetData()
  })

  async function mobileSignedIn(page: Page): Promise<void> {
    const user = await createUser(undefined, 'Mobile Comment Mode')
    await signInAs(page, user.email)
    await page.locator('.c11n-toolbar').waitFor()
  }

  test('two fingers pinch-zoom the page in comment mode', async ({ page }) => {
    await mobileSignedIn(page)
    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()

    // Finger 1 down, finger 2 down, move them apart, lift. Every step goes
    // through the real input pipeline so the browser's gesture recogniser runs.
    const a = { x: 150, y: 300, id: 1 }
    const b = { x: 225, y: 300, id: 2 }
    const steps: Parameters<typeof touchGesture>[1] = [{ type: 'touchStart', points: [a] }]
    steps.push({ type: 'touchStart', points: [a, b] })
    for (let i = 1; i <= 8; i++) {
      steps.push({
        type: 'touchMove',
        points: [
          { x: a.x - 12 * i, y: a.y, id: 1 },
          { x: b.x + 12 * i, y: b.y, id: 2 },
        ],
      })
    }
    steps.push({ type: 'touchEnd', points: [] })
    await touchGesture(page, steps)

    await expect
      .poll(() => page.evaluate(() => window.visualViewport?.scale ?? 1), {
        message: 'pinch-zoom scaled the page',
      })
      .toBeGreaterThan(1)
    // ...and no pick came out of the gesture.
    await expect(page.locator('.c11n-composer')).toHaveCount(0)
  })

  test('a single-finger drag scrolls, and a tap opens the composer', async ({ page }) => {
    await mobileSignedIn(page)
    await page.evaluate(() => {
      const spacer = document.createElement('div')
      spacer.id = 'comment-mode-spacer'
      spacer.style.height = '2400px'
      document.body.appendChild(spacer)
    })
    await page.keyboard.press('c')
    await expect(page.locator(LAYER)).toBeVisible()

    await touchGesture(page, [
      { type: 'touchStart', points: [{ x: 180, y: 520, id: 1 }] },
      { type: 'touchMove', points: [{ x: 180, y: 470, id: 1 }] },
      { type: 'touchMove', points: [{ x: 180, y: 400, id: 1 }] },
      { type: 'touchMove', points: [{ x: 180, y: 330, id: 1 }] },
      { type: 'touchEnd', points: [] },
    ])
    await expect.poll(() => page.evaluate(() => window.scrollY), { message: 'the drag scrolled' }).toBeGreaterThan(0)

    await page.evaluate(() => window.scrollTo(0, 0))
    const title = await box(page, '#hero-title')
    await page.touchscreen.tap(title.x + title.width / 2, title.y + title.height / 2)

    await expect(page.locator('.c11n-composer')).toBeVisible()
    await expect(page).toHaveURL(/\/(#.*)?$/)
  })
})
