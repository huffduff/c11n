import { expect, test, type Page } from '@playwright/test'
import {
  createUser,
  listComments,
  listReplies,
  resetData,
  seedComment,
  sessionCookie,
  signInAs,
} from '../fixtures'

/**
 * 6.6 — edit and delete your own comments and replies (ADR 0008).
 *
 * The API cells live in permissions-matrix.spec.ts; this spec is the reviewer's
 * half: the buttons a role sees, the inline editor, and what another signed-in
 * viewer's overlay does while it is open (realtime update/delete).
 */

test.beforeEach(async () => {
  await resetData()
})

/** Open the sidebar and the row whose text contains `text`. */
async function openRow(page: Page, text: string): Promise<void> {
  if (!(await page.locator('.c11n-sidebar').isVisible())) {
    await page.locator('.c11n-sidebar-toggle').click()
  }
  const row = page.locator('.c11n-sidebar-row', { hasText: text })
  await expect(row).toBeVisible()
  await row.click()
  await expect(page.locator('.c11n-popover')).toBeVisible()
}

test('a client edits its own comment and another viewer sees the new text', async ({
  browser,
}) => {
  const clientPage = await (await browser.newContext()).newPage()
  const teamPage = await (await browser.newContext()).newPage()

  const { user: client } = await signInAs(clientPage, undefined, 'client')
  const comment = await seedComment({ author: client.id, body: 'the price is too high' })

  await clientPage.reload()
  await openRow(clientPage, 'the price is too high')
  await teamPage.goto('/')
  await signInAs(teamPage, undefined, 'team')
  await teamPage.reload()
  await openRow(teamPage, 'the price is too high')

  await clientPage.locator('.c11n-popover-edit').click()
  const editor = clientPage.locator('.c11n-comment-edit-text')
  await expect(editor).toHaveValue('the price is too high')
  await editor.fill('actually the price is fair')
  await clientPage.locator('.c11n-comment-edit-save').click()

  await expect(clientPage.locator('.c11n-popover-body')).toHaveText('actually the price is fair')
  await expect(clientPage.locator('.c11n-edited')).toHaveText('(edited)')

  // The other viewer's OPEN thread and sidebar row update over realtime.
  await expect(teamPage.locator('.c11n-popover-body')).toHaveText('actually the price is fair')
  await expect(teamPage.locator('.c11n-edited')).toHaveText('(edited)')
  await expect(teamPage.locator('.c11n-sidebar-row')).toContainText('actually the price is fair')

  await expect
    .poll(async () => (await listComments()).find((c) => c.id === comment.id)?.body)
    .toBe('actually the price is fair')
  const stored = (await listComments()).find((c) => c.id === comment.id)
  expect(stored?.editedAt).toBeTruthy()
})

test("a client sees no Edit/Delete on another's comment, and the API rejects both", async ({
  page,
  request,
}) => {
  const { user: client } = await signInAs(page, undefined, 'client')
  const other = await createUser(undefined, 'Someone Else', 'team')
  const theirs = await seedComment({ author: other.id, body: 'not mine to touch' })

  await page.reload()
  await openRow(page, 'not mine to touch')
  await expect(page.locator('.c11n-popover-edit')).toHaveCount(0)
  await expect(page.locator('.c11n-popover-delete')).toHaveCount(0)

  // UI is a courtesy; the rules are the control.
  const cookie = await sessionCookie(client.email, 'client')
  const edited = await request.patch(
    `/__c11n/pb/api/collections/comments/records/${theirs.id}`,
    { headers: { cookie }, data: { body: 'hijacked' } },
  )
  expect([403, 404]).toContain(edited.status())
  const deleted = await request.delete(`/__c11n/pb/api/collections/comments/records/${theirs.id}`, {
    headers: { cookie },
  })
  expect([403, 404]).toContain(deleted.status())
  expect((await listComments()).find((c) => c.id === theirs.id)?.body).toBe('not mine to touch')
})

test("the owner deletes another's comment and every viewer loses the pin and row", async ({
  browser,
}) => {
  const ownerPage = await (await browser.newContext()).newPage()
  const viewerPage = await (await browser.newContext()).newPage()

  const { user: viewer } = await signInAs(viewerPage, undefined, 'client')
  const doomed = await seedComment({
    author: viewer.id,
    selector: '#hero-title',
    body: 'this thread is going away',
  })

  await viewerPage.reload()
  await expect(viewerPage.locator('.c11n-pin')).toHaveCount(1)
  await openRow(viewerPage, 'this thread is going away')

  await ownerPage.goto('/')
  await signInAs(ownerPage, undefined, 'owner')
  await ownerPage.reload()
  await openRow(ownerPage, 'this thread is going away')

  // The owner may delete but never edit someone else's words.
  await expect(ownerPage.locator('.c11n-popover-edit')).toHaveCount(0)
  await ownerPage.locator('.c11n-popover-delete').click()
  await ownerPage.locator('.c11n-popover-delete-confirm').click()

  await expect(ownerPage.locator('.c11n-popover')).toHaveCount(0)
  // The other viewer's open thread closes, and the pin + row disappear.
  await expect(viewerPage.locator('.c11n-popover')).toHaveCount(0)
  await expect(viewerPage.locator('.c11n-pin')).toHaveCount(0)
  await expect(viewerPage.locator('.c11n-sidebar-row')).toHaveCount(0)
  expect((await listComments()).find((c) => c.id === doomed.id)).toBeUndefined()
})

test('a reply can be edited and deleted; deleting it leaves the thread', async ({ page }) => {
  const { user: client } = await signInAs(page, undefined, 'client')
  const thread = await seedComment({ author: client.id, body: 'the thread stays' })

  await page.reload()
  await openRow(page, 'the thread stays')
  await page.locator('.c11n-popover-reply-text').fill('first draft')
  await page.locator('.c11n-reply-submit').click()
  await expect(page.locator('.c11n-popover-reply-body')).toHaveText('first draft')

  await page.locator('.c11n-reply-edit').click()
  const editor = page.locator('.c11n-reply-edit-text')
  await expect(editor).toHaveValue('first draft')
  await editor.fill('better wording')
  await page.locator('.c11n-reply-edit-save').click()

  await expect(page.locator('.c11n-popover-reply-body')).toHaveText('better wording')
  await expect(page.locator('.c11n-edited')).toHaveText('(edited)')
  await expect.poll(async () => (await listReplies(thread.id)).map((r) => r.body)).toEqual(['better wording'])
  expect((await listReplies(thread.id))[0].editedAt).toBeTruthy()

  await page.locator('.c11n-reply-delete').click()
  await page.locator('.c11n-reply-delete-confirm').click()
  await expect(page.locator('.c11n-popover-reply-body')).toHaveCount(0)
  // The comment itself — and its popover — is untouched.
  await expect(page.locator('.c11n-popover')).toBeVisible()
  await expect(page.locator('.c11n-popover-body')).toHaveText('the thread stays')
  await expect.poll(async () => (await listReplies(thread.id)).length).toBe(0)
  expect((await listComments()).find((c) => c.id === thread.id)).toBeTruthy()
})
