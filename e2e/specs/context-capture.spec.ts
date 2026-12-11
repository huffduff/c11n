import { expect, test } from '@playwright/test'
import {
  createUser,
  defaultProjectId,
  listComments,
  resetData,
  sessionCookie,
  signInAs,
  TEST_ANCHOR_META,
} from '../fixtures'

/**
 * 6.4 — a comment carries the reviewer's context (viewport, DPR, UA).
 *
 * The paintable viewport excludes the scrollbar gutter, so the stored width is
 * allowed a small delta from the context's 1280; height is exact when the page
 * does not scroll horizontally.
 */

test.beforeEach(async () => {
  await resetData()
})

test('a comment stores viewport, DPR and UA, and the popover shows a context line', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const { user } = await signInAs(page, undefined, 'client')

  await page.locator('.c11n-mode-toggle').click()
  await expect(page.locator('.c11n-capture-layer')).toBeVisible()
  const box = (await page.locator('h1').first().boundingBox())!
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator('.c11n-composer textarea')).toBeVisible()
  await page.locator('.c11n-composer textarea').fill('context captured')
  await page.locator('.c11n-composer-save').click()
  await expect(page.locator('.c11n-composer')).toHaveCount(0)

  // Stored with the comment, next to the anchor.
  const comment = (await listComments()).find((c) => c.body === 'context captured')
  expect(comment).toBeTruthy()
  const meta = comment!.anchorMeta as typeof TEST_ANCHOR_META
  expect(meta.devicePixelRatio, 'devicePixelRatio is stored').toBe(2)
  expect(meta.userAgent, 'userAgent is stored').toContain('Chrome')
  expect(meta.viewport.width).toBeGreaterThanOrEqual(1200)
  expect(meta.viewport.width).toBeLessThanOrEqual(1280)
  expect(meta.viewport.height).toBe(720)

  // Shown in the thread popover as one compact line, raw UA in the title.
  await page.locator('.c11n-pin').first().click()
  await expect(page.locator('.c11n-popover')).toBeVisible()
  const line = page.locator('.c11n-context')
  await expect(line).toContainText('@2x')
  await expect(line).toContainText('Chrome')
  await expect(line).toContainText('/')
  await expect(line).toHaveAttribute('title', /Mozilla\/5\.0/)

  await context.close()
})

test('anchorMeta of ~3 KB is accepted at create (the cap is bytes, not stringified chars)', async ({
  request,
}) => {
  const user = await createUser(undefined, 'Context Keeper')
  const cookie = await sessionCookie(user.email, 'client')
  const project = await defaultProjectId()

  const res = await request.post('/__c11n/pb/api/collections/comments/records', {
    headers: { cookie },
    data: {
      project,
      path: '/',
      selector: 'h1',
      body: 'three KB meta',
      author: user.id,
      anchorMeta: { ...TEST_ANCHOR_META, text: 'x'.repeat(3000) },
    },
  })
  expect(res.status(), await res.text()).toBe(200)
  const stored = (await listComments()).find((c) => c.body === 'three KB meta')
  expect(stored).toBeTruthy()
  expect((stored!.anchorMeta as { text?: string }).text?.length).toBe(3000)
})

test('anchorMeta larger than 4 KB is rejected at create', async ({ request }) => {
  const user = await createUser(undefined, 'Context Abuser')
  const cookie = await sessionCookie(user.email, 'client')
  const project = await defaultProjectId()

  const res = await request.post('/__c11n/pb/api/collections/comments/records', {
    headers: { cookie },
    data: {
      project,
      path: '/',
      selector: 'h1',
      body: 'stuffed meta',
      author: user.id,
      anchorMeta: { ...TEST_ANCHOR_META, text: 'x'.repeat(5000) },
    },
  })
  expect(res.status(), await res.text()).toBe(400)
  expect((await listComments()).length).toBe(0)
})

test('a comment without a complete anchorMeta is refused at create', async ({ request }) => {
  const user = await createUser(undefined, 'Context Skipper')
  const cookie = await sessionCookie(user.email, 'client')
  const project = await defaultProjectId()
  const { userAgent: _dropped, ...noUserAgent } = TEST_ANCHOR_META

  for (const anchorMeta of [undefined, null, {}, noUserAgent]) {
    const res = await request.post('/__c11n/pb/api/collections/comments/records', {
      headers: { cookie },
      data: { project, path: '/', selector: 'h1', body: 'unanchored', author: user.id, anchorMeta },
    })
    expect(res.status(), `${JSON.stringify(anchorMeta)}: ${await res.text()}`).toBe(400)
  }
  expect((await listComments()).length).toBe(0)
})
