import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import {
  createUser,
  createUserWithRole,
  readCreds,
  resetData,
  signInAs,
  superuserTokenFor,
  userToken,
} from '../fixtures'

/**
 * 6.8 — the overlay error beacon.
 *
 * Four things, in the order a failure would happen:
 *   1. an overlay API failure (the comment create forced to 500) shows up as
 *      ONE row, owned by the signed-in reviewer;
 *   2. the reviewed app's own errors are NOT reported;
 *   3. 100 identical overlay errors collapse into one row with count 100
 *      (client batching + server signature dedupe);
 *   4. the route's per-user rate limit rejects the 21st distinct signature in
 *      a minute with 429 while allowing the first 20.
 *
 * Reads go straight to PocketBase with an impersonated token: the proxy's
 * /__c11n/pb prefix is for the overlay, and these checks are about the rules.
 */

interface ErrorRow {
  id: string
  message: string
  stack: string
  url: string
  count: number
  user: string
  version: string
}

async function listErrors(request: APIRequestContext, token: string, filter = ''): Promise<ErrorRow[]> {
  const creds = readCreds()
  const query = new URLSearchParams({ perPage: '200', sort: '-created' })
  if (filter) query.set('filter', filter)
  const res = await request.get(`${creds.pbUrl}/api/collections/overlay_errors/records?${query.toString()}`, {
    headers: { authorization: token },
  })
  if (!res.ok()) throw new Error(`list overlay_errors -> ${res.status()} ${await res.text()}`)
  return ((await res.json()) as { items: ErrorRow[] }).items
}

async function listAsSuperuser(request: APIRequestContext): Promise<ErrorRow[]> {
  return listErrors(request, await superuserTokenFor())
}

/** Click the reviewed page at a point (the capture layer owns the pointer). */
async function clickAppPoint(page: Page, selector: string): Promise<void> {
  const b = await page.locator(selector).first().boundingBox()
  expect(b, `${selector} has a box`).not.toBeNull()
  await page.mouse.click(b!.x + b!.width / 2, b!.y + b!.height / 2)
}

test.beforeEach(async () => {
  await resetData()
})

test.describe('6.8 overlay error beacon', () => {
  test('reports an overlay API failure, ignores host errors, dedupes and rate-limits', async ({
    page,
    request,
  }) => {
    const client = await createUser(undefined, 'Error Beacon')
    await signInAs(page, client.email)
    await page.locator('.c11n-toolbar').waitFor()

    // ---- 1. an overlay API failure becomes one row -----------------------
    const createRequests: string[] = []
    page.on('request', (r) => {
      if (r.url().includes('/api/collections/comments/records')) createRequests.push(`${r.method()} ${r.url()}`)
    })
    await page.route(/\/api\/collections\/comments\/records(?:\?|$)/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'overlay api 500' }),
      })
    })

    await page.keyboard.press('c')
    await expect(page.locator('.c11n-capture-layer')).toBeVisible()
    await clickAppPoint(page, '#hero-title')
    await expect(page.locator('.c11n-composer')).toBeVisible()
    await page.locator('.c11n-composer-text').fill('this save is forced to fail')
    await page.locator('.c11n-composer-save').click()
    await expect(page.locator('.c11n-composer-error'), `requests: ${createRequests.join(' | ')}`).toBeVisible()

    await expect
      .poll(async () => (await listAsSuperuser(request)).length, {
        message: 'the overlay failure was beaconed',
        timeout: 15_000,
      })
      .toBeGreaterThan(0)

    let rows = await listAsSuperuser(request)
    const apiRow = rows.find((r) => r.message.includes('overlay api 500'))
    expect(apiRow, 'the overlay API-failure row is what this test is about').toBeDefined()
    expect(apiRow!.user, 'the row belongs to the signed-in reviewer').toBe(client.id)
    expect(apiRow!.url, 'the page key, not the full URL').toBe('/')
    expect(apiRow!.stack, 'a stack never carries a query string').not.toMatch(/[?#]/)

    // ---- 2. a host-app error is never reported --------------------------
    const before = rows.length
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('host app only, never reported')
      }, 0)
    })
    await page.waitForTimeout(3000)
    const afterHost = await listAsSuperuser(request)
    expect(
      afterHost.length,
      `the host error added no row (rows: ${afterHost.map((r) => r.message).join(' | ')})`,
    ).toBe(before)
    expect(afterHost.some((r) => r.message.includes('host app only'))).toBe(false)

    // ---- 3. 100 identical overlay errors -> one row, count 100 ----------
    await page.evaluate(() => {
      for (let i = 0; i < 100; i++) {
        const error = new Error('spam identical')
        error.stack = `Error: spam identical\n    at overlay (${location.origin}/__c11n/overlay.js:1:1)`
        window.dispatchEvent(
          new ErrorEvent('error', {
            message: 'spam identical',
            filename: `${location.origin}/__c11n/overlay.js`,
            error,
          }),
        )
      }
    })

    await expect
      .poll(
        async () => (await listAsSuperuser(request)).filter((r) => r.message === 'spam identical').length,
        { message: 'the spam reports landed as one deduped row', timeout: 15_000 },
      )
      .toBe(1)
    rows = await listAsSuperuser(request)
    const spam = rows.filter((r) => r.message === 'spam identical')
    expect(spam).toHaveLength(1)
    expect(spam[0].count, 'one row accumulated all 100 reports').toBe(100)

    // ---- owner/team can read it; a client cannot ------------------------
    const team = await createUserWithRole('team', 'Error Reader')
    const teamRows = await listErrors(request, team.token)
    expect(teamRows.some((r) => r.id === spam[0].id), 'team can list the report').toBe(true)

    const clientToken = await userToken(client.email)
    const creds = readCreds()
    const clientList = await request.get(`${creds.pbUrl}/api/collections/overlay_errors/records`, {
      headers: { authorization: clientToken },
    })
    const clientItems = clientList.ok() ? ((await clientList.json()) as { items: ErrorRow[] }).items : []
    expect(clientItems, 'a client sees no reports').toHaveLength(0)
    const clientView = await request.get(`${creds.pbUrl}/api/collections/overlay_errors/records/${spam[0].id}`, {
      headers: { authorization: clientToken },
    })
    expect(clientView.status(), 'a client cannot view a report').toBe(404)

    // ---- 4. 20 new signatures a minute, then 429 ------------------------
    const rateUser = await createUserWithRole('team', 'Rate Limit')
    const statuses: number[] = []
    for (let i = 0; i < 21; i++) {
      const res = await request.post(`${creds.pbUrl}/api/c11n/errors`, {
        headers: {
          authorization: rateUser.token,
          origin: creds.baseUrl,
          'content-type': 'application/json',
        },
        data: { message: `rate probe ${Date.now()}-${i}`, count: 1 },
      })
      statuses.push(res.status())
    }
    expect(statuses.slice(0, 20).every((s) => s === 200), `first 20 accepted (got ${statuses.join(',')})`).toBe(true)
    expect(statuses[20], 'the 21st distinct signature is rate limited').toBe(429)
  })

  test('sends only the ADR 0010 page key: no query, no fragment bearer', async ({ page, request }) => {
    const client = await createUser(undefined, 'Beacon Identity')
    await signInAs(page, client.email)
    await page.locator('.c11n-toolbar').waitFor()

    const dispatch = (message: string) =>
      page.evaluate((text) => {
        const error = new Error(text)
        error.stack = `Error: ${text}\n    at overlay (${location.origin}/__c11n/overlay.js:1:1)`
        window.dispatchEvent(
          new ErrorEvent('error', {
            message: text,
            filename: `${location.origin}/__c11n/overlay.js`,
            error,
          }),
        )
      }, message)

    // A review link / OAuth callback: the bearer lives in the fragment and the
    // query, and neither may reach the beacon.
    await page.evaluate(() => history.replaceState(null, '', '/pricing?token=SECRET#t=abcdef'))
    await dispatch('identity probe fragment')
    await expect
      .poll(
        async () => (await listAsSuperuser(request)).find((r) => r.message === 'identity probe fragment')?.url,
        { message: 'the fragment report landed', timeout: 15_000 },
      )
      .toBe('/pricing')

    // A hash router: the route survives, the query inside it does not.
    await page.evaluate(() => history.replaceState(null, '', '/#/reset?token=SECRET'))
    await dispatch('identity probe router')
    await expect
      .poll(
        async () => (await listAsSuperuser(request)).find((r) => r.message === 'identity probe router')?.url,
        { message: 'the router report landed', timeout: 15_000 },
      )
      .toBe('/#/reset')

    const rows = await listAsSuperuser(request)
    expect(rows.some((r) => r.message.includes('identity probe'))).toBe(true)
    expect(JSON.stringify(rows), 'no report anywhere carries the token').not.toContain('SECRET')
  })

  test('sanitizes a real engine stack: overlay top kept, app frames hidden', async ({ page, request, browserName }) => {
    const client = await createUser(undefined, 'Beacon Engine')
    await signInAs(page, client.email)
    await page.locator('.c11n-toolbar').waitFor()

    const origin = await page.evaluate(() => location.origin)

    // Two REAL scripts, each with its own sourceURL: the app's carries a
    // token in its query, the overlay's is the bundle path. The app calls into
    // the overlay and the overlay throws, so every engine produces a stack
    // whose TOP frame is the overlay and whose next frame is the app — in its
    // own syntax (V8 `    at fn (url:l:c)`, WebKit/Firefox `fn@url:l:c`).
    await page.addScriptTag({
      content: `window.__c11nAppFrame = function () { window.__c11nOverlayThrow() }
//# sourceURL=https://app.example/checkout?token=SUPERSECRET&email=a@b.c`,
    })
    await page.addScriptTag({
      content: `window.__c11nOverlayThrow = function () { throw new Error('engine stack probe') }
//# sourceURL=${origin}/__c11n/overlay.js`,
    })

    const raw = await page.evaluate(() => {
      const w = window as unknown as { __c11nAppFrame: () => void }
      try {
        w.__c11nAppFrame()
      } catch (thrown) {
        const error = thrown as Error
        window.dispatchEvent(
          new ErrorEvent('error', {
            message: error.message,
            filename: `${location.origin}/__c11n/overlay.js`,
            error,
          }),
        )
        return error.stack ?? ''
      }
      return ''
    })

    // The engine really did produce its own syntax: an `@` frame outside
    // Chromium, V8's `    at ` inside it. A V8-only regex would see nothing in
    // the first case and keep the app frame verbatim.
    const engineFrame = browserName === 'chromium' ? /^\s+at\s/m : /^[^@\n]*@\S+:\d+:\d+\s*$/m
    expect(raw, `a real ${browserName} stack: ${raw}`).toMatch(engineFrame)
    expect(raw, 'the probe stack names the app script').toContain('app.example')

    await expect
      .poll(
        async () => (await listAsSuperuser(request)).find((r) => r.message === 'engine stack probe')?.stack,
        { message: 'the engine-stack report landed', timeout: 15_000 },
      )
      .toBeTruthy()

    const rows = await listAsSuperuser(request)
    const row = rows.find((r) => r.message === 'engine stack probe')!
    expect(row.stack, 'the overlay frame survives').toContain('/__c11n/overlay.js')
    expect(row.stack, 'the app frames collapse to one marker').toContain('<app frame omitted>')
    const payload = JSON.stringify(row)
    expect(payload, 'no app URL, token or email in the stored report').not.toContain('SUPERSECRET')
    expect(payload).not.toContain('app.example')
    expect(payload).not.toContain('email=')
  })

  test('never forwards app script URLs from a mixed stack (app-patched fetch)', async ({ page, request }) => {
    const client = await createUser(undefined, 'Beacon Privacy')
    await signInAs(page, client.email)
    await page.locator('.c11n-toolbar').waitFor()

    // A real script in the reviewed app's world, with a query token in its
    // URL, that throws for overlay API calls only. The beacon's own endpoint
    // stays open, so a sanitizer regression would actually land a row here.
    await page.addScriptTag({
      content: `
        (() => {
          const original = window.fetch
          window.fetch = function patchedFetch(input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || String(input)
            if (url.indexOf('/__c11n/pb/') !== -1 && url.indexOf('/api/c11n/errors') === -1) {
              throw new Error('app fetch refused ' + url)
            }
            return original.call(this, input, init)
          }
        })()
        //# sourceURL=https://app.example/checkout?token=SUPERSECRET&email=a@b.c
      `,
    })

    // Any overlay API call now throws from app code, with overlay code on the
    // way out: the mixed stack the reviewer reproduced.
    await page.keyboard.press('c')
    await expect(page.locator('.c11n-capture-layer')).toBeVisible()
    await clickAppPoint(page, '#hero-title')
    await page.locator('.c11n-composer-text').fill('this save hits the patched fetch')
    await page.locator('.c11n-composer-save').click()
    await expect(page.locator('.c11n-composer-error')).toBeVisible()

    // The beacon flushes 2s after the first queued error; give it that window
    // plus a margin, then read what actually reached the table.
    await page.waitForTimeout(4000)
    let rows = await listAsSuperuser(request)
    const serialized = JSON.stringify(rows)
    expect(serialized, 'no app URL, token or email in any report').not.toContain('SUPERSECRET')
    expect(serialized).not.toContain('app.example')
    expect(serialized).not.toContain('email=')
    expect(rows.some((r) => r.message.includes('app fetch refused')), 'the app-thrown error is not reported').toBe(
      false,
    )

    // Control: the same page can still report an overlay failure, and that row
    // is clean — so the assertions above are the filter, not a dead beacon.
    await page.evaluate(() => {
      const error = new Error('beacon still alive')
      error.stack = `Error: beacon still alive\n    at overlay (${location.origin}/__c11n/overlay.js:1:1)`
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: 'beacon still alive',
          filename: `${location.origin}/__c11n/overlay.js`,
          error,
        }),
      )
    })
    await expect
      .poll(
        async () => (await listAsSuperuser(request)).filter((r) => r.message === 'beacon still alive').length,
        { message: 'the control report landed', timeout: 15_000 },
      )
      .toBe(1)
    rows = await listAsSuperuser(request)
    const control = rows.find((r) => r.message === 'beacon still alive')!
    expect(control.url).toBe('/')
  })
})
