import { expect, test, type Browser } from '@playwright/test'
import {
  createUser,
  openPeople,
  readCreds,
  resetData,
  seedComment,
  signInAs,
  superuserTokenFor,
  type PbUser,
} from '../fixtures'

/**
 * Server push for people (c11n/presence, c11n/members) and author names on
 * every live event, through the real proxy and PocketBase's SSE stream.
 */

test.beforeEach(async () => {
  await resetData()
})

async function openAs(browser: Browser, user: PbUser) {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await signInAs(page, user.email, user.role)
  await page.locator('.c11n-toolbar').waitFor()
  return { ctx, page }
}

/**
 * Ids in the toolbar stack (the online list minus me). Presence is
 * server-wide and earlier specs' browsers may still be inside their grace
 * period, so assertions are about this test's own users only.
 */
const stackIds = (page: import('@playwright/test').Page) =>
  page.locator('.c11n-stack-avatar').evaluateAll((els) => els.map((el) => el.getAttribute('data-user-id')))

/** Ids badged online in the People dialog's one members list. */
const onlineIds = (page: import('@playwright/test').Page) =>
  page
    .locator('.c11n-member[data-online="true"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-user-id')))

test('who is online appears and leaves in another browser without a reload', async ({ browser }) => {
  const ann = await createUser(undefined, 'Ann Online', 'client')
  const bob = await createUser(undefined, 'Bob Online', 'team')

  const a = await openAs(browser, ann)
  const b = await openAs(browser, bob)
  try {
    // Each sees the other, never themselves, in the stack.
    await expect.poll(() => stackIds(a.page), { timeout: 10_000 }).toContain(bob.id)
    expect(await stackIds(a.page)).not.toContain(ann.id)
    await expect.poll(() => stackIds(b.page), { timeout: 10_000 }).toContain(ann.id)
    const bobsAvatar = a.page.locator(`.c11n-stack-avatar[data-user-id="${bob.id}"]`)
    await expect(bobsAvatar).toHaveAttribute('aria-label', 'Bob Online')
    await expect(bobsAvatar).toHaveText('BO')

    // A reload is not a leave (the server waits out a grace period).
    await b.page.reload()
    await b.page.locator('.c11n-toolbar').waitFor()
    await a.page.waitForTimeout(1_000)
    expect(await stackIds(a.page)).toContain(bob.id)

    // The dialog badges both online, and marks me.
    const people = await openPeople(a.page)
    await expect.poll(() => onlineIds(a.page)).toEqual(expect.arrayContaining([ann.id, bob.id]))
    await expect(people.locator(`.c11n-member[data-user-id="${ann.id}"] .c11n-member-you`)).toBeVisible()

    // Closing Bob's only page takes him offline after the grace period, live;
    // he stays listed as a member.
    await b.ctx.close()
    await expect.poll(() => onlineIds(a.page), { timeout: 15_000 }).not.toContain(bob.id)
    await expect(people.locator(`.c11n-member[data-user-id="${bob.id}"]`)).toBeVisible()
    await a.page.locator('.c11n-people-close').click()
    expect(await stackIds(a.page)).not.toContain(bob.id)
  } finally {
    await a.ctx.close()
    await b.ctx.close().catch(() => {})
  }
})

test("another author's name arrives with a live comment", async ({ browser }) => {
  const viewer = await createUser(undefined, 'Viewer', 'client')
  const author = await createUser(undefined, 'Remote Author', 'team')
  const v = await openAs(browser, viewer)
  try {
    await v.page.locator('.c11n-sidebar-toggle').click()
    await seedComment({ author: author.id, path: '/', selector: '#hero-title', body: 'live with a name' })
    const row = v.page.locator('.c11n-sidebar-row', { hasText: 'live with a name' })
    await expect(row).toBeVisible({ timeout: 10_000 })
    await expect(row.locator('.c11n-sidebar-row-author')).toHaveText('Remote Author')
  } finally {
    await v.ctx.close()
  }
})

// Every member reads the roster and hears its changes (ADR 0008); only
// owner/team get Revoke.
test('the roster updates live for everyone; a client cannot revoke', async ({ browser }) => {
  const owner = await createUser(undefined, 'Roster Owner', 'owner')
  const target = await createUser(undefined, 'Roster Client', 'client')
  const bystander = await createUser(undefined, 'Roster Bystander', 'client')

  // Two owner tabs: the revoke happens in one, the other must see it pushed.
  const o = await openAs(browser, owner)
  const second = await o.ctx.newPage()
  await second.goto(readCreds().baseUrl + '/')
  await second.locator('.c11n-toolbar').waitFor()
  const c = await openAs(browser, bystander)
  try {
    const watching = await openPeople(second)
    const row = watching.locator(`.c11n-member[data-member-email="${target.email}"]`)
    await expect(row).toBeVisible()
    await expect(row.locator('.c11n-member-disabled-tag')).toHaveCount(0)

    const acting = await openPeople(o.page)
    const actingRow = acting.locator(`.c11n-member[data-member-email="${target.email}"]`)
    await actingRow.locator('.c11n-member-menu-toggle').click()
    await actingRow.locator('.c11n-member-revoke').click()
    await actingRow.locator('.c11n-member-revoke-confirm').click()

    // Pushed to the other tab, no reload or reopen.
    await expect(row.locator('.c11n-member-disabled-tag')).toBeVisible({ timeout: 10_000 })

    const clientPeople = await openPeople(c.page)
    const clientRow = clientPeople.locator(`.c11n-member[data-member-email="${target.email}"]`)
    await expect(clientRow.locator('.c11n-member-disabled-tag')).toBeVisible()
    await expect(clientPeople.locator('.c11n-member-revoke')).toHaveCount(0)
    const status = await c.page.evaluate(async () => (await fetch('/__c11n/pb/api/c11n/members')).status)
    expect(status).toBe(200)
  } finally {
    await o.ctx.close()
    await c.ctx.close()
  }
})

test("a member viewing another user gets the name, never the email or flags", async ({ request }) => {
  const viewer = await createUser(undefined, 'Redaction Viewer', 'client')
  const other = await createUser(undefined, 'Redaction Other', 'team')
  const creds = readCreds()
  const token = (
    (await (
      await request.post(`${creds.pbUrl}/api/collections/users/impersonate/${viewer.id}`, {
        headers: { authorization: await superuserTokenFor() },
        data: { duration: 600 },
      })
    ).json()) as { token: string }
  ).token
  const res = await request.get(`${creds.pbUrl}/api/collections/users/records/${other.id}`, {
    headers: { authorization: token },
  })
  expect(res.status(), await res.text()).toBe(200)
  const body = (await res.json()) as Record<string, unknown>
  expect(body.name).toBe('Redaction Other')
  for (const hidden of ['email', 'emailVisibility', 'verified', 'disabled']) {
    expect(body, `${hidden} is hidden`).not.toHaveProperty(hidden)
  }
})
