import { expect, test, type Browser, type BrowserContext, type ConsoleMessage, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fixtureName, listComments, realworldEnv, resetData, signInAs, upstreamUrl } from '../fixtures'

/**
 * Compatibility probe: the Phase 4 target — mutoe/vue3-realworld-example-app at
 * the pin, in its own Vite dev server — behind the proxy (ADR 0009).
 *
 * The app is a Vue 3 SPA on HASH routing (`/#/article/:slug`): the URL path is
 * always `/`, only the fragment changes. Its API is cross-origin
 * (`VITE_API_HOST`, https://api.realworld.show by default), so it never goes
 * through c11n's proxy: the probe mocks it in the browser from the PINNED
 * CHECKOUT'S OWN fixtures (`playwright/fixtures/*.json`, read at runtime — never
 * copied here), exactly like the app's own Playwright suite does. A catch-all
 * for the API origin records and aborts anything no mock answers, and every
 * test asserts that list is empty, so a missing mock fails loudly instead of
 * quietly reaching the live demo API.
 *
 * Each route check compares the proxy against the same route loaded DIRECTLY on
 * the upstream (http://127.0.0.1:15175) in a separate context with the same
 * mocks and the same viewport: that is the only way to tell "the app logs
 * this" from "the proxy introduced it".
 *
 * c11n's own identity gate still applies in front of the app, which is why
 * every test signs in first. The app's own sign-in is mocked (that is the point
 * of the mocks) and is exercised once, end to end.
 *
 * A failing check is a FINDING, not something to fix here: it is committed as
 * `test.fail()` with the symptom and the evidence in the annotation and the
 * comments. Fixes belong to task 4.3.
 */
const fixture = fixtureName()
const UPSTREAM = upstreamUrl()
const REVIEW_ORIGIN = new URL(process.env.C11N_E2E_BASE_URL ?? 'http://127.0.0.1:18080').origin

/** The app's own selectors, taken from the pinned checkout's source. */
const ARTICLE_ANCHOR = '[data-testid=article-body] h1'
const ARTICLE_PATH = '/#/article/article-title'
const PROFILE_PATH = '/#/profile/ma0dong'

// ---------------------------------------------------------------------------
// API mocks (the checkout's fixtures, served from the browser)
// ---------------------------------------------------------------------------

let cachedEnv: { dir: string; apiHost: string } | null = null
function appEnv(): { dir: string; apiHost: string } {
  cachedEnv ??= realworldEnv()
  return cachedEnv
}

/** Parse one of the pinned checkout's own fixture files, at run time. */
function appFixture(name: string): unknown {
  const file = path.join(appEnv().dir, 'playwright', 'fixtures', name)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 1x1 PNG: the fixtures point their avatars at external hosts. */
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

interface JsonMock {
  /** How the request is named in the failure message. */
  label: string
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Matched on the API path only (query string excluded). */
  path: RegExp
  /** Fixture file name under the checkout's playwright/fixtures/, or a literal body. */
  fixture?: string
  json?: unknown
  status?: number
}

/**
 * What the pinned app asks for on the routes this probe visits — read off its
 * own suite and its composables, not guessed:
 *   /api/articles?limit=10&offset=0        home feed (use-articles.ts)
 *   /api/articles?author=<u>&limit=..      profile feed
 *   /api/tags                              popular tags (use-tags.ts)
 *   /api/articles/<slug>                   article detail
 *   /api/articles/<slug>/comments          article comments
 *   /api/profiles/<username>               profile header, comment-form avatar
 *   /api/users/login                       mocked sign-in
 */
const MOCKS: JsonMock[] = [
  { label: 'articles (feed)', method: 'GET', path: /^\/api\/articles$/, fixture: 'articles.json' },
  { label: 'articles feed (my feed)', method: 'GET', path: /^\/api\/articles\/feed$/, fixture: 'articles.json' },
  { label: 'tags', method: 'GET', path: /^\/api\/tags$/, fixture: 'tags.json' },
  { label: 'article comments', method: 'GET', path: /^\/api\/articles\/[^/]+\/comments$/, fixture: 'article-comments.json' },
  { label: 'article detail', method: 'GET', path: /^\/api\/articles\/[^/]+$/, fixture: 'article.json' },
  { label: 'profile', method: 'GET', path: /^\/api\/profiles\/[^/]+$/, fixture: 'profile.json' },
  { label: 'login', method: 'POST', path: /^\/api\/users\/login$/, fixture: 'user.json' },
]

/**
 * The app's own HTML and fixtures point at public CDNs: an icon font and three
 * webfonts (code.ionicframework.com, fonts.googleapis.com, fonts.gstatic.com)
 * and the avatars on the fixture articles (static.realworld.io,
 * 64.media.tumblr.com). None of them is the reviewed app or the proxy, and this
 * box (like CI) has no outbound DNS, so every load would log
 * `net::ERR_NAME_NOT_RESOLVED` — and whether that lands before or after the
 * settle window is a timing accident, which is exactly the kind of noise a
 * like-for-like console comparison must not depend on. Answering them (empty
 * stylesheet, 1x1 image) keeps the run offline and both loads identical.
 */
const VENDOR_HOSTS: Array<{ host: string; type: string }> = [
  { host: 'code.ionicframework.com', type: 'text/css' },
  { host: 'fonts.googleapis.com', type: 'text/css' },
  { host: 'fonts.gstatic.com', type: 'text/css' },
  { host: 'static.realworld.io', type: 'image/png' },
  { host: '64.media.tumblr.com', type: 'image/png' },
]

async function installVendorMocks(context: BrowserContext): Promise<void> {
  for (const { host, type } of VENDOR_HOSTS) {
    await context.route(`https://${host}/**`, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'content-type': type },
        body: type === 'image/png' ? PIXEL_PNG : '/* offline */',
      }),
    )
  }
}

interface Mocked {
  /** `${method} ${url}` for every API request no mock answered, in order. */
  unmocked: string[]
  /** The same for requests the mocks answered: proves the mocks were used, not bypassed. */
  answered: string[]
}

/**
 * Install the API mocks on a CONTEXT, so every page in it (the probe's page and
 * any it opens) sees the same API — and so the direct-load comparison gets the
 * identical table. Returns live arrays the caller asserts on at the end.
 *
 * Every request the app makes carries `content-type: application/json` (and an
 * Authorization header once signed in), which is not CORS-safelisted, so each
 * one is preceded by an OPTIONS preflight. A cross-origin fulfill is subject to
 * the browser's CORS check like a real response, so both the preflight and the
 * answer carry the headers the live API sends.
 */
async function installApiMocks(context: BrowserContext): Promise<Mocked> {
  const { apiHost } = appEnv()
  const apiOrigin = new URL(apiHost).origin
  const mocked: Mocked = { unmocked: [], answered: [] }
  await installVendorMocks(context)

  await context.route(`${apiOrigin}/**`, async (route) => {
    const request = route.request()
    const method = request.method()
    const url = new URL(request.url())
    const cors = {
      'access-control-allow-origin': request.headers().origin ?? '*',
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization',
    }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })

    // Avatars in the fixtures live on the API host. Answering them keeps the
    // "unmocked" list about the API, not about image 404s, and the app's <img>
    // loads are not CORS-checked.
    if (method === 'GET' && url.pathname.startsWith('/images/')) {
      mocked.answered.push(`${method} ${url.href}`)
      return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'image/png' }, body: PIXEL_PNG })
    }

    const mock = MOCKS.find((m) => m.method === method && m.path.test(url.pathname))
    if (!mock) {
      mocked.unmocked.push(`${method} ${url.href}`)
      return route.abort()
    }
    mocked.answered.push(`${method} ${url.href}`)
    const body = mock.json !== undefined ? mock.json : appFixture(mock.fixture!)
    return route.fulfill({
      status: mock.status ?? 200,
      headers: { ...cors, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  })
  return mocked
}

// ---------------------------------------------------------------------------
// error / network collectors
// ---------------------------------------------------------------------------

/** Origins differ between the two loads; normalize so equal errors compare equal. */
const ORIGIN_RE = /\b(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/g

function normalize(text: string): string {
  return text
    .replace(ORIGIN_RE, '<origin>')
    .replace(/([?&])token=[^&\s]*/g, '$1token=<redacted>')
}

interface ErrorSet {
  console: string[]
  pageerror: string[]
}

interface Collected extends ErrorSet {
  clear: () => void
  snapshot: () => ErrorSet
}

/**
 * Everything that counts as "the page complained", as Chromium reports it.
 * `clear()` opens a new observation window; `snapshot()` freezes the current
 * one, so a later phase (an in-app navigation) cannot retroactively join the
 * set being compared against a single direct route load.
 */
function collectErrors(page: Page): Collected {
  const out: Collected = {
    console: [],
    pageerror: [],
    clear() {
      out.console.length = 0
      out.pageerror.length = 0
    },
    snapshot() {
      return { console: [...out.console], pageerror: [...out.pageerror] }
    },
  }
  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() === 'error') out.console.push(normalize(msg.text()))
  })
  page.on('pageerror', (err) => out.pageerror.push(normalize(err.message)))
  return out
}

function flatten(c: ErrorSet): string[] {
  return [...c.console.map((t) => `console: ${t}`), ...c.pageerror.map((t) => `pageerror: ${t}`)]
}

/**
 * Same-origin (review host) responses >= 400 and aborted requests, plus the
 * overlay's realtime SSE activity.
 *
 * An `ERR_ABORTED` on the overlay's own EventSource is not a failure: one
 * long-lived stream per document, and every document load aborts the previous
 * one. The exclusion is ONLY that URL and ONLY ERR_ABORTED — a 4xx/5xx there,
 * or an abort anywhere else, still fails. `realtimeStreams` counts ESTABLISHED
 * streams, so the exclusion can never hide a route that opened none: the route
 * tests assert the exact delta per document load.
 */
const REALTIME_PATH = '/__c11n/pb/api/realtime'

interface Network {
  failed: string[]
  abortedSse: string[]
  /** Per-page comment-list GETs cancelled by a navigation (see collectNetwork). */
  abortedCommentLists: string[]
  /** The project-wide list (toolbar total) cancelled the same way. */
  abortedProjectLists: string[]
  realtimeStreams: number
}

function collectNetwork(page: Page): Network {
  const net: Network = { failed: [], abortedSse: [], abortedCommentLists: [], abortedProjectLists: [], realtimeStreams: 0 }
  page.on('response', (res) => {
    if (res.url().includes(REALTIME_PATH) && res.status() === 200) net.realtimeStreams++
    if (res.url().startsWith(REVIEW_ORIGIN) && res.status() >= 400) {
      net.failed.push(`${res.status()} ${res.request().method()} ${normalize(res.url())}`)
    }
  })
  page.on('requestfailed', (req) => {
    if (!req.url().startsWith(REVIEW_ORIGIN)) return
    const entry = `requestfailed ${req.method()} ${normalize(req.url())} (${req.failure()?.errorText ?? '?'})`
    if (req.url().includes(REALTIME_PATH) && req.failure()?.errorText === 'net::ERR_ABORTED') {
      net.abortedSse.push(entry)
      return
    }
    // Since ADR 0010 the overlay loads a comment list per route, and a
    // navigation that leaves the route cancels the still-running GET
    // (net::ERR_ABORTED, decided by the renderer, never by the proxy). Count
    // them separately and only fail the run on anything else. The overlay
    // also loads the project-wide list (no `path` filter) once per document
    // for the toolbar's total; a document load can cancel that one too, so it
    // is bucketed on its own and the per-page bound below stays exact.
    if (
      req.failure()?.errorText === 'net::ERR_ABORTED' &&
      req.method() === 'GET' &&
      req.url().includes('/api/collections/comments/records')
    ) {
      if (decodeURIComponent(req.url()).includes('path =')) net.abortedCommentLists.push(entry)
      else net.abortedProjectLists.push(entry)
      return
    }
    net.failed.push(entry)
  })
  return net
}

/**
 * Resolve when the overlay's per-page comment-list GET for `path` has
 * answered. Register it BEFORE the action that triggers the load (a reload,
 * a same-document route change): the response is the barrier, not a quiet
 * window. A navigation while a list is in flight cancels it
 * (net::ERR_ABORTED), which is the harness's abort, not the proxy's — and the
 * network assertion bounds that count.
 */
function waitForCommentList(page: Page, path: string): Promise<unknown> {
  return page.waitForResponse(
    (res) =>
      res.url().includes('/api/collections/comments/records') &&
      decodeURIComponent(res.url()).includes(`path = "${path}"`),
  )
}

/**
 * The overlay's comment-list GETs seen from this call on, as response
 * promises. The realworld landing issues a burst of them: `/` at boot, then
 * `/#/` when the hash router rewrites, then again after the app's own login
 * navigates (`/#/login` → `/` → `/#/`). `settleAll()` awaits the RESPONSE of
 * every one seen so far — and re-checks after each batch, so a request issued
 * while waiting is awaited too. No quiet window: a navigation after it returns
 * has nothing in flight to cancel.
 */
function trackCommentLists(page: Page): { settleAll: () => Promise<void> } {
  const pending: Array<Promise<unknown>> = []
  page.on('request', (req) => {
    if (!req.url().includes('/api/collections/comments/records')) return
    // response() resolves to null on failure, so an aborted GET still clears.
    pending.push(req.response().then(() => undefined, () => undefined))
  })
  return {
    async settleAll(): Promise<void> {
      // Bounded, not a proof: the loop waits for requests still in flight,
      // but a document that fires another list request on every response
      // could keep it going. 10 rounds is a flake ceiling — past it we return
      // with a request possibly in flight, rather than hang the test.
      for (let round = 0; round < 10; round++) {
        const batch = pending.slice()
        if (batch.length === 0) return
        await Promise.all(batch)
        if (pending.length === batch.length) return
      }
    },
  }
}

/**
 * A context on the upstream itself: no proxy, the same API mocks, and the same
 * viewport as the proxy-side page (the app's layout responds to width, and a
 * different window size would make "same console output" a description of two
 * different pages).
 */
async function openDirect(
  browser: Browser,
  source: Page,
  route: string,
  ready: string,
): Promise<{ page: Page; errors: Collected; mocked: Mocked; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: source.viewportSize() })
  const mocked = await installApiMocks(context)
  const page = await context.newPage()
  const errors = collectErrors(page)
  await page.goto(`${UPSTREAM}${route}`)
  await expect(page.locator(ready).first()).toBeVisible()
  // Same settle window as the proxy load: enough for the vite client and the
  // app's post-mount fetches to have spoken.
  await page.waitForTimeout(750)
  return { page, errors, mocked, close: () => context.close() }
}

function printSets(label: string, direct: ErrorSet, proxy: ErrorSet): void {
  console.log(
    `\n[compat ${label}] console/pageerror sets` +
      `\n  direct  (${UPSTREAM}): ${JSON.stringify(direct, null, 1)}` +
      `\n  through (${REVIEW_ORIGIN}): ${JSON.stringify(proxy, null, 1)}`,
  )
}

/**
 * Wait for the app's FIRST route to have rendered.
 *
 * The app is a hash-routing SPA whose initial navigation is async (it lazy-loads
 * the Home chunk before the router is settled). Signing in lands on the home
 * feed; changing the hash before that first navigation completes loses the race
 * — the router finishes its initial navigation afterwards and navigates back to
 * `/`. This wait is the app being ready, not a timeout bump: the feed's own
 * first article proving the router has settled.
 */
async function landingReady(page: Page): Promise<void> {
  await expect(page.locator('[data-testid=article-preview]').first()).toBeVisible()
}

/** Fill the app's own login form; the mocked POST answers with user.json. */
async function appSignIn(page: Page): Promise<void> {
  await page.getByPlaceholder('Email').fill('plumrx@example.com')
  await page.getByPlaceholder('Password').fill('12345678')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('link', { name: 'plumrx', exact: true })).toBeVisible()
}

/** Create one c11n comment on `anchor` through the overlay's own UI. */
async function commentOn(page: Page, anchor: string, body: string): Promise<void> {
  await page.locator('.c11n-mode-toggle').click()
  // Comment mode's capture layer owns the pointer: click its point, not the
  // app element (which the layer covers).
  await expect(page.locator('.c11n-capture-layer')).toBeVisible()
  const box = (await page.locator(anchor).first().boundingBox())!
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator('.c11n-composer textarea')).toBeVisible()
  await page.locator('.c11n-composer textarea').fill(body)
  await page.locator('.c11n-composer-save').click()
  await expect(page.locator('.c11n-composer')).toHaveCount(0)
}

// ---------------------------------------------------------------------------

test.describe('realworld upstream compatibility', () => {
  test.skip(fixture !== 'realworld', 'realworld fixture only; run npm run e2e:realworld')

  test.beforeEach(async () => {
    // Comments are global state; every test starts from "no comments".
    await resetData()
  })

  /**
   * The four routes a reviewer can reach without the app's own account. Every
   * one of them is `/#/...`: the document path is `/` throughout, so switching
   * hash routes is a client-side navigation and only `reload()` is a document
   * load — which is exactly what the per-route checks below measure.
   *
   * `next` is the in-app navigation each route exercises: from the home feed it
   * is the app's own "Read more..." link (so the target is the fixture's slug),
   * everywhere else the navbar's Home link.
   */
  const ROUTES = [
    { label: 'home feed', path: '/#/', ready: '[data-testid=article-preview]', next: { how: 'preview-link' } },
    {
      label: 'article',
      path: ARTICLE_PATH,
      ready: '[data-testid=article-body]',
      next: { how: 'Home', path: '/#/', ready: '[data-testid=article-preview]' },
    },
    {
      label: 'profile',
      path: PROFILE_PATH,
      ready: '.profile-page h4',
      next: { how: 'Home', path: '/#/', ready: '[data-testid=article-preview]' },
    },
    {
      label: 'login',
      path: '/#/login',
      ready: '.auth-page form',
      next: { how: 'Home', path: '/#/', ready: '[data-testid=article-preview]' },
    },
  ] as const

  for (const route of ROUTES) {
    test(`${route.label} (${route.path}): overlay injected, no proxy-only errors, stays on the review host`, async ({
      page,
      browser,
    }) => {
      const mocked = await installApiMocks(page.context())
      const errors = collectErrors(page)
      const net = collectNetwork(page)

      await signInAs(page)
      await landingReady(page)

      // The stream count is cumulative and the landing page opened one of its
      // own: wait for it and take it as the baseline.
      await expect
        .poll(() => net.realtimeStreams, { message: 'overlay stream on the sign-in landing' })
        .toBeGreaterThan(0)
      const streamsBefore = net.realtimeStreams

      // Same-document hash change, then a real document load of that route.
      // The route is allowed to finish loading before the reload: reloading in
      // the middle of its lazy chunk import would abort that request, and a
      // navigation abort is the harness's doing, not the proxy's.
      await page.goto(route.path)
      await expect(page.locator(route.ready).first()).toBeVisible()
      // Cleared immediately before the load that is compared, so the collector
      // covers exactly ONE document load — the same one openDirect() performs
      // on the upstream below. The sign-in landing and the hash change above
      // have no counterpart on the direct side.
      errors.clear()
      await page.reload()
      await expect(page.locator(route.ready).first()).toBeVisible()

      // (a) the overlay is mounted on the real app's page
      await expect(page.locator('#c11n-root')).toBeAttached()
      await expect(page.locator('.c11n-toolbar')).toBeVisible()

      // (b) still the review host, never the upstream
      expect(new URL(page.url()).origin, `after loading ${route.path}`).toBe(REVIEW_ORIGIN)

      // Settle, freeze the proxy's error set for THIS load, then read the same
      // route straight off the upstream.
      await page.waitForTimeout(750)
      const proxyRoute = errors.snapshot()
      const direct = await openDirect(browser, page, route.path, route.ready)
      let routeDirect: string[] = []
      try {
        expect(direct.mocked.unmocked, `API requests with no mock on the direct ${route.path}`).toEqual([])
        printSets(`${route.label} (document load)`, direct.errors, proxyRoute)
        routeDirect = flatten(direct.errors)
        const extras = flatten(proxyRoute).filter((entry) => !routeDirect.includes(entry))
        expect(extras, `errors only the proxy introduces on ${route.path}`).toEqual([])
      } finally {
        await direct.close()
      }

      // (c) one in-app navigation: still the review host, no new document, no
      // proxy-only output. Its console set is compared against a direct load of
      // the TARGET plus the route load's own set (errors the load already
      // produced are the app's, not the navigation's).
      //
      // From the home feed the click goes to whichever article the first
      // preview points at (the fixture's slug), not to a literal route.
      const next =
        route.next.how === 'preview-link'
          ? {
              path: `/#/article/${(appFixture('articles.json') as { articles: Array<{ slug: string }> }).articles[0].slug}`,
              ready: '[data-testid=article-body]',
            }
          : { path: route.next.path, ready: route.next.ready }
      errors.clear()
      if (route.next.how === 'preview-link') {
        await page.locator('[data-testid=article-preview] a.preview-link').first().click()
      } else {
        await page.getByRole('link', { name: 'Home', exact: true }).click()
      }
      await expect(page).toHaveURL(new RegExp(`${next.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
      expect(new URL(page.url()).origin, `after an in-app navigation from ${route.path}`).toBe(REVIEW_ORIGIN)
      await expect(page.locator(next.ready).first()).toBeVisible()
      await page.waitForTimeout(750)

      const proxyNav = errors.snapshot()
      const directNav = await openDirect(browser, page, next.path, next.ready)
      try {
        expect(directNav.mocked.unmocked, `API requests with no mock on the direct ${next.path}`).toEqual([])
        printSets(`${route.label} -> ${next.path} (in-app navigation)`, directNav.errors, proxyNav)
        const baseline = [...flatten(directNav.errors), ...routeDirect]
        const navExtras = flatten(proxyNav).filter((entry) => !baseline.includes(entry))
        expect(navExtras, `errors only the proxy introduces navigating to ${next.path}`).toEqual([])
      } finally {
        await directNav.close()
      }

      // (d) exactly ONE new overlay stream for the route's document load...
      console.log(
        `[compat ${route.label}] overlay realtime streams: ${net.realtimeStreams} established ` +
          `(${streamsBefore} at the sign-in baseline), ${net.abortedSse.length} aborted by navigation, ` +
          `${net.abortedCommentLists.length} comment-list loads cancelled by navigation, ` +
          `${net.abortedProjectLists.length} project-list loads cancelled`,
      )
      await expect
        .poll(() => net.realtimeStreams, {
          message: `overlay realtime streams on ${route.path} (baseline ${streamsBefore})`,
        })
        .toBe(streamsBefore + 1)
      // ...and none for the client-side navigation: the document (and its
      // EventSource) is the same one. A second stream would mean the overlay
      // re-subscribes on pushState, i.e. a stream per navigation.
      expect(net.realtimeStreams, `overlay streams after the in-app navigation`).toBe(streamsBefore + 1)

      // (e) no failed same-origin request, and no API request the mocks missed.
      expect(net.failed, `failed same-origin requests on ${route.path}`).toEqual([])
      // Bounded, not just logged. Only one list GET is ever in flight (a new
      // path load replaces the previous one), so a navigation cancels at most
      // one; measured over this check's two navigation boundaries the count is
      // 0 or 1 (1 on the profile route, where the route's own list was still
      // running when the in-app navigation started). More than one would mean
      // overlapping GETs — the loop this bound exists to catch.
      expect(
        net.abortedCommentLists.length,
        `comment-list loads cancelled by navigation on ${route.path}`,
      ).toBeLessThanOrEqual(1)
      // The project-wide list is loaded once per document (sign-in), never per
      // navigation, so this route's one document load cancels at most one.
      expect(
        net.abortedProjectLists.length,
        `project-list loads cancelled on ${route.path}`,
      ).toBeLessThanOrEqual(1)
      // The one exclusion collectNetwork() grants is the overlay's own
      // EventSource aborting on a document load. This route performs exactly
      // one such load after the baseline, so more than one abort would mean
      // the overlay re-subscribing per navigation — the exclusion must not be
      // a hole a broken stream hides in.
      expect(net.abortedSse.length, `overlay streams aborted on ${route.path}`).toBeLessThanOrEqual(1)
      expect(mocked.unmocked, `API requests with no mock on ${route.path}`).toEqual([])
      // The login page itself fetches nothing (its POST is the login test's),
      // so "the mocks were used" can only be asserted on the data routes. The
      // image answers count as `answered` too, so the entry's PATH must be
      // under /api/, not just any answer.
      if (route.path !== '/#/login') {
        expect(
          mocked.answered.filter((entry) => new URL(entry.slice(entry.indexOf(' ') + 1)).pathname.startsWith('/api/'))
            .length,
          'the API mocks answered at least one /api/ request',
        ).toBeGreaterThan(0)
      }
    })
  }

  /**
   * 6.3 on a third-party app: comment mode's capture layer must swallow an
   * in-app navigation on the realworld SPA too (hash router, own navbar link),
   * and browse mode must leave the app alone. The click is the real pointer at
   * the link's coordinates — the layer covers the app, so a locator click would
   * fail Playwright's hit-target check.
   */
  test('comment mode on a realworld article swallows an in-app navigation', async ({ page }) => {
    await installApiMocks(page.context())
    await signInAs(page)
    await landingReady(page)
    await page.goto(ARTICLE_PATH)
    await expect(page.locator(ARTICLE_ANCHOR)).toBeVisible()

    await page.keyboard.press('c')
    await expect(page.locator('.c11n-capture-layer')).toBeVisible()
    await expect(page.locator('.c11n-mode-banner')).toContainText('Comment mode')

    const home = page.getByRole('link', { name: 'Home', exact: true })
    const box = (await home.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)

    expect(page.url(), 'the app link did not navigate in comment mode').toContain(ARTICLE_PATH)
    await expect(page.locator(ARTICLE_ANCHOR)).toBeVisible()

    // Esc with the composer open cancels the draft and stays in comment mode;
    // a second Esc leaves it: the same link then navigates normally.
    await expect(page.locator('.c11n-composer')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.c11n-composer')).toHaveCount(0)
    await expect(page.locator('.c11n-capture-layer')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.c11n-capture-layer')).toHaveCount(0)
    await home.click()
    await expect(page).toHaveURL(/#\/$/)
    await expect(page.locator('[data-testid=article-preview]').first()).toBeVisible()
  })

  test('the HMR websocket connects through the proxy', async ({ page }) => {
    const mocked = await installApiMocks(page.context())
    const consoleText: string[] = []
    const sockets: string[] = []
    page.on('console', (msg) => consoleText.push(msg.text()))
    page.on('websocket', (ws) => sockets.push(ws.url()))

    await signInAs(page)
    await landingReady(page)
    await page.goto(ARTICLE_PATH)
    await expect(page.locator('[data-testid=article-body]')).toBeVisible()

    // Vite's client logs "[vite] connected." only once its socket is up: a
    // positive signal, so a page that never got far enough cannot pass.
    await expect
      .poll(() => consoleText.filter((m) => m.includes('[vite] connected.')).length, { timeout: 15_000 })
      .toBeGreaterThan(0)

    console.log(`\n[compat hmr] websockets opened on the review host: ${JSON.stringify(sockets)}`)
    // The socket must be to the review host (the proxy), not the upstream port:
    // that is what proves the proxy upgrades the connection.
    expect(sockets.some((u) => u.startsWith(`ws://127.0.0.1:${new URL(REVIEW_ORIGIN).port}`))).toBe(true)
    expect(consoleText.filter((m) => m.includes('failed to connect to websocket'))).toEqual([])
    expect(mocked.unmocked, 'API requests with no mock').toEqual([])
  })

  test('mocked sign-in, settings while signed in, sign-out: the overlay stays alive', async ({ page, browser }) => {
    const mocked = await installApiMocks(page.context())
    const errors = collectErrors(page)
    const net = collectNetwork(page)
    // The landing can issue two lists (`/` at boot, then `/#/` once the hash
    // router rewrites); track both from before the claim and await their
    // responses before navigating away.
    const lists = trackCommentLists(page)

    await signInAs(page)
    await landingReady(page)
    await expect(page.locator('#c11n-root')).toBeAttached()
    await expect(page.locator('.c11n-toolbar')).toBeVisible()

    // The app's own login: the only account in the fixtures (user.json).
    await page.goto('/#/login')
    await expect(page.locator('.auth-page form')).toBeVisible()
    await appSignIn(page)

    // Signed-in nav: the username link and "New Post", and no "Sign in" link.
    await expect(page.getByRole('link', { name: 'New Post' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveCount(0)
    await expect(page.locator('.c11n-toolbar')).toBeVisible()

    // Settings: a document load of a page that only exists when signed in.
    await expect.poll(() => net.realtimeStreams).toBeGreaterThan(0)
    const streamsBefore = net.realtimeStreams
    // Let the LANDING route's comment lists answer before navigating away.
    // Under load a list is still in flight when Settings is clicked, and that
    // navigation cancels it — together with the settings list a moment later,
    // which is how this check once measured 2. One list in flight per
    // navigation keeps the cancellable count at the bound below. (The settings
    // route's own list is awaited immediately below, before its reload.)
    await lists.settleAll()
    errors.clear()
    // The overlay fetches the new route's comment list as soon as the path
    // changes (ADR 0010); let that answer before reloading. A reload mid-fetch
    // aborts it — the harness's abort, not the proxy's, and the "failed
    // same-origin requests" check below would otherwise count it.
    const settingsComments = page.waitForResponse(
      (res) =>
        res.url().includes('/api/collections/comments/records') &&
        decodeURIComponent(res.url()).includes('path = "/#/settings"'),
    )
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await expect(page).toHaveURL(/#\/settings$/)
    // Let the lazy route finish before reloading (a reload mid-import aborts
    // the chunk request, which is the harness's abort, not the proxy's).
    await expect(page.getByRole('heading', { name: 'Your Settings' })).toBeVisible()
    await settingsComments
    // The reload boots the overlay anew and it fetches the settings list
    // again; register the wait first so the response is the barrier before the
    // logout navigation (which would otherwise cancel it and count an abort).
    const settingsReloadComments = waitForCommentList(page, '/#/settings')
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Your Settings' })).toBeVisible()
    await expect(page.locator('.c11n-toolbar')).toBeVisible()
    expect(new URL(page.url()).origin).toBe(REVIEW_ORIGIN)
    await page.waitForTimeout(750)

    // Same page loaded directly on the upstream, signed in the same way.
    const proxySettings = errors.snapshot()
    const directContext = await browser.newContext({ viewport: page.viewportSize() })
    const directMocked = await installApiMocks(directContext)
    const directPage = await directContext.newPage()
    const directErrors = collectErrors(directPage)
    try {
      await directPage.goto(`${UPSTREAM}/#/login`)
      await directPage.locator('.auth-page form').waitFor()
      await appSignIn(directPage)
      // appSignIn returns when the nav shows the username, but the app's own
      // router.push('/') after login finalises a beat later and rewrites any
      // hash we navigate to back to '#/'. Same barrier as the proxy leg above:
      // wait for the feed the initial navigation settles on, so the settings
      // goto below is not racing it.
      await landingReady(directPage)
      await directPage.goto(`${UPSTREAM}/#/settings`)
      await expect(directPage).toHaveURL(/#\/settings$/)
      await expect(directPage.getByRole('heading', { name: 'Your Settings' })).toBeVisible()
      await directPage.reload()
      await expect(directPage.getByRole('heading', { name: 'Your Settings' })).toBeVisible()
      await directPage.waitForTimeout(750)
      printSets('settings (signed in)', directErrors.snapshot(), proxySettings)
      const extras = flatten(proxySettings).filter((entry) => !flatten(directErrors.snapshot()).includes(entry))
      expect(extras, 'errors only the proxy introduces on /#/settings').toEqual([])
    } finally {
      await directContext.close()
    }
    expect(directMocked.unmocked, 'API requests with no mock (direct context)').toEqual([])

    await expect
      .poll(() => net.realtimeStreams, { message: 'overlay stream on the settings document load' })
      .toBe(streamsBefore + 1)
    expect(net.failed, 'failed same-origin requests on /#/settings').toEqual([])
    // Same one-GET-at-a-time argument as the per-route checks, and measured:
    // this path produced 0. Two boundaries exist (landing → /#/settings
    // same-document, /#/settings → reload); the landing's lists are settled
    // before clicking and the settings list's response is awaited before the
    // reload, so nothing should be cancelled. The bound of one stays as the
    // flake ceiling; more than one means overlapping list GETs.
    expect(
      net.abortedCommentLists.length,
      'comment-list loads cancelled by navigation on /#/settings',
    ).toBeLessThanOrEqual(1)

    // Sign out through the app's own control (Settings.vue → updateUser(null)).
    // The post-reload settings list has answered by now: logging out is another
    // navigation, and it must not be the one that cancels an in-flight load.
    await settingsReloadComments
    await lists.settleAll()
    await page.getByRole('button', { name: 'Logout' }).click()
    await expect(page).toHaveURL(/#\/$/)
    await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'plumrx', exact: true })).toHaveCount(0)
    // ...with the overlay alive throughout, and its gate session untouched.
    await expect(page.locator('.c11n-toolbar')).toBeVisible()
    await expect(page.locator('.c11n-self-toggle')).toHaveAttribute('aria-label', /^Account: .+/)
    expect(mocked.unmocked, 'API requests with no mock').toEqual([])
  })

  test('a comment round trip anchors to an article element and survives a reload', async ({ page }) => {
    const mocked = await installApiMocks(page.context())
    await signInAs(page)
    await landingReady(page)
    await page.goto(ARTICLE_PATH)
    const anchor = page.locator(ARTICLE_ANCHOR)
    await expect(anchor).toBeVisible()

    await commentOn(page, ARTICLE_ANCHOR, 'compat: pinned to the article body')

    // Stored through the proxy, once, with the body the composer was given.
    // The key asserted by the hash-route test below is the route itself
    // (ADR 0010); here it is only logged.
    await expect
      .poll(async () => (await listComments()).map((c) => c.body))
      .toEqual(['compat: pinned to the article body'])
    console.log(
      `\n[compat round trip] stored page key: ${JSON.stringify((await listComments())[0]?.path)} ` +
        `for ${ARTICLE_PATH}`,
    )

    await page.reload()
    await expect(page.locator('[data-testid=article-body]')).toBeVisible()
    const pin = page.locator('.c11n-pin')
    await expect(pin).toHaveCount(1)
    await expect(pin).toBeVisible()

    // Anchored to the same element after a cold load: within the pin's
    // horizontal reach of the element and overlapping its vertical band (the
    // B3 geometry check, on a third-party app's DOM).
    const pinBox = await pin.boundingBox()
    const anchorBox = await anchor.boundingBox()
    expect(pinBox).not.toBeNull()
    expect(anchorBox).not.toBeNull()
    expect(Math.abs(pinBox!.x - (anchorBox!.x + anchorBox!.width))).toBeLessThanOrEqual(120)
    expect(pinBox!.y).toBeLessThan(anchorBox!.y + anchorBox!.height)
    expect(pinBox!.y + pinBox!.height).toBeGreaterThan(anchorBox!.y)
    expect(mocked.unmocked, 'API requests with no mock').toEqual([])
  })

  /**
   * ADR 0010: a `#/...` fragment is part of page identity, so each hash route
   * has its own comment list. This app is on createWebHashHistory — every
   * route's pathname is `/` — so before task 4.3 a comment created on
   * `/#/article/<slug>` was stored with path `/` and followed the reviewer to
   * the home feed and every profile page.
   */
  test('comments on two different hash routes stay separate', async ({ page }) => {
    const mocked = await installApiMocks(page.context())
    await signInAs(page)
    await landingReady(page)

    await page.goto(ARTICLE_PATH)
    await expect(page.locator(ARTICLE_ANCHOR)).toBeVisible()
    const BODY = 'compat: this comment belongs to the article route'
    await commentOn(page, ARTICLE_ANCHOR, BODY)
    await expect(page.locator('.c11n-badge-page')).toHaveText('1')
    await expect(page.locator('.c11n-badge-total')).toHaveText('1')

    // ADR 0010: the stored key IS the hash route, not `/`.
    await expect.poll(async () => (await listComments()).length).toBe(1)
    const stored = (await listComments())[0]
    console.log(
      `\n[compat hash routes] comment stored with page key ${JSON.stringify(stored.path)} ` +
        `(article route was ${ARTICLE_PATH})`,
    )
    expect(stored.path, 'the stored page key is the hash route').toBe(ARTICLE_PATH)

    // Another hash route: a different page, so its own (empty) comment list.
    await page.goto('/#/')
    await expect(page.locator('[data-testid=article-preview]').first()).toBeVisible()
    await expect(page.locator('.c11n-badge-page'), 'the article comment must not follow you to /#/').toHaveText('0', {
      timeout: 2_000,
    })
    // ...but it is still counted in the project total.
    await expect(page.locator('.c11n-badge-total')).toHaveText('1')

    await page.goto(PROFILE_PATH)
    await expect(page.locator('.profile-page h4')).toBeVisible()
    await expect(page.locator('.c11n-badge-page'), `the article comment must not follow you to ${PROFILE_PATH}`).toHaveText(
      '0',
      { timeout: 2_000 },
    )
    expect(mocked.unmocked, 'API requests with no mock on the hash-route pages').toEqual([])
  })

  /**
   * Round-3 review fix: the 401 path must remember the hash route.
   *
   * `goToSignIn` used to build `next` from `pathname + search` only, so a
   * reviewer whose session died on `/#/article/<slug>` signed in again and
   * landed on `/`. This is the real overlay path (an API call answers 401, the
   * backend hands the reviewer to the sign-in page), on the real fixture with
   * its hash router — not a stub. The round trip after the sign-in page is
   * covered by next-redirect.spec.ts, which needs a magic link this spec has
   * no landing spot for.
   */
  test('a dead session on a hash route hands off to sign-in with that route as next', async ({ page }) => {
    await installApiMocks(page.context())
    await signInAs(page)
    await landingReady(page)

    // On the article route — the deep link a reviewer is reading when the
    // session dies. Its chunk is loaded while the session is still good.
    await page.goto(ARTICLE_PATH)
    await expect(page.locator(ARTICLE_ANCHOR)).toBeVisible()

    // Expire the session the way an expiry does: the cookie is still there but
    // its token no longer verifies, so the next overlay request is a 401.
    // (Clearing the cookie entirely is NOT equivalent — PocketBase answers an
    // unauthenticated list with an empty 200 — and any app navigation now
    // would also 401 the route's lazy chunk, which is the gate doing its job,
    // not the overlay's 401 path.)
    await page.context().clearCookies()
    await page.context().addCookies([{ name: 'c11n_session', value: 'expired-token', url: REVIEW_ORIGIN }])

    // Opening the comment list makes the overlay fetch the project-wide list;
    // that 401 goes through the backend's dead-session path to sign-in.
    await page.locator('.c11n-sidebar-toggle').click()
    await page.waitForURL(/\/__c11n\/auth\//)

    const url = new URL(page.url())
    expect(url.searchParams.get('reason')).toBe('expired')
    expect(url.searchParams.get('next'), 'the hash route survives into next').toBe(ARTICLE_PATH)
    console.log(`\n[compat sign-in] next after a dead session on a hash route: ${url.searchParams.get('next')}`)
    // The server accepted it and the sign-in page would assign it: next-redirect
    // .spec.ts drives `/#/article/x` through the claim and asserts the landing
    // URL. Here the review stops at the hand-off, which is the part this fix
    // owns (a real round trip needs a fresh magic link).
  })

  test("the overlay's shadow-DOM styles do not leak into the app", async ({ page, browser }) => {
    await installApiMocks(page.context())
    await signInAs(page)
    await landingReady(page)
    await page.goto('/#/')
    await page.reload()
    await expect(page.locator('[data-testid=article-preview]').first()).toBeVisible()
    await expect(page.locator('.c11n-toolbar')).toBeVisible()

    const direct = await openDirect(browser, page, '/#/', '[data-testid=article-preview]')
    let throughStyles: Record<string, string>
    let directStyles: Record<string, string>
    try {
      expect(direct.mocked.unmocked, 'API requests with no mock on the direct /#/').toEqual([])
      const read = (p: Page) =>
        p.evaluate(() => {
          const pick = (selector: string, prop: keyof CSSStyleDeclaration) => {
            const el = document.querySelector(selector) as HTMLElement | null
            if (!el) return 'missing'
            return String(getComputedStyle(el)[prop])
          }
          return {
            bodyFont: pick('body', 'fontFamily'),
            bodyColor: pick('body', 'color'),
            brandFont: pick('.navbar-brand', 'fontFamily'),
            brandSize: pick('.navbar-brand', 'fontSize'),
            previewBorder: pick('[data-testid=article-preview]', 'borderTopColor'),
            previewPadding: pick('[data-testid=article-preview]', 'paddingTop'),
            h1Size: pick('[data-testid=article-preview] h1', 'fontSize'),
          }
        })
      throughStyles = await read(page)
      directStyles = await read(direct.page)
    } finally {
      await direct.close()
    }

    console.log(
      `\n[compat styles] through the proxy: ${JSON.stringify(throughStyles)}` +
        `\n[compat styles] direct:            ${JSON.stringify(directStyles)}`,
    )
    expect(throughStyles).toEqual(directStyles)
  })
})
