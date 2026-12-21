import { expect, test } from '@playwright/test'
import {
  claimInvite,
  createUser,
  createUserWithRole,
  inviteAs,
  membersAs,
  openPeople,
  readCreds,
  renewSession,
  revokeAs,
  seedComment,
  sessionToken,
  signInAs,
  superuserTokenFor,
  userByEmail,
  userToken,
} from '../fixtures'

/**
 * 6.9 — year-long sessions that renew while in use, and owner/team revoke.
 *
 * The two halves of ADR 0006's 2026-12-02 amendment:
 *   - expiry was replaced by revocation + sliding renewal, so a session must
 *     survive past the expiry of the token it started with;
 *   - a revoke must end every session at once (tokenKey rotation), stop unused
 *     links, keep new claims out until a re-invite, and never be renew-able.
 *
 * The suite runs one worker on one stack, so every user is created here.
 */

const creds = readCreds()
const SIGN_IN = '/__c11n/auth/'

/** The cookie value the browser context currently holds. */
async function cookieValue(context: import('@playwright/test').BrowserContext): Promise<string> {
  const cookie = (await context.cookies(creds.baseUrl)).find((c) => c.name === 'c11n_session')
  return cookie?.value ?? ''
}

test.describe('6.9 revoke', () => {
  test('a revoked session stops receiving new pins live', async ({ page, request }) => {
    // The realtime half of revoke: tokenKey rotation ends the next HTTP
    // request, but an open SSE stream was authenticated once. The revoke route
    // unregisters the target's clients, so the still-open overlay must not
    // paint a pin for a comment created after the revoke.
    const owner = await createUserWithRole('owner')
    const user = await createUser(undefined, 'Live Revoke Client', 'client')
    await signInAs(page, user.email, 'client')

    // A page identity unique to this test. Other specs seed comments on '/',
    // so a pin count there measures their leftovers as much as this test's —
    // which is what made the race below visible only on the slow cluster link.
    // `normalizePath` keeps `pathname + search`, so a query-only identity is a
    // different comment path to the overlay while remaining the same document.
    const path = `/?revoke-live=${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

    // Seed one comment BEFORE the load: the test still covers "a page that
    // already carries pins". The overlay's toolbar paints as soon as `me()`
    // answers, well before its first comment list resolves (App.vue calls
    // setPath only after isAuthed flips), so a bare `pins.count()` there is
    // not a count of the loaded page. Waiting for the seeded pin to paint is
    // the settled-initial-state signal; on the cluster the count read 0 and
    // the late list then painted a second pin next to the live one.
    await seedComment({ author: owner.id, path, selector: '#hero-title', body: 'existing pin' })

    // The realtime subscription is the second half of the load: App.vue calls
    // startRealtime() right after setPath() without awaiting it, and the SDK
    // registers the client with a POST /api/realtime only after the project-id
    // lookup answers. A comment created before that POST's 204 reaches nobody —
    // PocketBase pushes only to registered clients — so the control below would
    // be measuring the subscription handshake, not the stream. Arm the waiter
    // before the navigation so the response cannot be missed.
    const subscribed = page.waitForResponse(
      (r) => r.url().includes('/__c11n/pb/api/realtime') && r.request().method() === 'POST',
      { timeout: 15_000 },
    )

    await page.goto(creds.baseUrl + path)
    await expect(page.locator('.c11n-toolbar')).toBeVisible()
    const pins = page.locator('.c11n-pin')
    await expect(pins).toHaveCount(1)
    await subscribed

    // Control: realtime works before the revoke — the comment lands as a pin
    // on the open page with no reload, so the "nothing after" assertion below
    // is about the closed stream, not a subscription that never existed.
    const live = await seedComment({ author: owner.id, path, selector: '#hero-title', body: 'live pin' })
    expect(live.id).toBeTruthy()
    await expect(pins).toHaveCount(2)

    const revoked = await revokeAs(request, owner.token, user.id)
    expect(revoked.status, revoked.text).toBe(200)

    await seedComment({ author: owner.id, path, selector: '#hero-title', body: 'after the revoke' })
    await page.waitForTimeout(1500)
    await expect(pins).toHaveCount(2)
  })

  test('an owner revokes a client in the People dialog; the client is bounced to sign-in', async ({
    browser,
  }) => {
    const owner = await createUser(undefined, 'Members Owner', 'owner')
    const client = await createUser(undefined, 'Members Client', 'client')

    const ctxA = await browser.newContext()
    const pageA = await ctxA.newPage()
    await signInAs(pageA, client.email, 'client')
    await pageA.goto(creds.baseUrl + '/')
    await expect(pageA.locator('.c11n-toolbar')).toBeVisible()

    const ctxB = await browser.newContext()
    const pageB = await ctxB.newPage()
    await signInAs(pageB, owner.email, 'owner')
    await pageB.goto(creds.baseUrl + '/')
    const people = await openPeople(pageB)

    const row = people.locator(`.c11n-member[data-member-email="${client.email}"]`)
    await expect(row).toBeVisible()
    await expect(row.locator('.c11n-member-role')).toHaveText('client')

    // Two-step: the first click only arms the confirm.
    await row.locator('.c11n-member-menu-toggle').click()
    await row.locator('.c11n-member-revoke').click()
    await expect(row.locator('.c11n-member-revoke-confirm')).toBeVisible()
    await row.locator('.c11n-member-revoke-confirm').click()
    await expect(row.locator('.c11n-member-disabled-tag')).toBeVisible()

    // A's next navigation is gated: the token was minted before the tokenKey
    // rotation, so the session route no longer knows it.
    await pageA.goto(creds.baseUrl + '/pricing')
    // The expired page is the signed-out state: a plain "not signed in" page
    // with no Continue button (that only exists for a fragment link).
    await expect(pageA).toHaveURL(new RegExp(SIGN_IN.replace(/\//g, '\\/')))
    await expect(pageA.locator('body[data-reason="expired"]')).toBeVisible()
    await expect(pageA.locator('.c11n-toolbar')).toHaveCount(0)

    // ...and the API half of the same cookie is a 401, not a cached identity.
    const me = await pageA.request.get(creds.baseUrl + '/api/c11n/me', {
      headers: { accept: 'application/json' },
    })
    expect(me.status()).toBe(401)

    await ctxA.close()
    await ctxB.close()
  })

  test('a client sees the members but no Revoke (the UI half of "cannot revoke")', async ({ page }) => {
    const client = await createUser(undefined, 'No Revoke Client', 'client')
    const other = await createUser(undefined, 'No Revoke Other', 'client')
    await signInAs(page, client.email, 'client')
    await page.goto(creds.baseUrl + '/')
    const people = await openPeople(page)

    const row = people.locator(`.c11n-member[data-member-email="${other.email}"]`)
    await expect(row).toBeVisible()
    await expect(row.locator('.c11n-member-email')).toHaveText(other.email)
    await expect(people.locator('.c11n-member-revoke')).toHaveCount(0)
  })

  test('revoke kills the unused link, blocks the claim, and a re-invite clears it', async ({
    request,
  }) => {
    const owner = await createUserWithRole('owner')
    const email = `revoke-link-${Date.now()}@example.test`

    const first = await inviteAs(request, owner.token, email, 'client')
    expect(first.status, first.text).toBe(200)
    const target = await userByEmail(email)
    expect(target).toBeDefined()

    // A session from before the revoke, so the same test covers the cookie.
    const claimed = await claimInvite(request, first.link!)
    expect(claimed.status, claimed.body).toBe(200)
    const oldToken = sessionToken(claimed.setCookie!)

    const revoked = await revokeAs(request, owner.token, target!.id)
    expect(revoked.status, revoked.text).toBe(200)

    const after = await userByEmail(email)
    expect(after).toBeDefined()
    // The flag is on the row and the old session is dead.
    const rows = await request.get(
      `${creds.pbUrl}/api/collections/users/records/${target!.id}`,
      { headers: { authorization: await superuserTokenFor() } },
    )
    expect((await rows.json()).disabled).toBe(true)

    const me = await request.get(creds.baseUrl + '/api/c11n/me', {
      headers: { cookie: `c11n_session=${oldToken}`, accept: 'application/json' },
    })
    expect(me.status()).toBe(401)

    // The token itself is dead at PocketBase, not merely hidden by our
    // `disabled` check: the revoke rotated tokenKey. (A direct PB read with
    // the old bearer is the only assertion that can tell those apart.)
    const direct = await request.get(
      `${creds.pbUrl}/api/collections/users/records/${target!.id}`,
      { headers: { authorization: oldToken } },
    )
    // PB answers 404 for an unverifiable bearer on a record view (same
    // answer as "not visible"); the point is that it is not the 200 this
    // token earned before the revoke.
    expect([401, 404]).toContain(direct.status())

    // The revoke marked the unused first link spent; even a copy of it is dead.
    const replay = await claimInvite(request, first.link!)
    expect(replay.status).toBe(410)

    // A re-invite is the undo: same account, disabled cleared, new link works.
    const second = await inviteAs(request, owner.token, email, 'client')
    expect(second.status, second.text).toBe(200)
    const revived = await userByEmail(email)
    const revivedRows = await request.get(
      `${creds.pbUrl}/api/collections/users/records/${revived!.id}`,
      { headers: { authorization: await superuserTokenFor() } },
    )
    expect((await revivedRows.json()).disabled).toBe(false)

    const reclaimed = await claimInvite(request, second.link!)
    expect(reclaimed.status, reclaimed.body).toBe(200)
    expect(reclaimed.setCookie).toBeTruthy()
  })

  test('the revoke matrix: owner team/client, team client, never an owner or yourself', async ({
    request,
  }) => {
    const owner = await createUserWithRole('owner')
    const otherOwner = await createUserWithRole('owner')
    const team = await createUserWithRole('team')
    const otherTeam = await createUserWithRole('team')
    const client = await createUserWithRole('client')
    // A separate client for the "client cannot revoke" cell: the one above is
    // revoked by the owner later in this test, which would 401 its token.
    const clientActor = await createUserWithRole('client')

    // Anonymous and cross-origin are refused before any role logic.
    expect((await revokeAs(request, null, client.id)).status).toBe(401)
    expect((await revokeAs(request, owner.token, team.id, { origin: 'https://evil.test' })).status).toBe(
      403,
    )

    // owner → team, client; never another owner, never self.
    expect((await revokeAs(request, owner.token, otherTeam.id)).status).toBe(200)
    expect((await revokeAs(request, owner.token, client.id)).status).toBe(200)
    expect((await revokeAs(request, owner.token, otherOwner.id)).status).toBe(403)
    expect((await revokeAs(request, owner.token, owner.id)).status).toBe(403)

    // team → client only.
    const teamVictim = await createUser(undefined, 'Team Revoke Client', 'client')
    expect((await revokeAs(request, team.token, teamVictim.id)).status).toBe(200)
    expect((await revokeAs(request, team.token, otherTeam.id)).status).toBe(403)
    expect((await revokeAs(request, team.token, owner.id)).status).toBe(403)

    // client → nobody; but every member may read the list.
    const clientVictim = await createUser(undefined, 'Client Revoke Victim', 'client')
    expect((await revokeAs(request, clientActor.token, clientVictim.id)).status).toBe(403)

    expect((await membersAs(request, owner.token)).status).toBe(200)
    expect((await membersAs(request, team.token)).status).toBe(200)
    expect((await membersAs(request, clientActor.token)).status).toBe(200)
    expect((await membersAs(request, null)).status).toBe(401)
  })

  test("an owner cannot be demoted through the invite route (the revoke back door)", async ({
    request,
  }) => {
    const owner = await createUserWithRole('owner')
    const otherOwner = await createUserWithRole('owner')
    const team = await createUserWithRole('team')

    // owner -> owner as client: the old route accepted this, which made the
    // "owners are not revocable" cell reachable in two steps.
    const demote = await inviteAs(request, owner.token, otherOwner.email, 'client')
    expect(demote.status, demote.text).toBe(403)
    expect((await userByEmail(otherOwner.email))?.role).toBe('owner')

    // ...so the revoke that would have followed is still refused.
    expect((await revokeAs(request, owner.token, otherOwner.id)).status).toBe(403)

    // team cannot touch an owner either, via invite or revoke.
    expect((await inviteAs(request, team.token, otherOwner.email, 'client')).status).toBe(403)
    expect((await revokeAs(request, team.token, otherOwner.id)).status).toBe(403)

    // A superuser keeps the break-glass path: demotion is allowed, and only
    // then does a revoke work.
    const suDemote = await inviteAs(request, null, otherOwner.email, 'client')
    expect(suDemote.status, suDemote.text).toBe(200)
    expect((await userByEmail(otherOwner.email))?.role).toBe('client')
    expect((await revokeAs(request, owner.token, otherOwner.id)).status).toBe(200)
  })
})

test.describe('6.9 renewal', () => {
  const YEAR = 365 * 86400

  test('a stale session is renewed on page load, past the expiry of its own token', async ({
    browser,
  }) => {
    const user = await createUser(undefined, 'Renew Browser', 'client')
    // A deliberately short-lived token, as if this session were nearly over.
    // Renewal is decided per token (exp - TTL), so 90 s is "old enough".
    const short = await userToken(user.email, 90)

    const context = await browser.newContext()
    await context.addCookies([
      {
        name: 'c11n_session',
        value: short,
        url: creds.baseUrl,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    const page = await context.newPage()
    await page.goto(creds.baseUrl + '/')

    // The overlay only renders the toolbar after /me answered, and /me awaits
    // the renewal before it returns — so this waits for the cookie write too.
    await expect(page.locator('.c11n-toolbar')).toBeVisible()

    const renewed = (await context.cookies(creds.baseUrl)).find((c) => c.name === 'c11n_session')
    expect(renewed).toBeDefined()
    expect(renewed!.value).not.toBe(short)
    const originalPayload = JSON.parse(Buffer.from(short.split('.')[1], 'base64url').toString()) as {
      exp: number
    }
    expect(originalPayload.exp - Math.floor(Date.now() / 1000)).toBeLessThan(120)

    // The replacement has a full year, i.e. it outlives the token it replaced.
    expect(renewed!.expires).toBeGreaterThan(Date.now() / 1000 + (YEAR - 600))
    const payload = JSON.parse(
      Buffer.from(renewed!.value.split('.')[1], 'base64url').toString(),
    ) as { exp: number }
    expect(payload.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(YEAR - 120)

    await context.close()
  })

  test('a fresh session is not renewed; a revoked one is refused', async ({ request }) => {
    const owner = await createUserWithRole('owner')
    const user = await createUser(undefined, 'Renew API', 'client')
    const link = await inviteAs(request, owner.token, user.email, 'client')
    const claimed = await claimInvite(request, link.link!)
    expect(claimed.status).toBe(200)
    const token = sessionToken(claimed.setCookie!)

    // Claim just issued this session: it is not stale, so no Set-Cookie.
    const fresh = await renewSession(request, token)
    expect(fresh.status).toBe(200)
    expect(fresh.json?.renewed).toBe(false)
    expect(fresh.setCookie).toBeUndefined()

    // A token whose own lifetime is under a day is stale by construction
    // (exp - TTL is its issue time), which is how this suite fakes a day-old
    // session without waiting a day.
    const old = await userToken(user.email, 90)
    const renewed = await renewSession(request, old)
    expect(renewed.status, renewed.body).toBe(200)
    expect(renewed.json?.renewed).toBe(true)
    const cookie = renewed.setCookie ?? ''
    expect(cookie).toContain('c11n_session=')
    expect(cookie.toLowerCase()).toContain('httponly')
    expect(cookie.toLowerCase()).toContain('samesite=lax')
    expect(cookie.toLowerCase()).toContain(`max-age=${YEAR}`)
    // The old token is still live (static tokens cannot be shortened); the new
    // one is a different token with the full lifetime.
    expect(sessionToken(cookie)).not.toBe(old)

    // CSRF guard: the renewal is a state-changing POST.
    expect((await renewSession(request, old, { origin: 'https://evil.test' })).status).toBe(403)
    expect((await renewSession(request, old, { contentType: 'text/plain' })).status).toBe(415)

    // Revoked: the tokenKey rotation makes the token fail validation, so the
    // renewal is never even considered (no Set-Cookie on a 401).
    expect((await revokeAs(request, owner.token, user.id)).status).toBe(200)
    const revoked = await renewSession(request, old)
    expect(revoked.status).toBe(401)
    expect(revoked.setCookie).toBeUndefined()
  })

  test('two sessions on one account renew independently (no shared clock)', async ({
    request,
  }) => {
    const user = await createUser(undefined, 'Two Device Client', 'client')
    // Two stale sessions for the same user: a phone and a laptop.
    const phone = await userToken(user.email, 90)
    const laptop = await userToken(user.email, 90)

    const first = await renewSession(request, phone)
    expect(first.status, first.body).toBe(200)
    expect(first.json?.renewed).toBe(true)

    // The phone renewing must not make the laptop look fresh: the decision is
    // per presented token, not a row-level `sessionIssuedAt`.
    const second = await renewSession(request, laptop)
    expect(second.status, second.body).toBe(200)
    expect(second.json?.renewed).toBe(true)
    expect(second.setCookie).toBeTruthy()
  })
})
