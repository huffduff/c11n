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
 *      (client batching + server 5-minute dedupe);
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
    const apiRow = rows.find((r) => r.message.includes('overlay api 500')) ?? rows[0]
    expect(apiRow.user, 'the row belongs to the signed-in reviewer').toBe(client.id)
    expect(apiRow.url, 'the page key, not the full URL').toBe('/')

    // ---- 2. a host-app error is never reported --------------------------
    const before = rows.length
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('host app only, never reported')
      }, 0)
    })
    await page.waitForTimeout(3000)
    const afterHost = await listAsSuperuser(request)
    expect(afterHost.length, 'the host error added no row').toBe(before)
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
})
