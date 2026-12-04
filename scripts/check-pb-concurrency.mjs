#!/usr/bin/env node
// check-pb-concurrency.mjs — PocketBase must survive concurrent requests.
//
// Two checks, both about the same class of bug:
//
//  1. STRUCTURAL. No `$app.store().set(...)` may store a function or an object.
//     A JS function value created while the hooks load belongs to the loader's
//     goja Runtime. PocketBase runs each handler on a pooled Runtime; two
//     concurrent handlers that call the stored function write the same goja
//     maps and Go aborts the process with
//         fatal error: concurrent map writes
//     which is not recoverable and cannot be caught in JS. So the rule is:
//     `$app.store()` holds primitives only (number/string/boolean/null, or a
//     call to a known primitive-returning helper such as envInt); shared CODE
//     lives in `pb_hooks/lib/` and is `require()`d INSIDE the handler, where it
//     is compiled on that request's own Runtime.
//
//  2. RUNTIME. Boots the pinned PocketBase with the repo's real hooks and
//     migrations on a free port and fires 10 endpoints — including
//     `GET /api/c11n/session` with `Accept: text/html`, the unauthenticated
//     gate that every page view hits (Caddy's forward_auth subrequest until
//     ADR 0011), and the 6.9 routes
//     that require the shared session helpers (renew anonymous and with a
//     session that is due, members) — 5 rounds x 100 concurrent. Asserts no
//     5xx and that the process is still serving afterwards. On the unfixed
//     hook the gate burst kills PocketBase within ~1000-1300 requests
//     ("fatal error: concurrent map writes" in the log), and a stored helper
//     answers 500 on the routes that call it.
//
// Also asserts the packaging ships `pb_hooks/lib/`: the Dockerfile COPYs the
// directory (not `*.pb.js`), docker-compose mounts it, and stack.sh copies it.
// A library file that no image contains would only fail at runtime.
//
// Usage: node scripts/check-pb-concurrency.mjs [--port N] [--n 100] [--rounds 5]
// Env:   C11N_BIN  (defaults to <repo>/.tools/c11n, built by scripts/fetch-tools.sh)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { c11nBin, c11nServeArgs, c11nServeEnv } from './c11n-bin.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i === -1 ? d : argv[i + 1]
}
const HOOKS = path.join(repoRoot, 'deploy/pocketbase/pb_hooks')
const MIGRATIONS = path.join(repoRoot, 'deploy/pocketbase/pb_migrations')
const PORT = Number(arg('port', process.env.C11N_PB_CONCURRENCY_PORT || 28190))
const N = Number(arg('n', '100'))
const ROUNDS = Number(arg('rounds', '5'))
const PB = c11nBin(repoRoot)
const BASE = `http://127.0.0.1:${PORT}`
const SCRATCH = path.join(repoRoot, '.stack', 'pb-concurrency')
const ADMIN = { email: 'pb-concurrency-admin@c11n.test', password: 'pb-concurrency-password' }
const CSRF = { origin: BASE, 'sec-fetch-site': 'same-origin' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const failures = []
const ok = (cond, what) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${what}`)
  if (!cond) failures.push(what)
}

// ---------------------------------------------------------------- structural
// `allowed` is the whole list on purpose: a new value shape must be added here
// consciously. An identifier (a function), an object literal, an array or an
// arrow function all fail.
const PRIMITIVE_HELPERS = ['envInt']

function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    const next = src[i + 1]
    if (quote) {
      out += c
      if (c === '\\') {
        out += next ?? ''
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    out += c
    i++
  }
  return out
}

// Returns [{ value, line }] for every `.store().set(KEY, VALUE)`.
function storeSets(src) {
  const sets = []
  const re = /\.store\s*\(\s*\)\s*\.\s*set\s*\(/g
  let m
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length
    let depth = 1
    const args = []
    let current = ''
    let quote = null
    while (i < src.length && depth > 0) {
      const c = src[i]
      if (quote) {
        current += c
        if (c === '\\') {
          current += src[i + 1] ?? ''
          i += 2
          continue
        }
        if (c === quote) quote = null
        i++
        continue
      }
      if (c === "'" || c === '"' || c === '`') {
        quote = c
        current += c
      } else if (c === '(' || c === '[' || c === '{') {
        depth++
        current += c
      } else if (c === ')' || c === ']' || c === '}') {
        depth--
        if (depth === 0) {
          args.push(current)
          break
        }
        current += c
      } else if (c === ',' && depth === 1) {
        args.push(current)
        current = ''
      } else {
        current += c
      }
      i++
    }
    // keys[0] is the key, the rest is the value expression (normally one).
    const value = args.slice(1).join(',').trim()
    const line = src.slice(0, m.index).split('\n').length
    sets.push({ value, line })
  }
  return sets
}

function isPrimitiveExpression(value) {
  if (/^(true|false|null)$/.test(value)) return true
  if (/^-?\d+(\.\d+)?$/.test(value)) return true
  if (/^'(?:[^'\\]|\\.)*'$/s.test(value)) return true
  if (/^"(?:[^"\\]|\\.)*"$/s.test(value)) return true
  for (const helper of PRIMITIVE_HELPERS) {
    if (new RegExp(`^${helper}\\s*\\(`).test(value)) return true
  }
  return false
}

function structural() {
  console.log('structural: $app.store() holds primitives only')
  const files = fs
    .readdirSync(HOOKS)
    .filter((f) => f.endsWith('.pb.js'))
    .sort()
  let total = 0
  for (const file of files) {
    const src = stripComments(fs.readFileSync(path.join(HOOKS, file), 'utf8'))
    for (const { value, line } of storeSets(src)) {
      total++
      ok(isPrimitiveExpression(value), `${file}:${line} stores a primitive, not \`${value.slice(0, 60)}\``)
    }
  }
  ok(total > 0, `found ${total} $app.store().set() calls to audit`)

  // Every lib file a handler requires must exist (and be exported), otherwise
  // the require only fails at request time.
  const required = new Set()
  for (const file of files) {
    const src = stripComments(fs.readFileSync(path.join(HOOKS, file), 'utf8'))
    const re = /require\s*\(\s*`\$\{__hooks\}\/([^`]+)`\s*\)/g
    let m
    while ((m = re.exec(src))) required.add(m[1])
  }
  for (const rel of [...required].sort()) {
    ok(fs.existsSync(path.join(HOOKS, rel)), `required lib file exists: pb_hooks/${rel}`)
  }
  ok(required.size > 0, `found ${required.size} lib require() calls`)

  // Packaging: the whole pb_hooks directory must be shipped, not just *.pb.js.
  console.log('structural: the image/stack ship pb_hooks/lib')
  const dockerfile = fs.readFileSync(path.join(repoRoot, 'deploy/c11n/Dockerfile'), 'utf8')
  ok(/^\s*COPY\b[^\n]*\sdeploy\/pocketbase\/pb_hooks\s+\/pb\/pb_hooks\/?\s*$/m.test(dockerfile),
    'deploy/c11n/Dockerfile COPYs the whole pb_hooks directory (lib/ included)')
  const compose = fs.readFileSync(path.join(repoRoot, 'deploy/docker-compose.yml'), 'utf8')
  ok(/source:\s*\.\/pocketbase\/pb_hooks\s*\n\s*target:\s*\/pb\/pb_hooks\s*$/m.test(compose) ||
    /\.\/pocketbase\/pb_hooks:\/pb\/pb_hooks/.test(compose), 'docker-compose mounts the pb_hooks directory')
  const stack = fs.readFileSync(path.join(repoRoot, 'scripts/stack.sh'), 'utf8')
  ok(/cp -a "\$REPO_ROOT\/deploy\/pocketbase\/pb_hooks"/.test(stack), 'stack.sh copies the pb_hooks directory')
}

// ------------------------------------------------------------------- runtime
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    c.stdout.on('data', (d) => (out += d))
    c.stderr.on('data', (d) => (out += d))
    c.on('error', reject)
    c.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} -> ${code}\n${out}`))))
  })
}

async function req(method, url, { token, data, headers, cookie } = {}) {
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
    signal: AbortSignal.timeout(10000),
  })
  const text = await res.text()
  return { status: res.status, text, headers: Object.fromEntries(res.headers.entries()) }
}

const healthy = async () => {
  try {
    return (await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1500) })).ok
  } catch {
    return false
  }
}

let server = null
const logPath = path.join(SCRATCH, 'pb.log')
const fatalHead = () => {
  const text = fs.readFileSync(logPath, 'utf8')
  const i = text.indexOf('fatal error')
  return i === -1 ? '' : text.slice(i, i + 400)
}

async function stop() {
  if (!server || server.exitCode !== null) return
  server.kill('SIGTERM')
  await sleep(500)
  if (server.exitCode === null) server.kill('SIGKILL')
}

async function runtime() {
  console.log(`runtime: 10 endpoints x ${ROUNDS} rounds x ${N} concurrent on 127.0.0.1:${PORT}`)
  if (!fs.existsSync(PB)) {
    ok(false, `c11n binary exists at ${PB} (run scripts/fetch-tools.sh or set C11N_BIN)`)
    return
  }
  fs.rmSync(SCRATCH, { recursive: true, force: true })
  fs.mkdirSync(path.join(SCRATCH, 'pb_data'), { recursive: true })
  const dirs = ['--dir', path.join(SCRATCH, 'pb_data'), '--migrationsDir', MIGRATIONS, '--hooksDir', HOOKS]
  await run(PB, ['superuser', 'upsert', ADMIN.email, ADMIN.password, ...dirs])
  fs.writeFileSync(logPath, '')
  server = spawn(PB, c11nServeArgs(dirs), {
    stdio: ['ignore', fs.openSync(logPath, 'a'), fs.openSync(logPath, 'a')],
    env: c11nServeEnv(repoRoot, PORT),
  })
  let up = false
  for (let i = 0; i < 150; i++) {
    if (await healthy()) {
      up = true
      break
    }
    await sleep(200)
  }
  if (!up) {
    ok(false, 'PocketBase starts with the repo hooks')
    console.log(fs.readFileSync(logPath, 'utf8').slice(-2000))
    return
  }
  ok(true, 'PocketBase starts with the repo hooks')

  const auth = await req('POST', '/api/collections/_superusers/auth-with-password', {
    data: { identity: ADMIN.email, password: ADMIN.password },
  })
  if (auth.status !== 200) {
    ok(false, `superuser auth (got ${auth.status})`)
    return
  }
  const su = JSON.parse(auth.text).token

  const mkUser = async (role) => {
    const email = `conc-${role}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@c11n.test`
    const password = 'conc-password-123456'
    const r = await req('POST', '/api/collections/users/records', {
      token: su,
      data: { email, password, passwordConfirm: password, name: role, role },
    })
    if (r.status !== 200) throw new Error(`create ${role} -> ${r.status} ${r.text}`)
    return JSON.parse(r.text)
  }
  const impersonate = async (id, duration) =>
    JSON.parse((await req('POST', `/api/collections/users/impersonate/${id}`, { token: su, data: { duration } })).text).token

  let member
  let agent
  let owner
  try {
    member = await mkUser('client')
    agent = await mkUser('agent')
    owner = await mkUser('owner')
  } catch (err) {
    ok(false, `fixtures: ${err.message}`)
    return
  }
  const memberToken = await impersonate(member.id, 3600)
  const memberCookie = `c11n_session=${memberToken}`
  const agentCookie = `c11n_session=${await impersonate(agent.id, 3600)}`
  const ownerToken = await impersonate(owner.id, 3600)

  // Correct behaviour before the load: proves the routes are actually mounted,
  // so "no 5xx" cannot pass by 404ing everything.
  const gate = await req('GET', '/api/c11n/session', { headers: { accept: 'text/html' } })
  ok(gate.status === 302, `anonymous HTML gate answers 302 (got ${gate.status})`)
  const meAnon = await req('GET', '/api/c11n/me', { headers: { accept: 'application/json' } })
  ok(meAnon.status === 401, `anonymous /me answers 401 (got ${meAnon.status})`)
  const meAuthed = await req('GET', '/api/c11n/me', { headers: { accept: 'application/json' }, cookie: memberCookie })
  ok(meAuthed.status === 200, `authed /me answers 200 (got ${meAuthed.status})`)
  const agentHtml = await req('GET', '/api/c11n/session', { headers: { accept: 'text/html' }, cookie: agentCookie })
  ok(agentHtml.status === 403, `agent HTML gate answers 403 (got ${agentHtml.status})`)
  const renewAnon = await req('POST', '/api/c11n/auth/renew', { headers: { accept: 'application/json', ...CSRF }, data: {} })
  ok(renewAnon.status === 401, `anonymous renew answers 401 (got ${renewAnon.status})`)
  // An impersonated 1-hour token was minted with a 365-day TTL, so its derived
  // issue time is a year old: this session is "due", and renewal must mint a
  // cookie rather than answer {renewed:false}.
  const renewDue = await req('POST', '/api/c11n/auth/renew', { headers: { accept: 'application/json', cookie: memberCookie, ...CSRF }, data: {} })
  ok(renewDue.status === 200 && JSON.parse(renewDue.text).renewed === true,
    `renew with a due session answers 200 {renewed:true} (got ${renewDue.status} ${renewDue.text})`)
  const membersOwner = await req('GET', '/api/c11n/members', { token: ownerToken, headers: { accept: 'application/json' } })
  ok(membersOwner.status === 200, `owner member list answers 200 (got ${membersOwner.status})`)
  // 6.8: mounted, authenticated and same-origin checked; an empty body is a
  // 400, not a write — the load below must not fill the table.
  const errorEmpty = await req('POST', '/api/c11n/errors', {
    token: memberToken,
    headers: { accept: 'application/json', ...CSRF },
    data: {},
  })
  ok(errorEmpty.status === 400, `authed empty error report answers 400 (got ${errorEmpty.status})`)

  const endpoints = [
    ['GET /api/c11n/session (anonymous, HTML gate)', () => req('GET', '/api/c11n/session', { headers: { accept: 'text/html' } })],
    ['GET /api/c11n/session (anonymous, JSON)', () => req('GET', '/api/c11n/session', { headers: { accept: 'application/json' } })],
    ['GET /api/c11n/session (session cookie)', () => req('GET', '/api/c11n/session', { headers: { accept: 'application/json' }, cookie: memberCookie })],
    ['GET /api/c11n/me (session cookie)', () => req('GET', '/api/c11n/me', { headers: { accept: 'application/json' }, cookie: memberCookie })],
    ['GET /api/c11n/me (anonymous)', () => req('GET', '/api/c11n/me', { headers: { accept: 'application/json' } })],
    ['GET /api/c11n/session (agent cookie, HTML)', () => req('GET', '/api/c11n/session', { headers: { accept: 'text/html' }, cookie: agentCookie })],
    ['POST /api/c11n/auth/renew (anonymous)', () => req('POST', '/api/c11n/auth/renew', { headers: { accept: 'application/json', ...CSRF }, data: {} })],
    ['POST /api/c11n/auth/renew (due session)', () => req('POST', '/api/c11n/auth/renew', { headers: { accept: 'application/json', cookie: memberCookie, ...CSRF }, data: {} })],
    ['GET /api/c11n/members (owner token)', () => req('GET', '/api/c11n/members', { token: ownerToken, headers: { accept: 'application/json' } })],
    ['POST /api/c11n/errors (empty body)', () => req('POST', '/api/c11n/errors', { token: memberToken, headers: { accept: 'application/json', ...CSRF }, data: {} })],
  ]

  for (const [name, call] of endpoints) {
    let died = 0
    let fiveHundreds = 0
    for (let r = 1; r <= ROUNDS; r++) {
      if (!(await healthy())) {
        died = r
        break
      }
      const results = await Promise.allSettled(Array.from({ length: N }, call))
      for (const x of results) {
        if (x.status === 'fulfilled' && x.value.status >= 500) fiveHundreds++
      }
      await sleep(300)
      if (!(await healthy())) died = r
      if (died) break
    }
    ok(died === 0, `${name}: alive after ${ROUNDS} x ${N} concurrent requests${died ? ` (died in round ${died})` : ''}`)
    ok(fiveHundreds === 0, `${name}: no 5xx under load (got ${fiveHundreds})`)
    if (died) {
      console.log('    ---- process log ----')
      for (const line of fatalHead().split('\n').slice(0, 6)) console.log('    ' + line)
      break
    }
  }
}

try {
  structural()
  await runtime()
} catch (err) {
  failures.push(`error: ${err.message}`)
} finally {
  await stop()
}

if (failures.length > 0) {
  console.log(`\n${failures.length} failed:`)
  for (const f of failures) console.log(`  - ${f}`)
  console.log(`scratch state kept at ${SCRATCH}`)
  process.exit(1)
}
fs.rmSync(SCRATCH, { recursive: true, force: true })
console.log('\nPocketBase survives concurrent requests; $app.store() holds primitives only')