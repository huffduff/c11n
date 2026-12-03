#!/usr/bin/env node
// scripts/check-revoke-race.mjs — a revoke cannot be silently undone by a
// concurrent renewal (or claim).
//
// Why a script and not a Playwright spec: this is a concurrency bug, not a UI
// path. It boots one scratch PocketBase with the real hooks and migrations,
// then races a revoke against renewals and a claim many times and asserts the
// row ends disabled and every token that existed before (or was minted during)
// the race is dead.
//
// The round-1 bug: renew/claim/invite did `load user -> mutate -> app.save()`,
// which writes EVERY column from the loaded snapshot. A save that read the row
// before a concurrent revoke would write `disabled=false` and the OLD
// `tokenKey` back afterwards, so the revoke answered 200 and the session
// answered 200 again. The fix is targeted SQL for the lifecycle columns; this
// check fails if a full-record save comes back to the renew path.
//
// PocketBase 0.40 does NOT crash on concurrent hook handlers — the crash that
// once looked like a JSVM limit was a JS function stored in `$app.store()`
// (see scripts/check-pb-concurrency.mjs). So this is a real HTTP race: N
// iterations, each firing a revoke by the owner, several renewals with the
// user's cookie, a claim of the user's unused link and a re-read in one tick.
//
// Usage: node scripts/check-revoke-race.mjs [--keep] [--port 28198] [--n 50]
//   POCKETBASE_BIN overrides the binary; otherwise .tools/pocketbase, else
//   `pocketbase` from PATH.
//
// State lives in .stack/revoke-race/ (gitignored), removed on success.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const argv = process.argv.slice(2)
const keep = argv.includes('--keep')
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? fallback : argv[i + 1]
}
const PORT = Number(flag('port', process.env.C11N_REVOKE_RACE_PORT ?? 28198))
const N = Number(flag('n', process.env.C11N_REVOKE_RACE_N ?? 50))
const BASE = `http://127.0.0.1:${PORT}`
const RENEWALS = 5

const ADMIN = { email: 'revoke-race-admin@c11n.test', password: 'revoke-race-password' }
const SCRATCH = path.join(repoRoot, '.stack', 'revoke-race')

const failures = []
function check(ok, what) {
  if (ok) {
    console.log(`  ok   ${what}`)
  } else {
    console.log(`  FAIL ${what}`)
    failures.push(what)
  }
}

function resolvePocketbase() {
  if (process.env.POCKETBASE_BIN) return process.env.POCKETBASE_BIN
  const local = path.join(repoRoot, '.tools', 'pocketbase')
  if (fs.existsSync(local)) return local
  return 'pocketbase'
}

function run(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(' ')} -> ${code}\n${out}`))))
  })
}

async function api(method, url, { token, data, headers, cookie } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      ...(token ? { authorization: token } : {}),
      ...(cookie ? { cookie } : {}),
      ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(headers ?? {}),
    },
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, json, text, headers: Object.fromEntries(res.headers.entries()) }
}

async function waitHealthy(deadlineMs) {
  const until = Date.now() + deadlineMs
  while (Date.now() < until) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1000) })
      if (res.ok) return
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`PocketBase did not answer /api/health within ${deadlineMs}ms`)
}

async function isHealthy() {
  try {
    return (await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) })).ok
  } catch {
    return false
  }
}

let server = null

async function stop() {
  if (!server) return
  const child = server
  server = null
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve()
    }, 5000)
    child.on('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

const CSRF = { origin: BASE, 'sec-fetch-site': 'same-origin' }

// `c11n_session=<token>` from a Set-Cookie header, or null.
function sessionCookieOf(res) {
  const raw = res.headers['set-cookie'] || ''
  const m = /c11n_session=([^;,\s]+)/.exec(raw)
  return m ? `c11n_session=${m[1]}` : null
}

function tokenOf(cookie) {
  return cookie ? cookie.slice('c11n_session='.length) : ''
}

/** Drop whole-line `//` comments so source guards match code, not prose. */
function stripLineComments(source) {
  return source
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Open PocketBase's realtime SSE stream and subscribe to `comments`.
 *
 * The protocol is two calls: `GET /api/realtime` streams a `PB_CONNECT` event
 * carrying the clientId, then `POST /api/realtime {clientId, subscriptions}`
 * registers the topics. The reader is pumped in the background so the caller
 * can inspect what arrived (and whether the server closed the stream) without
 * blocking on it.
 */
async function openRealtime(token, subscriptions = ['comments']) {
  const abort = new AbortController()
  const res = await fetch(`${BASE}/api/realtime`, {
    headers: { authorization: token, accept: 'text/event-stream' },
    signal: abort.signal,
  })
  if (res.status !== 200) throw new Error(`realtime connect -> ${res.status} ${await res.text()}`)
  const reader = res.body.getReader()
  const state = { events: [], closed: false, clientId: '', error: null }
  const decoder = new TextDecoder()

  ;(async () => {
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) {
          state.closed = true
          return
        }
        buffer += decoder.decode(value, { stream: true })
        let cut
        while ((cut = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          let event = 'message'
          const data = []
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('data:')) data.push(line.slice(5).trim())
          }
          const payload = data.join('\n')
          if (event === 'PB_CONNECT') {
            try {
              state.clientId = String(JSON.parse(payload).clientId || '')
            } catch {
              state.clientId = ''
            }
          }
          state.events.push({ event, data: payload })
        }
      }
    } catch (err) {
      if (!state.closed) state.error = err
      state.closed = true
    }
  })()

  const waitFor = async (predicate, timeoutMs, what) => {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      if (predicate()) return true
      await sleep(50)
    }
    throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
  }

  await waitFor(() => state.clientId !== '' || state.closed, 5000, 'PB_CONNECT')
  if (!state.clientId) throw new Error(`realtime stream closed before PB_CONNECT (${state.error?.message ?? 'no clientId'})`)

  const sub = await api('POST', '/api/realtime', {
    token,
    data: { clientId: state.clientId, subscriptions },
  })
  if (sub.status !== 204) throw new Error(`realtime subscribe -> ${sub.status} ${sub.text}`)

  return {
    state,
    waitFor,
    close() {
      abort.abort()
    },
  }
}

/** Has this comment id arrived on the stream yet? */
function sawComment(state, commentId) {
  return state.events.some((ev) => ev.event === 'comments' && ev.data.includes(commentId))
}

async function main() {
  fs.rmSync(SCRATCH, { recursive: true, force: true })
  fs.mkdirSync(path.join(SCRATCH, 'pb_data'), { recursive: true })
  fs.cpSync(path.join(repoRoot, 'deploy', 'pocketbase', 'pb_migrations'), path.join(SCRATCH, 'pb_migrations'), { recursive: true })
  fs.cpSync(path.join(repoRoot, 'deploy', 'pocketbase', 'pb_hooks'), path.join(SCRATCH, 'pb_hooks'), { recursive: true })
  const dirs = [
    '--dir', path.join(SCRATCH, 'pb_data'),
    '--migrationsDir', path.join(SCRATCH, 'pb_migrations'),
    '--hooksDir', path.join(SCRATCH, 'pb_hooks'),
  ]

  await run(resolvePocketbase(), ['superuser', 'upsert', ADMIN.email, ADMIN.password, ...dirs], process.env)
  const logPath = path.join(SCRATCH, 'pb.log')
  fs.writeFileSync(logPath, '')
  server = spawn(resolvePocketbase(), ['serve', `--http=127.0.0.1:${PORT}`, ...dirs], {
    stdio: ['ignore', fs.openSync(logPath, 'a'), fs.openSync(logPath, 'a')],
    env: process.env,
  })
  await waitHealthy(30_000)

  const auth = await api('POST', '/api/collections/_superusers/auth-with-password', {
    data: { identity: ADMIN.email, password: ADMIN.password },
  })
  if (auth.status !== 200) throw new Error(`superuser auth -> ${auth.status} ${auth.text}`)
  const su = auth.json.token

  const createUser = async (role, name) => {
    const email = `race-${role}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@c11n.test`
    const password = 'race-password-123456'
    const res = await api('POST', '/api/collections/users/records', {
      token: su,
      data: { email, password, passwordConfirm: password, name, role },
    })
    if (res.status !== 200) throw new Error(`create ${role} -> ${res.status} ${res.text}`)
    return res.json
  }
  const impersonate = async (id, duration) => {
    const res = await api('POST', `/api/collections/users/impersonate/${id}`, {
      token: su,
      data: { duration },
    })
    if (res.status !== 200) throw new Error(`impersonate -> ${res.status} ${res.text}`)
    return res.json.token
  }

  const owner = await createUser('owner', 'Race Owner')
  const client = await createUser('client', 'Race Client')
  const ownerToken = await impersonate(owner.id, 3600)

  // ---- 1. Structural: lifecycle routes never full-record-save a user -------
  // The invariant that makes the race safe is targeted SQL, so assert it in
  // the source as well as by racing: a mutation that puts a full-record save
  // back into a lifecycle route fails here deterministically.
  const hookSource = fs.readFileSync(path.join(repoRoot, 'deploy', 'pocketbase', 'pb_hooks', 'identity.pb.js'), 'utf8')
  const routeBody = (mark) => {
    const start = hookSource.indexOf(mark)
    if (start === -1) return ''
    const end = hookSource.indexOf('routerAdd(', start + mark.length)
    return hookSource.slice(start, end === -1 ? hookSource.length : end)
  }
  const lifecycle = {
    'claim': routeBody('routerAdd("POST", "/api/c11n/auth/claim"'),
    'logout': routeBody('routerAdd("POST", "/api/c11n/auth/logout"'),
    'renew': routeBody('routerAdd("POST", "/api/c11n/auth/renew"'),
    'revoke': routeBody('routerAdd("POST", "/api/c11n/members/{id}/revoke"'),
  }
  for (const [name, body] of Object.entries(lifecycle)) {
    check(body.length > 0, `${name}: handler body found`)
    // Comments are stripped first so prose like "never a save() of the record"
    // cannot trip the guard — only real statements count. `$app.save(` is
    // matched too: `.save(` covers e.app.save, $app.save and a helper alias,
    // i.e. any full-record write on a users row.
    const code = stripLineComments(body)
    const save = /\.save\s*\(/.exec(code)
    check(save === null, `${name}: no full-record .save() (found ${save ? save[0] : 'none'})`)
    check(!/\$app\.save\s*\(/.test(code), `${name}: no $app.save() either`)
  }
  const inviteBody = routeBody('routerAdd("POST", "/api/c11n/invite"')
  const inviteUserSaves = (inviteBody.match(/e\.app\.save\s*\(\s*target\s*\)/g) || []).length
  check(inviteUserSaves === 1, `invite saves a user only when creating one (found ${inviteUserSaves})`)
  check(
    /UPDATE users SET role = \{:role\}, verified = 1, disabled = 0/.test(inviteBody),
    'invite clears disabled/role with a targeted UPDATE (not a save)',
  )

  // ---- 2. Functional race: revoke wins; every competing token is dead ------
  const failedIterations = []
  const notes = []

  const inviteFreshLink = async () => {
    const res = await api('POST', '/api/c11n/invite', {
      token: su, // superuser is exempt from the owner's hourly invite quota
      data: { email: client.email, role: 'client' },
    })
    if (res.status !== 200) throw new Error(`re-invite -> ${res.status} ${res.text}`)
    const link = String(res.json.link || '')
    const m = /#t=([^&#]+)/.exec(link)
    if (!m) throw new Error(`invite link has no token: ${link}`)
    return decodeURIComponent(m[1])
  }

  const deadTokenProblem = async (cookie) => {
    if (!cookie) return null
    const me = await api('GET', '/api/c11n/me', { headers: { cookie, accept: 'application/json' } })
    if (me.status !== 401) return `token ${tokenOf(cookie).slice(0, 12)}… /me -> ${me.status} (expected 401)`
    const gate = await api('GET', '/api/c11n/session', { headers: { cookie, accept: 'text/html' } })
    if (gate.status !== 302) return `token ${tokenOf(cookie).slice(0, 12)}… gate -> ${gate.status} (expected 302)`
    return null
  }

  for (let i = 1; i <= N; i++) {
    let problem = null
    try {
      // A live session for the target and an UNUSED invite link (the invite
      // also clears `disabled` left by the previous iteration).
      const linkToken = await inviteFreshLink()
      const sessionToken = await impersonate(client.id, 90)
      const preCookie = `c11n_session=${sessionToken}`

      const before = await api('GET', '/api/c11n/me', { headers: { cookie: preCookie, accept: 'application/json' } })
      if (before.status !== 200) {
        failedIterations.push(i)
        notes.push(`#${i}: pre-race /me -> ${before.status}`)
        continue
      }

      const renewCalls = Array.from({ length: RENEWALS }, () =>
        api('POST', '/api/c11n/auth/renew', { headers: { cookie: preCookie, ...CSRF, accept: 'application/json' }, data: {} }),
      )
      const [revoked, claim, renews, racedRead] = await Promise.all([
        api('POST', `/api/c11n/members/${client.id}/revoke`, { token: ownerToken, headers: CSRF, data: {} }),
        api('POST', '/api/c11n/auth/claim', { headers: CSRF, data: { t: linkToken } }),
        Promise.all(renewCalls),
        api('GET', `/api/collections/users/records/${client.id}`, { token: su }),
      ])

      if (revoked.status !== 200) problem = `revoke -> ${revoked.status} ${revoked.text}`
      // A claim is allowed to lose (410: its link was spent by the revoke, or
      // the account is disabled); it may never answer a 5xx.
      if (problem === null && claim.status !== 200 && claim.status !== 410) {
        problem = `claim -> ${claim.status} ${claim.text}`
      }
      // A 200 claim that carries no session cookie is a broken success: the
      // page would follow it into a signed-out loop, and the "every token is
      // dead" check below would have had nothing to test. Fail, do not skip.
      const claimCookie = sessionCookieOf(claim)
      if (problem === null && claim.status === 200 && !claimCookie) {
        problem = 'claim answered 200 without a Set-Cookie session'
      }
      for (const r of renews) {
        if (problem === null && r.status !== 200 && r.status !== 401) problem = `renew -> ${r.status} ${r.text}`
      }
      // The read that raced may have landed before the revoke's UPDATE; the
      // authoritative read is the one after every request has settled.
      if (problem === null) {
        const after = await api('GET', `/api/collections/users/records/${client.id}`, { token: su })
        if (after.json?.disabled !== true) {
          problem = `row disabled=${after.json?.disabled} after the race (raced read ${racedRead.status})`
        }
      }
      // Every token that existed at revoke time, plus any minted by a renew or
      // claim that won its microsecond, must be rejected now.
      const cookies = [preCookie, claimCookie]
      for (const r of renews) if (r.status === 200) cookies.push(sessionCookieOf(r))
      if (problem === null) {
        for (const cookie of cookies) {
          const dead = await deadTokenProblem(cookie)
          if (dead) {
            problem = dead
            break
          }
        }
      }
    } catch (err) {
      problem = `iteration threw: ${err.message}`
      if (!(await isHealthy())) problem += ' (PocketBase is not answering /api/health)'
    }
    if (problem) {
      failedIterations.push(i)
      if (notes.length < 10) notes.push(`#${i}: ${problem}`)
    }
  }

  // ---- 3. disabled is enforced on the identity routes, not just the session -
  // A superuser flips `disabled` WITHOUT rotating tokenKey, so the token stays
  // cryptographically valid: only the route's own check can refuse it. This is
  // the belt for a row a superuser repaired by hand, and the case the round-3
  // review named. A team account, so every route below would pass on role.
  {
    const lame = await createUser('team', 'Disabled Team')
    const lameToken = await impersonate(lame.id, 900)
    const membersBefore = await api('GET', '/api/c11n/members', { token: lameToken, headers: { accept: 'application/json' } })
    check(membersBefore.status === 200, `an enabled team account lists members (got ${membersBefore.status})`)

    const patch = await api('PATCH', `/api/collections/users/records/${lame.id}`, {
      token: su,
      data: { disabled: true },
    })
    check(patch.status === 200, `a superuser can set disabled without rotating tokenKey (got ${patch.status})`)

    const members = await api('GET', '/api/c11n/members', { token: lameToken, headers: { accept: 'application/json' } })
    check(
      members.status === 403 && /disabled/.test(members.text),
      `disabled token on /members -> ${members.status} ${members.text} (expected 403 disabled)`,
    )

    // A team caller inviting a client is the cell that is normally ALLOWED, so
    // a 403 here cannot come from the role table.
    const invite = await api('POST', '/api/c11n/invite', {
      token: lameToken,
      data: { email: `disabled-invite-${Date.now()}@c11n.test`, role: 'client' },
    })
    check(
      invite.status === 403 && /disabled/.test(invite.text),
      `disabled token on /invite -> ${invite.status} ${invite.text} (expected 403 disabled)`,
    )

    const victim = await createUser('client', 'Disabled Victim')
    const revoke = await api('POST', `/api/c11n/members/${victim.id}/revoke`, {
      token: lameToken,
      headers: CSRF,
      data: {},
    })
    check(
      revoke.status === 403 && /disabled/.test(revoke.text),
      `disabled token on /revoke -> ${revoke.status} ${revoke.text} (expected 403 disabled)`,
    )
    check(
      (await api('GET', `/api/collections/users/records/${victim.id}`, { token: su })).json?.disabled !== true,
      'the refused revoke did not disable the victim',
    )

    // The self-invite is the one that would matter: the invite route clears
    // `disabled` for an existing target, so a disabled caller inviting its own
    // address is a self-un-revoke unless the caller check comes first. An
    // owner, because only an owner may re-invite its own role; a team/client
    // self-invite is refused by the role table first and would prove nothing.
    const lameOwner = await createUser('owner', 'Disabled Self')
    const lameOwnerToken = await impersonate(lameOwner.id, 900)
    await api('PATCH', `/api/collections/users/records/${lameOwner.id}`, { token: su, data: { disabled: true } })
    const selfInvite = await api('POST', '/api/c11n/invite', {
      token: lameOwnerToken,
      data: { email: lameOwner.email, role: 'owner' },
    })
    check(
      selfInvite.status === 403 && /disabled/.test(selfInvite.text),
      `a disabled owner's self-invite -> ${selfInvite.status} ${selfInvite.text} (expected 403 disabled)`,
    )
    const row = await api('GET', `/api/collections/users/records/${lameOwner.id}`, { token: su })
    check(row.json?.disabled === true, 'the self-invite did not clear disabled')
    check((await api('GET', '/api/c11n/me', { token: lameToken, headers: { accept: 'application/json' } })).status === 401, 'the disabled token is refused by /me')

    await api('PATCH', `/api/collections/users/records/${lame.id}`, { token: su, data: { disabled: false } })
    await api('PATCH', `/api/collections/users/records/${lameOwner.id}`, { token: su, data: { disabled: false } })
  }

  // ---- 4. revoke closes the target's OPEN realtime stream -------------------
  // The tokenKey rotation kills the next HTTP request, but an SSE connection is
  // authenticated once and never re-checked. Without the unregister loop in the
  // revoke route this stream stays open and keeps receiving comments: the
  // "no event after revoke" assertion alone could be masked by rule filtering,
  // so the load-bearing assertion is that the SERVER CLOSED the stream.
  {
    const rtOwner = await createUser('owner', 'Realtime Owner')
    const rtOwnerToken = await impersonate(rtOwner.id, 3600)
    const rtTarget = await createUser('client', 'Realtime Target')
    const rtTargetToken = await impersonate(rtTarget.id, 3600)

    const projectRes = await api('GET', '/api/collections/projects/records?perPage=1', { token: su })
    const projectId = projectRes.json?.items?.[0]?.id
    if (!projectId) throw new Error('no project to create comments in')
    const makeComment = async (authorToken, authorId, body) => {
      const res = await api('POST', '/api/collections/comments/records', {
        token: authorToken,
        data: { project: projectId, path: '/', selector: 'h1', body, author: authorId },
      })
      if (res.status !== 200) throw new Error(`create comment -> ${res.status} ${res.text}`)
      return res.json
    }

    const rt = await openRealtime(rtTargetToken)
    check(rt.state.clientId !== '', 'the target opened a realtime stream and subscribed to comments')

    const before = await makeComment(rtOwnerToken, rtOwner.id, 'before the revoke')
    let sawBefore = true
    try {
      await rt.waitFor(() => sawComment(rt.state, before.id), 5000, 'the pre-revoke comment event')
    } catch {
      sawBefore = false
    }
    check(sawBefore, `the target received a comment event before the revoke (${rt.state.events.length} event(s))`)

    const revoked = await api('POST', `/api/c11n/members/${rtTarget.id}/revoke`, {
      token: rtOwnerToken,
      headers: CSRF,
      data: {},
    })
    check(revoked.status === 200, `revoke with an open stream -> ${revoked.status} ${revoked.text}`)
    check(
      Number(revoked.json?.realtimeClosed) >= 1,
      `revoke reports the realtime clients it closed (got ${JSON.stringify(revoked.json?.realtimeClosed)})`,
    )

    let closed = true
    try {
      await rt.waitFor(() => rt.state.closed, 5000, 'the server to close the stream')
    } catch {
      closed = false
    }
    check(closed, 'the revoke closed the target\'s realtime stream server-side')

    const after = await makeComment(rtOwnerToken, rtOwner.id, 'after the revoke')
    await sleep(1200)
    check(!sawComment(rt.state, after.id), 'the revoked stream received no comment event after the revoke')
    rt.close()

    // ---- 5. logout closes the caller's OWN stream the same way -------------
    const loUser = await createUser('client', 'Logout Stream')
    const loToken = await impersonate(loUser.id, 3600)
    const rt2 = await openRealtime(loToken)
    const pre = await makeComment(rtOwnerToken, rtOwner.id, 'before the logout')
    let sawPre = true
    try {
      await rt2.waitFor(() => sawComment(rt2.state, pre.id), 5000, 'the pre-logout comment event')
    } catch {
      sawPre = false
    }
    check(sawPre, 'the caller received a comment event before logging out')

    const out = await api('POST', '/api/c11n/auth/logout', { cookie: `c11n_session=${loToken}` })
    check(out.status === 204, `logout with an open stream -> ${out.status} (expected 204)`)

    let closed2 = true
    try {
      await rt2.waitFor(() => rt2.state.closed, 5000, 'the server to close the logged-out stream')
    } catch {
      closed2 = false
    }
    check(closed2, 'logout closed the caller\'s own realtime stream server-side')

    const post = await makeComment(rtOwnerToken, rtOwner.id, 'after the logout')
    await sleep(1200)
    check(!sawComment(rt2.state, post.id), 'the logged-out stream received no comment event afterwards')
    rt2.close()
  }

  check(await isHealthy(), 'PocketBase is still serving after the race')
  const passed = N - failedIterations.length
  check(
    failedIterations.length === 0,
    `revoke race: ${passed}/${N} iterations ended disabled with every competing token dead` +
      (failedIterations.length ? ` (failing: ${failedIterations.slice(0, 20).join(',')}${failedIterations.length > 20 ? '…' : ''})` : ''),
  )
  for (const note of notes) console.log(`       ${note}`)
}

try {
  await main()
} catch (err) {
  failures.push(`error: ${err.message}`)
} finally {
  await stop()
}

if (failures.length > 0) {
  console.log(`\n${failures.length} failed:`)
  for (const f of failures) console.log(`  - ${f}`)
  console.log(`scratch state kept at ${SCRATCH} for inspection`)
  process.exit(1)
}

if (!keep) fs.rmSync(SCRATCH, { recursive: true, force: true })
console.log('\nrevoke cannot be undone by a racing renewal or claim')