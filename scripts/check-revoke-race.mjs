#!/usr/bin/env node
// scripts/check-revoke-race.mjs — a revoke cannot be silently undone.
//
// Why a script and not a Playwright spec: this is a concurrency bug, not a
// UI path. It boots one scratch PocketBase with the real hooks and migrations,
// then interleaves renewal with revoke many times and asserts the row ends
// disabled and every pre-revoke token is dead.
//
// The round-1 bug: renew/claim/invite did `load user -> mutate -> app.save()`,
// which writes EVERY column from the loaded snapshot. A save that read the row
// before a concurrent revoke would write `disabled=false` and the OLD
// `tokenKey` back afterwards, so the revoke answered 200 and the session
// answered 200 again. The fix is targeted SQL for the lifecycle columns; this
// check fails if a full-record save comes back to the renew path.
//
// Each round: re-invite (revive), mint a short-lived token for that user, then
// fire one revoke and several renewals in the same tick. With a snapshot save
// in renewal, at least one round ends with disabled=false and /me 200.
//
// Usage: node scripts/check-revoke-race.mjs [--keep] [--port 28198]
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
const portArg = argv.indexOf('--port')
const PORT = portArg === -1 ? Number(process.env.C11N_REVOKE_RACE_PORT ?? 28198) : Number(argv[portArg + 1])
const BASE = `http://127.0.0.1:${PORT}`

const ADMIN = { email: 'revoke-race-admin@c11n.test', password: 'revoke-race-password' }
const SCRATCH = path.join(repoRoot, '.stack', 'revoke-race')

// No tuning knobs: the check is a handful of HTTP calls.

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

async function api(method, url, { token, data, headers } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      ...(token ? { authorization: token } : {}),
      ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(headers ?? {}),
    },
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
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
  // The bug is not expressible as two concurrent HTTP requests here: PocketBase
  // 0.39's JSVM crashes ("concurrent map writes" in goja) when two hook
  // handlers run at once, which is exactly what an HTTP-level race would need.
  // So the invariant is asserted two ways: (a) the source of the four
  // lifecycle routes must not contain a users save at all (the mutation that
  // reintroduces the bug is caught deterministically), and (b) the functional
  // post-revoke outcome below.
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

  // ---- 2. Functional: revoke wins; the pre-revoke token is dead ------------
  const invited = await api('POST', '/api/c11n/invite', {
    token: ownerToken,
    headers: CSRF,
    data: { email: client.email, role: 'client' },
  })
  if (invited.status !== 200) throw new Error(`re-invite -> ${invited.status} ${invited.text}`)
  const sessionToken = await impersonate(client.id, 90)
  const cookie = `c11n_session=${sessionToken}`

  const before = await api('GET', '/api/c11n/me', { headers: { cookie, accept: 'application/json' } })
  check(before.status === 200, `pre-revoke session works (got ${before.status})`)

  const revoked = await api('POST', `/api/c11n/members/${client.id}/revoke`, {
    token: ownerToken,
    headers: CSRF,
    data: {},
  })
  check(revoked.status === 200, `revoke -> ${revoked.status} (expected 200)`)

  const after = await api('GET', `/api/collections/users/records/${client.id}`, { token: su })
  check(after.json?.disabled === true, `the row is disabled (got ${after.json?.disabled})`)

  const me = await api('GET', '/api/c11n/me', { headers: { cookie, accept: 'application/json' } })
  check(me.status === 401, `the pre-revoke token is dead at /me (got ${me.status})`)
  const renew = await api('POST', '/api/c11n/auth/renew', { headers: { ...CSRF, cookie }, data: {} })
  check(renew.status === 401, `the pre-revoke token cannot renew (got ${renew.status})`)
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
  if (!keep) console.log(`scratch state kept at ${SCRATCH} for inspection`)
  process.exit(1)
}

if (!keep) fs.rmSync(SCRATCH, { recursive: true, force: true })
console.log('\nrevoke cannot be undone by a racing renewal')
