#!/usr/bin/env node
// scripts/check-error-beacon.mjs — 6.8 dedupe and write budget, on real SQLite.
//
// The e2e spec covers the happy path through a browser; these are the two
// properties a browser cannot show deterministically:
//
//   1. CONCURRENCY. Five simultaneous identical reports (two tabs, two
//      flushes) must produce ONE row. The hook is a find-then-insert, so this
//      only holds because `(user, signature)` is UNIQUE and the insert loser
//      retries as an atomic `count = MIN(count + n, 1e9)` update. A regression
//      to the old 5-minute SELECT-window shows up as 2+ rows here.
//   2. WRITE BUDGET. The 61st write in a minute is refused with 429, even
//      when every request after the first is a dedupe UPDATE. Counting only
//      new rows would let an infinitely looping page rewrite one row forever.
//
// Also asserts the clamp (a row at 1e9 - 1 + 1000 lands exactly on 1e9) and
// that the two unique indexes exist in the applied schema.
//
// Usage: node scripts/check-error-beacon.mjs [--keep] [--port 28096]
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const keep = argv.includes('--keep')
const portArg = argv.indexOf('--port')
const PORT = portArg === -1 ? Number(process.env.C11N_ERROR_BEACON_PORT ?? 28096) : Number(argv[portArg + 1])
const BASE = `http://127.0.0.1:${PORT}`
const ADMIN = { email: 'error-beacon-admin@c11n.test', password: 'error-beacon-password' }
const PASSWORD = 'password123456'
const SCRATCH = path.join(repoRoot, '.stack', 'error-beacon')
const CSRF = { origin: BASE, 'sec-fetch-site': 'same-origin' }

const failures = []
function check(ok, what) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

function resolvePocketbase() {
  if (process.env.POCKETBASE_BIN) return process.env.POCKETBASE_BIN
  const local = path.join(repoRoot, '.tools', 'pocketbase')
  if (fs.existsSync(local)) return local
  return 'pocketbase'
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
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
      ...(data ? { 'content-type': 'application/json' } : {}),
      ...(headers ?? {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, json, text }
}

async function waitHealthy(deadlineMs) {
  const until = Date.now() + deadlineMs
  while (Date.now() < until) {
    try {
      if ((await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) return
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

// Mirrors the hook: sha256(message \n stack \n context). Context is the overlay
// call site that reported ("api.request", "vue:render function").
const signatureOf = (message, stack, context = '') =>
  crypto.createHash('sha256').update(`${message}\n${stack}\n${context}`).digest('hex')

async function main() {
  const pb = resolvePocketbase()
  fs.rmSync(SCRATCH, { recursive: true, force: true })
  fs.mkdirSync(path.join(SCRATCH, 'pb_data'), { recursive: true })
  fs.cpSync(path.join(repoRoot, 'deploy', 'pocketbase', 'pb_migrations'), path.join(SCRATCH, 'pb_migrations'), {
    recursive: true,
  })
  fs.cpSync(path.join(repoRoot, 'deploy', 'pocketbase', 'pb_hooks'), path.join(SCRATCH, 'pb_hooks'), { recursive: true })

  const dirs = [
    '--dir', path.join(SCRATCH, 'pb_data'),
    '--migrationsDir', path.join(SCRATCH, 'pb_migrations'),
    '--hooksDir', path.join(SCRATCH, 'pb_hooks'),
  ]
  await run(pb, ['superuser', 'upsert', ADMIN.email, ADMIN.password, ...dirs])
  const logPath = path.join(SCRATCH, 'pb.log')
  server = spawn(pb, ['serve', `--http=127.0.0.1:${PORT}`, ...dirs], {
    stdio: ['ignore', fs.openSync(logPath, 'w'), fs.openSync(logPath, 'a')],
  })
  await waitHealthy(30_000)

  const auth = await api('POST', '/api/collections/_superusers/auth-with-password', {
    data: { identity: ADMIN.email, password: ADMIN.password },
  })
  if (auth.status !== 200) throw new Error(`superuser auth -> ${auth.status} ${auth.text}`)
  const su = auth.json.token

  // ---- schema: the unique indexes the hook relies on -----------------------
  const col = await api('GET', '/api/collections/overlay_errors', { token: su })
  const indexes = (col.json?.indexes ?? []).map(String)
  check(indexes.length > 0, 'overlay_errors schema is readable')
  check(
    indexes.some((i) => /UNIQUE INDEX idx_overlay_errors_signature ON overlay_errors \(user, signature\)/i.test(i)),
    '(user, signature) is UNIQUE',
  )
  check(!indexes.some((i) => i.includes('idx_overlay_errors_dedupe')), 'the old non-unique dedupe index is gone')
  const writesCol = await api('GET', '/api/collections/overlay_error_writes', { token: su })
  check(
    (writesCol.json?.indexes ?? []).some((i) => /UNIQUE INDEX idx_overlay_error_writes_bucket/i.test(String(i))),
    'the write counter has a unique (user, minute) bucket',
  )

  const makeUser = async (name, role = 'client') =>
    (await api('POST', '/api/collections/users/records', {
      token: su,
      data: { email: `${name}-${Date.now()}@c11n.test`, password: PASSWORD, passwordConfirm: PASSWORD, name, role },
    })).json
  const impersonate = async (user) =>
    (await api('POST', `/api/collections/users/impersonate/${user.id}`, { token: su, data: { duration: 3600 } })).json.token

  const post = (token, data) => api('POST', '/api/c11n/errors', { token, data, headers: CSRF })

  const listFor = async (user) =>
    (
      await api(
        'GET',
        `/api/collections/overlay_errors/records?perPage=200&filter=${encodeURIComponent(`user='${user.id}'`)}`,
        { token: su },
      )
    ).json?.items ?? []

  // ---- 1. concurrent identical reports: one row, summed count -------------
  const racer = await makeUser('racer')
  const racerToken = await impersonate(racer)
  const message = `concurrent error ${Date.now()}`
  const stack = 'at boom (http://127.0.0.1:1/__c11n/overlay.js:1:1)'
  const responses = await Promise.all(Array.from({ length: 5 }, () => post(racerToken, { message, stack, count: 2 })))
  check(responses.every((r) => r.status === 200), `5 concurrent identical reports all answered 200 (got ${responses.map((r) => r.status).join(',')})`)
  let rows = await listFor(racer)
  check(rows.length === 1, `one row, not one per request (got ${rows.length})`)
  check(rows.length === 1 && Number(rows[0].count) === 10, `count summed to 10 (got ${rows[0]?.count})`)
  check(responses.filter((r) => r.json?.deduped === true).length >= 1, 'the insert race loser folded into the winner')

  // ---- 2. clamp: 1e9 - 1 plus 1000 is exactly 1e9 --------------------------
  const clapper = await makeUser('clamp')
  const clampMessage = `clamp probe ${Date.now()}`
  const clampStack = 'at clamp (http://127.0.0.1:1/__c11n/overlay.js:2:2)'
  const seeded = await api('POST', '/api/collections/overlay_errors/records', {
    token: su,
    data: {
      message: clampMessage,
      stack: clampStack,
      url: '/',
      ua: 'check',
      version: '0.0.0',
      count: 1_000_000_000 - 1,
      signature: signatureOf(clampMessage, clampStack),
      firstSeen: new Date().toISOString(),
      lastSeen: new Date().toISOString(),
      user: clapper.id,
    },
  })
  check(seeded.status === 200, `seeded a row at the clamp edge (got ${seeded.status})`)
  const clamped = await post(await impersonate(clapper), { message: clampMessage, stack: clampStack, count: 1000 })
  check(
    clamped.status === 200 && Number(clamped.json?.count) === 1_000_000_000,
    `count clamped at 1e9 (got ${clamped.status} ${JSON.stringify(clamped.json)})`,
  )

  // ---- 3. write budget: dedupe updates count, 61st write is 429 -----------
  const looper = await makeUser('looper')
  const looperToken = await impersonate(looper)
  const loopMessage = `loop probe ${Date.now()}`
  const loopStack = 'at loop (http://127.0.0.1:1/__c11n/overlay.js:3:3)'
  const statuses = []
  for (let i = 0; i < 61; i++) {
    statuses.push((await post(looperToken, { message: loopMessage, stack: loopStack, count: 1 })).status)
  }
  check(statuses.slice(0, 60).every((s) => s === 200), `first 60 writes accepted (got ${statuses.slice(0, 60).join(',')})`)
  check(statuses[60] === 429, `the 61st write (a dedupe update) is rate limited (got ${statuses[60]})`)
  rows = await listFor(looper)
  check(rows.length === 1 && Number(rows[0].count) === 60, `the loop is one row with count 60 (got ${rows.length} row(s), count ${rows[0]?.count})`)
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
console.log('\nbeacon dedupe is race-free, clamped and write-capped')
