import { expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { EXTERNAL, createUser, sessionCookie, signInAs } from '../fixtures'

/**
 * D7 (injection decisions) and D6 (the `/__c11n/pb` allow-list), proven
 * against the running proxy.
 *
 * The pages are static files under examples/demo-vue/public: the vite fixture
 * serves them from there and the go fixture serves the built dist, which
 * includes public/. They are selected for both demo fixtures (testMatch) and
 * skipped in external mode, where those files are not part of the deployment.
 *
 * The injection tests use a browser, not just `request`: finding the insertion
 * point and executing the script are different failures, and only the browser
 * shows that the overlay actually mounted on a page whose markup is unusual.
 */
const overlayTag = '/__c11n/overlay.js'

test.describe('proxy passes the page through byte for byte', () => {
  test.skip(EXTERNAL, 'the demo fixtures (and their static pages) are local-stack only')

  test('a page whose head ends with </HEAD> gets the overlay and mounts it', async ({
    page,
    request,
  }) => {
    const cookie = await sessionCookie((await createUser()).email)
    const html = await request.get('/upper-head.html', { headers: { accept: 'text/html', cookie } })
    expect(html.status()).toBe(200)
    const body = await html.text()
    // Case-insensitive match: the tag is `</HEAD>` and the proxy must insert
    // before it, not fall back to the end of the document.
    expect(body).toContain(overlayTag)
    expect(body.indexOf(overlayTag)).toBeLessThan(body.search(/<\/head>/i))

    await signInAs(page)
    await page.goto('/upper-head.html')
    await expect(page.locator('#c11n-root')).toBeAttached()
    await expect(page.locator('.c11n-toolbar')).toBeVisible()
  })

  test('a document with no </head> gets the overlay and mounts it', async ({ page, request }) => {
    const cookie = await sessionCookie((await createUser()).email)
    const html = await request.get('/no-head.html', { headers: { accept: 'text/html', cookie } })
    expect(html.status()).toBe(200)
    const body = await html.text()
    expect(body).toContain(overlayTag)

    await signInAs(page)
    await page.goto('/no-head.html')
    await expect(page.locator('#c11n-root')).toBeAttached()
    await expect(page.locator('.c11n-toolbar')).toBeVisible()
  })

  test('a navigation to a non-HTML file keeps its Content-Length and bytes', async ({ request }) => {
    // A browser navigation sends `Accept: text/html`; the decision is the
    // RESPONSE Content-Type, so a .bin must pass through untouched. Buffering
    // or re-encoding it would change Content-Length and the bytes.
    const cookie = await sessionCookie((await createUser()).email)
    const file = path.resolve(__dirname, '../../examples/demo-vue/public/sample.bin')
    const want = fs.readFileSync(file)

    const res = await request.get('/sample.bin', { headers: { accept: 'text/html', cookie } })
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type'] ?? '').not.toContain('text/html')
    expect(Number(res.headers()['content-length'])).toBe(want.length)

    const got = await res.body()
    expect(got.length).toBe(want.length)
    expect(got.equals(want)).toBe(true)
    expect(got.toString('utf8')).not.toContain(overlayTag)
  })
})

test.describe('/__c11n/pb allow-list (D6)', () => {
  test.skip(EXTERNAL, 'asserts on the routes this repo ships; a deployment may differ')

  test('an unlisted PocketBase route is 404, a token-minting route stays 403', async ({ request }) => {
    const cookie = await sessionCookie((await createUser()).email)

    // The superuser API is reachable on the admin listener, never through the
    // public prefix: the whole-PocketBase proxy is gone.
    const unlisted = await request.get('/__c11n/pb/api/collections/_superusers/records', {
      headers: { cookie },
    })
    expect(unlisted.status()).toBe(404)

    // A token-minting route still answers 403 before PocketBase sees it: this
    // is the I-1 rule the old proxy config enforced, kept verbatim.
    const minting = await request.get('/__c11n/pb/api/collections/users/auth-with-password', {
      headers: { cookie },
    })
    expect(minting.status()).toBe(403)

    // Control: a route the overlay actually uses is still proxied. Without
    // this, both answers above could be "everything under the prefix is 404".
    const allowed = await request.get('/__c11n/pb/api/c11n/me', { headers: { cookie } })
    expect(allowed.status()).toBe(200)
  })
})
