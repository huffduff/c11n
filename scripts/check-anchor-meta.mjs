#!/usr/bin/env node
// scripts/check-anchor-meta.mjs — the 4 KB anchorMeta cap is create-time only.
//
// Why this is a script and not a Playwright spec: the case it pins is a row
// that predates the cap, and the public API cannot create one (the create hook
// rejects it). It is a superuser write plus an author update on a scratch
// PocketBase, with the real pb_hooks loaded — no browser, exit 1 on regression.
//
// The bug this guards (review round 1 of 6.4): the cap used to be a
// `maxSize: 4096` on the json field. PocketBase validates the WHOLE record on
// every save, so one row with a larger anchorMeta — written before the cap
// existed — became permanently un-updatable through the API, even for a
// superuser (`validation_json_size_limit`). Resolving such a thread 400'd.
//
// What it proves:
//   1. `comments.anchorMeta` has NOT been shrunk (maxSize stays 50000); the
//      4 KB rule is not a schema constraint;
//   2. the create hook measures UTF-8 BYTES: 3072 and exactly 4096 are
//      accepted, 4097 is rejected and the message reports 4097, and ~6 KB of
//      multibyte (1500 emoji = 6000 UTF-8 bytes, 3000 JS units) is rejected;
//   3. a superuser can still seed a 10 KB row (the repair/import path);
//   4. its author can resolve it through the API with the hooks active (200),
//      and the oversized anchorMeta is untouched.
//
// MUTATION: measure `JSON.stringify(e.record.get(...)).length` instead (the
// old code counts ['{', '"', ...] at ~4 chars per byte) — check (2) fails on
// the 3072-byte positive case.
//
// Usage: node scripts/check-anchor-meta.mjs [--keep] [--port 28196]
//   POCKETBASE_BIN overrides the binary; otherwise .tools/pocketbase, else
//   `pocketbase` from PATH.
//
// State lives in .stack/anchor-meta/ (gitignored) and is removed on success.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const argv = process.argv.slice(2)
const keep = argv.includes('--keep')
const portArg = argv.indexOf('--port')
const PORT = portArg === -1 ? Number(process.env.C11N_ANCHOR_META_PORT ?? 28196) : Number(argv[portArg + 1])
const BASE = `http://127.0.0.1:${PORT}`

const ADMIN = { email: 'anchor-meta-admin@c11n.test', password: 'anchor-meta-password' }
const PASSWORD = 'anchor-meta-user-password'
const SCRATCH = path.join(repoRoot, '.stack', 'anchor-meta')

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
  return 'pocketbase' // PATH; the error below is clearer than a stat()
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

async function api(method, url, { token, data } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      ...(token ? { authorization: token } : {}),
      ...(data ? { 'content-type': 'application/json' } : {}),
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

async function main() {
  const pb = resolvePocketbase()

  fs.rmSync(SCRATCH, { recursive: true, force: true })
  fs.mkdirSync(path.join(SCRATCH, 'pb_data'), { recursive: true })
  const hooksDir = path.join(SCRATCH, 'pb_hooks')
  fs.cpSync(path.join(repoRoot, 'deploy', 'pocketbase', 'pb_hooks'), hooksDir, { recursive: true })
  fs.cpSync(path.join(repoRoot, 'deploy', 'pocketbase', 'pb_migrations'), path.join(SCRATCH, 'pb_migrations'), {
    recursive: true,
  })

  const dirs = [
    '--dir',
    path.join(SCRATCH, 'pb_data'),
    '--migrationsDir',
    path.join(SCRATCH, 'pb_migrations'),
    '--hooksDir',
    hooksDir,
  ]
  console.log(`booting ${pb} on :${PORT} with the real pb_hooks`)
  await run(pb, ['superuser', 'upsert', ADMIN.email, ADMIN.password, ...dirs])

  const logPath = path.join(SCRATCH, 'pb.log')
  server = spawn(pb, ['serve', `--http=127.0.0.1:${PORT}`, ...dirs], {
    stdio: ['ignore', fs.openSync(logPath, 'w'), fs.openSync(logPath, 'a')],
  })
  server.on('exit', (code) => {
    if (code !== null && code !== 0) console.log(`  note PocketBase exited with ${code} (see ${logPath})`)
  })
  await waitHealthy(30_000)

  const auth = await api('POST', '/api/collections/_superusers/auth-with-password', {
    data: { identity: ADMIN.email, password: ADMIN.password },
  })
  if (auth.status !== 200) throw new Error(`superuser auth -> ${auth.status} ${auth.text}`)
  const su = auth.json.token

  // 1. The schema was not shrunk: maxSize is a storage limit, not the cap.
  const collection = await api('GET', '/api/collections/comments', { token: su })
  const metaField = (collection.json?.fields ?? []).find((f) => f.name === 'anchorMeta')
  check(metaField?.type === 'json', `comments.anchorMeta is a json field (got ${metaField?.type})`)
  check(
    Number(metaField?.maxSize) === 50000,
    `comments.anchorMeta maxSize is untouched at 50000 (got ${metaField?.maxSize}; a 4096 here makes old rows un-updatable)`,
  )

  const projectRes = await api('GET', `/api/collections/projects/records?perPage=1&filter=${encodeURIComponent("slug='default'")}`, { token: su })
  const project = projectRes.json?.items?.[0]?.id
  if (!project) throw new Error('no seeded `default` project — did the migrations run?')

  const author = (
    await api('POST', '/api/collections/users/records', {
      token: su,
      data: {
        email: `anchor-${Date.now()}@c11n.test`,
        password: PASSWORD,
        passwordConfirm: PASSWORD,
        name: 'Anchor Author',
        role: 'client',
      },
    })
  ).json
  if (!author?.id) throw new Error('could not create the author')

  const impersonate = await api('POST', `/api/collections/users/impersonate/${author.id}`, {
    token: su,
    data: { duration: 3600 },
  })
  if (impersonate.status !== 200) throw new Error(`author impersonation -> ${impersonate.status} ${impersonate.text}`)
  const authorToken = impersonate.json.token

  const bigMeta = { tag: 'h1', text: 'x'.repeat(10_000), rect: { x: 0, y: 0, width: 1, height: 1 } }

  // anchorMeta whose serialised JSON is exactly `bytes` UTF-8 bytes. The hook
  // measures the bytes PocketBase hands it (the stored JSON), ASCII == bytes.
  function metaOfBytes(bytes) {
    const base = { tag: 'h1', text: '', rect: { x: 0, y: 0, width: 1, height: 1 } }
    const overhead = Buffer.byteLength(JSON.stringify(base))
    return { ...base, text: 'x'.repeat(bytes - overhead) }
  }

  async function createWith(anchorMeta, body) {
    return api('POST', '/api/collections/comments/records', {
      token: authorToken,
      data: { project, path: '/', selector: 'h1', body, author: author.id, anchorMeta },
    })
  }

  // 2. The cap: 4 KB of JSON, not 4 KB of "characters JSON.stringify saw".
  const ok3k = await createWith(metaOfBytes(3072), 'three KB meta')
  check(ok3k.status === 200, `client create with 3072-byte anchorMeta -> ${ok3k.status} (expected 200) ${ok3k.text.slice(0, 200)}`)
  const exact = await createWith(metaOfBytes(4096), 'exactly four KB meta')
  check(exact.status === 200, `client create with exactly 4096-byte anchorMeta -> ${exact.status} (expected 200) ${exact.text.slice(0, 200)}`)
  const over = await createWith(metaOfBytes(4097), 'one byte over meta')
  check(over.status === 400, `client create with 4097-byte anchorMeta -> ${over.status} (expected 400) ${over.text.slice(0, 200)}`)
  check(
    String(over.json?.message ?? '').includes('4097'),
    `the rejection reports the measured byte size 4097 (got ${JSON.stringify(over.json?.message)})`,
  )
  check(
    String(over.json?.message ?? '').toLowerCase().includes('anchormeta'),
    `the rejection names anchorMeta (got ${JSON.stringify(over.json?.message)})`,
  )

  // 2b. Multibyte: 1500 emoji are 6000 UTF-8 bytes of text (~6064 with the
  //     envelope) but only 3000 JS string units on the wire — the old
  //     char-count check let this through.
  const emoji = await createWith(
    { tag: 'h1', text: '\u{1F600}'.repeat(1500), rect: { x: 0, y: 0, width: 1, height: 1 } },
    'multibyte meta',
  )
  check(emoji.status === 400, `client create with ~6 KB of emoji anchorMeta -> ${emoji.status} (expected 400) ${emoji.text.slice(0, 200)}`)

  // 3. An "old" row: the superuser path bypasses the create hook.
  const legacy = await api('POST', '/api/collections/comments/records', {
    token: su,
    data: { project, path: '/', selector: 'h1', body: 'legacy oversized meta', author: author.id, anchorMeta: bigMeta },
  })
  check(legacy.status === 200, `superuser seeds a 10 KB anchorMeta row -> ${legacy.status} (expected 200)`)
  if (legacy.status !== 200) return

  // 4. The author can still write the row. Before the fix this 400'd with
  //    validation_json_size_limit, even though the request does not touch
  //    anchorMeta at all.
  const resolved = await api('PATCH', `/api/collections/comments/records/${legacy.json.id}`, {
    token: authorToken,
    data: { resolved: true },
  })
  check(resolved.status === 200, `author resolves the oversized-anchorMeta row -> ${resolved.status} (expected 200)`)
  check(resolved.status !== 200 || resolved.json?.resolved === true, `the resolve stuck (${resolved.text.slice(0, 200)})`)
  const storedMeta = resolved.json?.anchorMeta
  check(
    storedMeta?.tag === bigMeta.tag && storedMeta?.text?.length === bigMeta.text.length,
    'the oversized anchorMeta is unchanged by the resolve',
  )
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
console.log('\nanchorMeta cap is create-time only; a legacy oversized row still updates')
