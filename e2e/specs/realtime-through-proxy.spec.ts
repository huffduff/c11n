import { expect, test } from '@playwright/test'
import { EventSource } from 'eventsource'
import {
  createUser,
  defaultProjectId,
  readCreds,
  resetData,
  seedComment,
  sessionCookie,
} from '../fixtures'

/**
 * Round 1 review, item 1: realtime must work THROUGH the review origin.
 *
 * The existing realtime-scope.spec.ts subscribes on creds.pbUrl (PocketBase's
 * admin port), so it never exercised the public proxy. That left the
 * POST /api/realtime allow-list entry — the SDK's subscription handshake after
 * PB_CONNECT — unverified end to end: without it the SSE stream connects but
 * no collection event is ever delivered.
 *
 * This spec does what the browser overlay does: it opens the stream on
 * /__c11n/pb/api/realtime on the review origin and authenticates ONLY with the
 * httpOnly c11n_session cookie (the proxy turns it into Authorization). The
 * `eventsource` client accepts a custom fetch, which is how a Node test can
 * send that cookie.
 */
const REALTIME_PATH = '/__c11n/pb/api/realtime'
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

test.beforeEach(async () => {
  await resetData()
})

test('a create event reaches a subscriber on the review origin', async () => {
  const creds = readCreds()
  const user = await createUser(undefined, 'Realtime Proxy User')
  const cookie = await sessionCookie(user.email)
  const url = `${creds.baseUrl}${REALTIME_PATH}`

  const es = new EventSource(url, {
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), cookie },
      }),
  })

  const events: Array<{ action?: string; record?: { id?: string; body?: string } }> = []

  try {
    // PocketBase's realtime handshake: the stream first emits PB_CONNECT with
    // the client id in lastEventId, then the client POSTs its subscriptions.
    const clientId = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no PB_CONNECT on ${url} within 10s`)),
        10_000,
      )
      es.addEventListener('PB_CONNECT', (event) => {
        clearTimeout(timer)
        resolve((event as MessageEvent).lastEventId)
      })
      es.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error(`realtime stream failed on ${url}`))
      })
    })
    expect(clientId, 'PB_CONNECT carried a client id').toBeTruthy()

    es.addEventListener('comments', (event) => {
      events.push(JSON.parse((event as MessageEvent).data) as (typeof events)[number])
    })

    const subscribed = await fetch(url, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, subscriptions: ['comments'] }),
    })
    expect(subscribed.ok, `realtime subscribe POST -> ${subscribed.status}`).toBe(true)

    // Creating a record is the trigger; it happens as a superuser, so the
    // only authenticated party here is the cookie-backed subscriber.
    const seeded = await seedComment({
      author: user.id,
      project: await defaultProjectId(),
      path: '/',
      selector: '#hero-title',
      body: 'created while subscribed through the proxy',
    })

    await expect
      .poll(() => events.filter((e) => e.record?.id === seeded.id).length, {
        message: 'a comments create event for the seeded record',
        timeout: 10_000,
      })
      .toBeGreaterThan(0)

    const created = events.find((e) => e.record?.id === seeded.id)
    expect(created?.action).toBe('create')
    expect(created?.record?.body).toBe('created while subscribed through the proxy')

    // The stream must stay open (not a buffered one-shot response): a second
    // create after the first event is delivered too.
    const second = await seedComment({
      author: user.id,
      project: await defaultProjectId(),
      path: '/',
      selector: '#hero-title',
      body: 'second event on the same stream',
    })
    for (let i = 0; i < 100 && !events.some((e) => e.record?.id === second.id); i++) await sleep(100)
    expect(events.some((e) => e.record?.id === second.id), 'second create on the same SSE stream').toBe(true)
  } finally {
    es.close()
  }
})
