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
 * 6.8 — the overlay error beacon (structural attribution).
 *
 * Four things, in the order a failure would happen:
 *   1. an overlay API failure (the comment create forced to 500) shows up as
 *      ONE row, owned by the signed-in reviewer, with `context` = api.request;
 *   2. the reviewed app's own errors are NOT reported (there is no window
 *      listener to see them);
 *   3. repeated identical overlay errors collapse into one row whose count
 *      grows (client batching + server signature dedupe);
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
  context: string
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
      .poll(
        async () =>
          (await listAsSuperuser(request)).some(
            (r) => r.message.includes('overlay api 500') && r.user === client.id,
          ),
        {
          message: 'the overlay failure was beaconed',
          timeout: 15_000,
        },
      )
      .toBe(true)

    let rows = await listAsSuperuser(request)
    const apiRow = rows.find((r) => r.message.includes('overlay api 500') && r.user === client.id)
    expect(apiRow, 'the overlay API-failure row is what this test is about').toBeDefined()
    expect(apiRow!.user, 'the row belongs to the signed-in reviewer').toBe(client.id)
    expect(apiRow!.url, 'the page key, not the full URL').toBe('/')
    expect(apiRow!.context, 'the call site is part of the report').toBe('api.request')
    expect(apiRow!.stack, 'a stack never carries a query string').not.toMatch(/[?#]/)
    for (const line of apiRow!.stack.split('\n').filter(Boolean)) {
      expect(line, 'every kept frame is the overlay bundle').toContain('/__c11n/overlay.js')
    }

    // ---- 2. a host-app error is never reported --------------------------
    const before = rows.filter((r) => r.user === client.id).length
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('host app only, never reported')
      }, 0)
    })
    await page.waitForTimeout(3000)
    const afterHost = await listAsSuperuser(request)
    expect(
      afterHost.filter((r) => r.user === client.id).length,
      `the host error added no row (rows: ${afterHost.map((r) => r.message).join(' | ')})`,
    ).toBe(before)
    expect(afterHost.some((r) => r.message.includes('host app only'))).toBe(false)

    // ---- 3. repeated identical overlay errors -> one row, count grows ----
    // The composer (and its 500 route) is still open: every Save is the same
    // overlay failure at the same call site, so the client collapses the batch
    // and the server folds it into the row already there.
    rows = await listAsSuperuser(request)
    const countBefore = rows.find((r) => r.message.includes('overlay api 500') && r.user === client.id)!.count
    for (let i = 0; i < 4; i++) {
      await page.locator('.c11n-composer-save').click()
      await page.waitForTimeout(300)
    }
    await expect
      .poll(
        async () =>
          (await listAsSuperuser(request)).find(
            (r) => r.message.includes('overlay api 500') && r.user === client.id,
          )?.count ?? 0,
        { message: 'repeats folded into the same row', timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(countBefore + 4)
    rows = await listAsSuperuser(request)
    const spam = rows.filter((r) => r.message.includes('overlay api 500') && r.user === client.id)
    expect(spam, 'still exactly one row').toHaveLength(1)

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

    // One real overlay failure per probe (the comment create is forced to
    // 500), with a distinct message so the two signatures stay apart. There is
    // no window listener to fake a report through any more.
    let message = 'identity probe fragment'
    await page.route(/\/api\/collections\/comments\/records(?:\?|$)/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message }) })
    })

    const openComposer = async () => {
      await page.keyboard.press('c')
      await expect(page.locator('.c11n-capture-layer')).toBeVisible()
      await clickAppPoint(page, '#hero-title')
      await expect(page.locator('.c11n-composer')).toBeVisible()
      await page.locator('.c11n-composer-text').fill('page identity probe')
    }
    const urlOf = async (msg: string) =>
      (await listAsSuperuser(request)).find((r) => r.message === msg && r.user === client.id)?.url

    // A review link / OAuth callback: the bearer lives in the fragment and the
    // query, and neither may reach the beacon. The path is set BEFORE the
    // composer opens: a path change is a page change, and the overlay closes
    // the composer on it (so each probe re-opens it).
    await page.evaluate(() => history.replaceState(null, '', '/pricing?token=SECRET#t=abcdef'))
    await openComposer()
    await page.locator('.c11n-composer-save').click()
    await expect
      .poll(() => urlOf('identity probe fragment'), { message: 'the fragment report landed', timeout: 15_000 })
      .toBe('/pricing')

    // A hash router: the route survives, the query inside it does not.
    await page.locator('.c11n-composer-cancel').click()
    message = 'identity probe router'
    await page.evaluate(() => history.replaceState(null, '', '/#/reset?token=SECRET'))
    await openComposer()
    await page.locator('.c11n-composer-save').click()
    await expect
      .poll(() => urlOf('identity probe router'), { message: 'the router report landed', timeout: 15_000 })
      .toBe('/#/reset')

    const rows = await listAsSuperuser(request)
    expect(rows.some((r) => r.message.includes('identity probe'))).toBe(true)
    expect(JSON.stringify(rows), 'no report anywhere carries the token').not.toContain('SECRET')
  })

  test('reports an app-patched fetch failure through the overlay catch, keeping only overlay frames', async ({
    page,
    request,
  }) => {
    const client = await createUser(undefined, 'Beacon Privacy')
    await signInAs(page, client.email)
    await page.locator('.c11n-toolbar').waitFor()

    // A real script in the reviewed app's world, with a query token in its
    // URL, that throws for overlay API calls only. The beacon's own endpoint
    // stays open so a real report can go out.
    await page.addScriptTag({
      content: `
        (() => {
          const original = window.fetch
          window.__c11nOrigFetch = original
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

    // The overlay's own catch (the backend client's failure policy) sees the throw: it IS the
    // overlay's failure from the product's point of view, so it is reported —
    // with a stack that keeps only overlay-bundle frames.
    await page.keyboard.press('c')
    await expect(page.locator('.c11n-capture-layer')).toBeVisible()
    await clickAppPoint(page, '#hero-title')
    await page.locator('.c11n-composer-text').fill('this save hits the patched fetch')
    await page.locator('.c11n-composer-save').click()
    await expect(page.locator('.c11n-composer-error')).toBeVisible()

    await expect
      .poll(
        async () =>
          (await listAsSuperuser(request)).some(
            (r) => r.message.includes('app fetch refused') && r.user === client.id,
          ),
        { message: 'the overlay catch reported the failure', timeout: 15_000 },
      )
      .toBe(true)

    let rows = await listAsSuperuser(request)
    const row = rows.find((r) => r.message.includes('app fetch refused') && r.user === client.id)!
    expect(row.context).toBe('api.request')
    for (const line of row.stack.split('\n').filter(Boolean)) {
      expect(line, 'only overlay frames survive').toContain('/__c11n/overlay.js')
    }
    const payload = JSON.stringify(row)
    expect(payload, 'no app URL, token or email in the stored report').not.toContain('SUPERSECRET')
    expect(payload).not.toContain('app.example')
    expect(payload).not.toContain('email=')

    // Control: with the real fetch restored and the comment create forced to
    // 500, the same page still reports a clean overlay failure and the page key
    // is the path only.
    await page.evaluate(() => {
      ;(window as unknown as { fetch: typeof fetch }).fetch = (
        window as unknown as { __c11nOrigFetch: typeof fetch }
      ).__c11nOrigFetch
    })
    await page.route(/\/api\/collections\/comments\/records(?:\?|$)/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'beacon still alive' }),
      })
    })
    await page.locator('.c11n-composer-save').click()
    await expect
      .poll(
        async () =>
          (await listAsSuperuser(request)).filter(
            (r) => r.message === 'beacon still alive' && r.user === client.id,
          ).length,
        { message: 'the control report landed', timeout: 15_000 },
      )
      .toBe(1)
    rows = await listAsSuperuser(request)
    const control = rows.find((r) => r.message === 'beacon still alive' && r.user === client.id)!
    expect(control.url).toBe('/')
    expect(control.stack).toContain('/__c11n/overlay.js')
    expect(control.stack).not.toContain('app frame omitted')
  })
})
