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
// PocketBase 0.39 does NOT crash on concurrent hook handlers — the crash that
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
    const save = /e\.app\.save\s*\(/.exec(body)
    check(save === null, `${name}: no full-record e.app.save() (found ${save ? save[0] : 'none'})`)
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
      const cookies = [preCookie, sessionCookieOf(claim)]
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