#!/usr/bin/env node
// scripts/check-migrations.mjs — the Phase 3 identity migration is reversible
// on a database that already has data.
//
// Why a script and not a Playwright spec: e2e always starts from an EMPTY
// pb_data (global-setup wipes it), so it can never exercise "up on a DB with
// rows in it", and it has no way to run `pocketbase migrate down`. This is the
// same reasoning as scripts/check-rule-floor.mjs: one scratch PocketBase on a
// scratch port, plain HTTP, no browser, exit 1 on a regression.
//
// What it proves, in order:
//   1. the schema BEFORE the migrations under test accepts data (users,
//      comments, replies), then all six apply on top of that DB;
//   2. after `up`: `users.role` is a required select with the four ADR 0008
//      values, pre-existing users are backfilled to `team`, `invites` exists
//      with all five API rules null, `users.updateRule` carries the C1 floor,
//      `users.createRule` is still null, `comments`/`replies` gained their
//      `editedAt` date while the comments rule refuses it on the non-author
//      branch, the disabled gate leaves a PUBLIC ("") rule public, and
//      `overlay_errors` exists with owner/team read rules;
//   3. `down 1` reverts only the newest 6.8 migration (0600): `overlay_errors`
//      is back to 0500's exact shape, including the recreated
//      `idx_overlay_errors_dedupe` SQL string, with no `signature` field and no
//      write-counter table. Then `down N-1` removes `invites`, the `role`
//      field, the rule floor, both `editedAt` pieces and `overlay_errors` —
//      with rows in `invites` — and LEAVES THE DATA ALONE (user, comment and
//      reply rows survive; every gated rule is byte-identical to its pre-up
//      string);
//   4. `up` again reapplies cleanly (the backfill is idempotent) and every
//      piece is back.
//
// Usage: node scripts/check-migrations.mjs [--keep] [--port 28197]
//   POCKETBASE_BIN overrides the binary; otherwise .tools/pocketbase, else
//   `pocketbase` from PATH.
//
// State lives in .stack/migrations-check/ (gitignored), removed on success.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const argv = process.argv.slice(2)
const keep = argv.includes('--keep')
const portArg = argv.indexOf('--port')
const PORT = portArg === -1 ? Number(process.env.C11N_MIGRATIONS_PORT ?? 28197) : Number(argv[portArg + 1])
const BASE = `http://127.0.0.1:${PORT}`

// The migrations under test. Named explicitly on purpose: the check is about
// their reversibility, and a rename is a signal to update this file. They are
// applied in this order, and `down` has to revert exactly them.
const MIGRATION = '1764001000_roles_and_invites.js'
const FLOOR_MIGRATION = '1764001100_users_update_rule_floor.js'
const EDITED_AT_MIGRATION = '1767000000_edited_at.js'
const EDITED_AT_RULE_MIGRATION = '1767000200_comments_edited_at_rule.js'
const SESSION_MIGRATION = '1767000300_users_session_lifecycle.js'
const DISABLED_GATE_MIGRATION = '1767000400_disabled_read_gate.js'
const ERRORS_MIGRATION = '1767000500_overlay_errors.js'
// Review round 1: the signature dedupe + write counter (needs 0500's table).
const ERROR_SIGNATURE_MIGRATION = '1767000600_overlay_errors_signature.js'
const IDENTITY_MIGRATIONS = [MIGRATION, FLOOR_MIGRATION]
// 6.6's pair rides the same batch: the editedAt column and its update-rule
// clause must also revert and re-apply on a DB that already has rows.
const EDIT_MIGRATIONS = [EDITED_AT_MIGRATION, EDITED_AT_RULE_MIGRATION]
// 6.9's session-lifecycle columns ride it too (disabled + sessionIssuedAt), and
// round-3's rule gate that puts `disabled` into comments/replies/projects.
// 6.8's error-beacon collection is the newest and reverts first.
const UNDER_TEST = [
  ...IDENTITY_MIGRATIONS,
  ...EDIT_MIGRATIONS,
  SESSION_MIGRATION,
  DISABLED_GATE_MIGRATION,
  ERRORS_MIGRATION,
  ERROR_SIGNATURE_MIGRATION,
]
const ROLES = ['owner', 'team', 'client', 'agent']

const ADMIN = { email: 'migrations-admin@c11n.test', password: 'migrations-password' }
const PASSWORD = 'migrations-user-password'
const SCRATCH = path.join(repoRoot, '.stack', 'migrations-check')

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

function run(cmd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(' ')} -> ${code}\n${out}`))))
    if (input) {
      // `migrate down` refuses to run without a "y" on stdin, and it exits 0
      // when cancelled — so a silent cancel would look like a successful down.
      child.stdin.end(input)
    }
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

async function start(pb, dirs) {
  const logPath = path.join(SCRATCH, 'pb.log')
  server = spawn(pb, ['serve', `--http=127.0.0.1:${PORT}`, ...dirs], {
    stdio: ['ignore', fs.openSync(logPath, 'w'), fs.openSync(logPath, 'a')],
  })
  server.on('exit', (code) => {
    if (code !== null && code !== 0) console.log(`  note PocketBase exited with ${code} (see ${logPath})`)
  })
  await waitHealthy(30_000)
}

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

async function superuserToken() {
  const auth = await api('POST', '/api/collections/_superusers/auth-with-password', {
    data: { identity: ADMIN.email, password: ADMIN.password },
  })
  if (auth.status !== 200) throw new Error(`superuser auth -> ${auth.status} ${auth.text}`)
  return auth.json.token
}

async function main() {
  const pb = resolvePocketbase()

  fs.rmSync(SCRATCH, { recursive: true, force: true })
  const dataDir = path.join(SCRATCH, 'pb_data')
  const hooksDir = path.join(SCRATCH, 'pb_hooks') // deliberately empty: migrations only
  const preDir = path.join(SCRATCH, 'migrations-pre')
  const fullDir = path.join(SCRATCH, 'migrations-full')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(hooksDir, { recursive: true })
  fs.mkdirSync(preDir, { recursive: true })

  const sourceDir = path.join(repoRoot, 'deploy', 'pocketbase', 'pb_migrations')
  const all = fs.readdirSync(sourceDir).filter((f) => f.endsWith('.js'))
  for (const migration of UNDER_TEST) {
    if (!all.includes(migration)) throw new Error(`${migration} is missing from deploy/pocketbase/pb_migrations`)
  }
  // "pre" is every migration EXCEPT the ones under test, so the DB really
  // starts without `users.role`, without `invites`, without the users rule
  // floor and without `editedAt`.
  for (const file of all) {
    if (UNDER_TEST.includes(file)) continue
    fs.copyFileSync(path.join(sourceDir, file), path.join(preDir, file))
  }
  // "mid" is everything except the newest 6.8 migration: reverting ONLY that
  // one has to leave `overlay_errors` exactly as 1767000500 created it.
  const midDir = path.join(SCRATCH, 'migrations-mid')
  fs.mkdirSync(midDir, { recursive: true })
  for (const file of all) {
    if (file === ERROR_SIGNATURE_MIGRATION) continue
    fs.copyFileSync(path.join(sourceDir, file), path.join(midDir, file))
  }
  fs.cpSync(sourceDir, fullDir, { recursive: true })

  // ---- 1. the pre-identity schema, with data in it -----------------------
  console.log(`booting ${pb} on :${PORT} with the schema BEFORE ${MIGRATION}`)
  const preDirs = ['--dir', dataDir, '--migrationsDir', preDir, '--hooksDir', hooksDir]
  await run(pb, ['superuser', 'upsert', ADMIN.email, ADMIN.password, ...preDirs])
  await start(pb, preDirs)

  let su = await superuserToken()
  const projectRes = await api('GET', `/api/collections/projects/records?perPage=1&filter=${encodeURIComponent("slug='default'")}`, { token: su })
  const project = projectRes.json?.items?.[0]?.id
  if (!project) throw new Error('no seeded `default` project — did the pre-identity migrations run?')

  const user = (await api('POST', '/api/collections/users/records', {
    token: su,
    data: { email: `legacy-${Date.now()}@c11n.test`, password: PASSWORD, passwordConfirm: PASSWORD, name: 'Legacy' },
  })).json
  check(!!user?.id, 'a user can be created before the role field exists')
  check(user && !('role' in user), 'the pre-identity user has no role field')

  const comment = (await api('POST', '/api/collections/comments/records', {
    token: su,
    data: { project, path: '/', selector: '#legacy', body: 'before the identity migration', author: user.id, seq: 1 },
  })).json
  check(!!comment?.id, 'a comment can be created before the identity migration')
  const reply = (await api('POST', '/api/collections/replies/records', {
    token: su,
    data: { comment: comment.id, body: 'legacy reply', author: user.id },
  })).json
  check(!!reply?.id, 'a reply can be created before the identity migration')

  // 6.9 round-3: a deliberately PUBLIC rule (empty string) must stay public.
  // The disabled gate skips empty rules; appending an auth clause to one would
  // silently close a collection its owner opened on purpose. Set it on the
  // pre-identity schema so the migration under test sees it on the way up.
  const publicRule = await api('PATCH', '/api/collections/projects', {
    token: su,
    data: { listRule: '' },
  })
  check(publicRule.status === 200, `a project rule can be opened publicly before up (got ${publicRule.status})`)

  // Snapshot every rule of the three gated collections BEFORE `up`, so `down`
  // can be held to byte-identical restoration rather than "close enough".
  const RULE_NAMES = ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule']
  const rulesBefore = {}
  for (const name of ['comments', 'replies', 'projects']) {
    const col = (await api('GET', `/api/collections/${name}`, { token: su })).json
    rulesBefore[name] = Object.fromEntries(RULE_NAMES.map((r) => [r, col?.[r] ?? null]))
  }

  await stop()

  // ---- 2. up, on top of the data -----------------------------------------
  const fullDirs = ['--dir', dataDir, '--migrationsDir', fullDir, '--hooksDir', hooksDir]
  console.log(`\nmigrate up (applying ${MIGRATION} to a DB with data)`)
  await run(pb, ['migrate', 'up', ...fullDirs])
  await start(pb, fullDirs)
  su = await superuserToken()

  const usersCol = await api('GET', '/api/collections/users', { token: su })
  const roleField = usersCol.json?.fields?.find((f) => f.name === 'role')
  check(!!roleField, 'users.role exists after up')
  check(roleField?.type === 'select', `users.role is a select (got ${roleField?.type})`)
  check(roleField?.required === true, 'users.role is required')
  check(
    ROLES.every((r) => (roleField?.values ?? []).includes(r)) && (roleField?.values ?? []).length === ROLES.length,
    `users.role values are exactly ${ROLES.join('/')} (got ${(roleField?.values ?? []).join('/')})`,
  )

  const backfilled = await api('GET', `/api/collections/users/records/${user.id}`, { token: su })
  check(backfilled.json?.role === 'team', `the pre-existing user is backfilled to team (got ${backfilled.json?.role})`)

  const invitesCol = await api('GET', '/api/collections/invites', { token: su })
  check(invitesCol.status === 200, `invites collection exists (got ${invitesCol.status})`)
  for (const rule of ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule']) {
    check(invitesCol.json?.[rule] === null, `invites.${rule} is null (superuser/hooks only, got ${JSON.stringify(invitesCol.json?.[rule])})`)
  }
  const fieldNames = (invitesCol.json?.fields ?? []).map((f) => f.name)
  for (const name of ['email', 'role', 'invitedBy', 'user', 'tokenHash', 'expiresAt', 'usedAt']) {
    check(fieldNames.includes(name), `invites.${name} exists`)
  }
  const hashIndexes = (invitesCol.json?.indexes ?? []).join(' ')
  check(/UNIQUE INDEX idx_invites_token_hash ON invites \(tokenHash\)/.test(hashIndexes), 'invites.tokenHash has a unique index')

  // 6.6's pair: the editedAt column on both collections and the comments rule
  // clause that keeps a non-author from writing it.
  const commentsCol = await api('GET', '/api/collections/comments', { token: su })
  const editedAtField = (commentsCol.json?.fields ?? []).find((f) => f.name === 'editedAt')
  check(!!editedAtField, 'comments.editedAt exists after up')
  check(editedAtField?.type === 'date', `comments.editedAt is a date (got ${editedAtField?.type})`)
  const repliesCol = await api('GET', '/api/collections/replies', { token: su })
  check(
    (repliesCol.json?.fields ?? []).some((f) => f.name === 'editedAt'),
    'replies.editedAt exists after up',
  )
  const commentsRule = String(commentsCol.json?.updateRule ?? '')
  check(
    commentsRule.includes('@request.body.editedAt:isset = false'),
    'comments.updateRule refuses editedAt for a non-author after up',
  )
  // The pre-existing row predates the field; adding it must not lose the row.
  const legacyComment = await api('GET', `/api/collections/comments/records/${comment.id}`, { token: su })
  check(legacyComment.status === 200, `the pre-existing comment survives the editedAt up (got ${legacyComment.status})`)

  // C1's rule floor rides on the same batch: `users` must not let an account
  // PATCH its own role/email/verified, and public signup must stay closed.
  const usersRule = String(usersCol.json?.updateRule ?? '')
  for (const field of ['role', 'email', 'verified']) {
    check(
      usersRule.includes(`@request.body.${field}:isset = false`),
      `users.updateRule requires ${field} to be unset for the account itself`,
    )
  }
  check(usersCol.json?.createRule === null, `users.createRule is null after all migrations (got ${JSON.stringify(usersCol.json?.createRule)})`)
  for (const field of ['disabled', 'sessionIssuedAt']) {
    check(
      usersRule.includes(`@request.body.${field}:isset = false`),
      `users.updateRule requires ${field} to be unset for the account itself`,
    )
  }

  // 6.9: the session-lifecycle columns, and the backfill on an existing row.
  const userFields = (usersCol.json?.fields ?? []).map((f) => f.name)
  check(userFields.includes('disabled'), 'users.disabled exists after up')
  check(userFields.includes('sessionIssuedAt'), 'users.sessionIssuedAt exists after up')
  const disabledField = (usersCol.json?.fields ?? []).find((f) => f.name === 'disabled')
  check(disabledField?.type === 'bool', `users.disabled is a bool (got ${disabledField?.type})`)
  check(backfilled.json?.disabled === false, `the pre-existing user is backfilled to enabled (got ${JSON.stringify(backfilled.json?.disabled)})`)

  // 6.9 round-3: `disabled` is a rule clause on the record collections, so a
  // hooks-less deploy refuses a revoked token too.
  const projectsCol = await api('GET', '/api/collections/projects', { token: su })
  check(
    projectsCol.json?.listRule === '',
    `a public (empty) rule stays empty after up (got ${JSON.stringify(projectsCol.json?.listRule)})`,
  )
  for (const [name, col] of [
    ['comments', commentsCol.json],
    ['replies', repliesCol.json],
    ['projects', projectsCol.json],
  ]) {
    for (const ruleName of ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule']) {
      const value = col?.[ruleName]
      if (!value) continue
      check(
        String(value).includes('@request.auth.disabled != true'),
        `${name}.${ruleName} refuses a disabled account after up`,
      )
    }
  }

  // 6.8: the overlay error-beacon collection exists, with the ADR 0008 read
  // rules (owner/team) and a hooks-only create.
  const errorsCol = await api('GET', '/api/collections/overlay_errors', { token: su })
  check(errorsCol.status === 200, `overlay_errors exists after up (got ${errorsCol.status})`)
  const errorFields = (errorsCol.json?.fields ?? []).map((f) => f.name)
  for (const name of ['message', 'stack', 'url', 'ua', 'version', 'count', 'firstSeen', 'lastSeen', 'user']) {
    check(errorFields.includes(name), `overlay_errors.${name} exists after up`)
  }
  // 6.8 review round 1: the dedupe is a unique signature, and the write
  // counter is its own table (both needed by the hook's atomic upserts).
  check(errorFields.includes('signature'), 'overlay_errors.signature exists after up')
  check(
    (errorsCol.json?.indexes ?? []).some((i) =>
      /UNIQUE INDEX idx_overlay_errors_signature ON overlay_errors \(user, signature\)/i.test(String(i)),
    ),
    'overlay_errors has a UNIQUE (user, signature) index after up',
  )
  const writesCol = await api('GET', '/api/collections/overlay_error_writes', { token: su })
  check(writesCol.status === 200, `overlay_error_writes exists after up (got ${writesCol.status})`)
  check(
    (writesCol.json?.indexes ?? []).some((i) =>
      /UNIQUE INDEX idx_overlay_error_writes_bucket/i.test(String(i)),
    ),
    'overlay_error_writes has a unique (user, minute) bucket after up',
  )
  const errorsList = String(errorsCol.json?.listRule ?? '')
  check(errorsList.includes('@request.auth.role = "owner"'), 'overlay_errors.listRule allows the owner')
  check(errorsList.includes('@request.auth.role = "team"'), 'overlay_errors.listRule allows team')
  check(!errorsList.includes('"client"'), 'overlay_errors.listRule keeps clients out')
  check(errorsCol.json?.createRule === null, `overlay_errors.createRule is null (route only, got ${JSON.stringify(errorsCol.json?.createRule)})`)

  // A row in `invites` before the down: reverting a migration has to work on a
  // populated table, not just on an empty one.
  const inviteRow = await api('POST', '/api/collections/invites/records', {
    token: su,
    data: {
      email: `invited-${Date.now()}@c11n.test`,
      role: 'client',
      user: user.id,
      tokenHash: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  })
  check(inviteRow.status === 200, `an invite row can be created before down (got ${inviteRow.status})`)

  // A second user needs the defaulted role: the pre-identity rows are only the
  // migration's own backfill. This assertion is about the schema not blocking
  // an insert via the superuser API once a hook later supplies the value, so it
  // is checked with an explicit role here (the hook path is e2e's job).
  const withRole = await api('POST', '/api/collections/users/records', {
    token: su,
    data: { email: `new-${Date.now()}@c11n.test`, password: PASSWORD, passwordConfirm: PASSWORD, name: 'New', role: 'client' },
  })
  check(withRole.status === 200 && withRole.json?.role === 'client', `a user can be created with an explicit role (got ${withRole.status})`)
  const withoutRole = await api('POST', '/api/collections/users/records', {
    token: su,
    data: { email: `norole-${Date.now()}@c11n.test`, password: PASSWORD, passwordConfirm: PASSWORD, name: 'NoRole' },
  })
  check(withoutRole.status === 400, `a user without a role is rejected by the schema (got ${withoutRole.status})`)

  await stop()

  // ---- 3a. down ONE: 0600 reverts to 0500's exact shape -----------------
  // Reverting only the signature migration must recreate the old lookup index
  // byte-for-byte (the up side dropped it) and remove the field/table. Doing
  // this before the rest of the batch is the only point where `overlay_errors`
  // still exists to be inspected.
  console.log(`\nmigrate down 1 (revert only ${ERROR_SIGNATURE_MIGRATION})`)
  await run(pb, ['migrate', 'down', '1', ...fullDirs], { input: 'y\n' })
  const midDirs = ['--dir', dataDir, '--migrationsDir', midDir, '--hooksDir', hooksDir]
  await start(pb, midDirs)
  su = await superuserToken()

  const midErrors = await api('GET', '/api/collections/overlay_errors', { token: su })
  check(midErrors.status === 200, `overlay_errors survives the 0600 down (got ${midErrors.status})`)
  check(
    !(midErrors.json?.fields ?? []).some((f) => f.name === 'signature'),
    'overlay_errors.signature is gone after the 0600 down',
  )
  const midIndexes = (midErrors.json?.indexes ?? []).map(String)
  const dedupeIndex = midIndexes.find((i) => i.indexOf('idx_overlay_errors_dedupe') !== -1)
  check(
    dedupeIndex === 'CREATE INDEX idx_overlay_errors_dedupe ON overlay_errors (user, message, stack)',
    `0600 down recreates 0500's dedupe index byte-identically (got ${JSON.stringify(dedupeIndex)})`,
  )
  check(
    midIndexes.some((i) => i.indexOf('idx_overlay_errors_signature') !== -1) === false,
    'the unique signature index is gone after the 0600 down',
  )
  check(
    midIndexes.some((i) => i.indexOf('idx_overlay_errors_user_created') !== -1),
    'the rate-limit index from 0500 is untouched by the 0600 down',
  )
  const midWrites = await api('GET', '/api/collections/overlay_error_writes', { token: su })
  check(midWrites.status === 404, `overlay_error_writes is gone after the 0600 down (got ${midWrites.status})`)

  await stop()

  // ---- 3b. down the rest: gone, and the data is not ----------------------
  // The remaining migrations: the identity pair (role + invites, users rule
  // floor), 6.6's editedAt pair (column + comments rule clause) and 6.8's
  // collection. `down N` reverts the last N applied, newest first, which is
  // exactly this batch now that 0600 is already reverted.
  console.log(`\nmigrate down ${UNDER_TEST.length - 1}`)
  await run(pb, ['migrate', 'down', String(UNDER_TEST.length - 1), ...midDirs], { input: 'y\n' })
  // Serve against the PRE-identity migrations dir. `pocketbase serve` applies
  // every pending migration at startup regardless of --automigrate (that flag
  // only controls admin-UI schema snapshotting), so pointing it at fullDir here
  // silently re-applied the migration that was just reverted — the first
  // version of this check "verified" a down that never survived to be observed.
  const afterDownDirs = ['--dir', dataDir, '--migrationsDir', preDir, '--hooksDir', hooksDir]
  await start(pb, afterDownDirs)
  su = await superuserToken()

  const invitesAfter = await api('GET', '/api/collections/invites', { token: su })
  check(invitesAfter.status === 404, `invites is gone after down (got ${invitesAfter.status})`)
  const usersAfter = await api('GET', '/api/collections/users', { token: su })
  check(!(usersAfter.json?.fields ?? []).some((f) => f.name === 'role'), 'users.role is gone after down')
  check(
    !(usersAfter.json?.fields ?? []).some((f) => f.name === 'disabled' || f.name === 'sessionIssuedAt'),
    'users.disabled and users.sessionIssuedAt are gone after down',
  )

  // 6.6's pair is gone too: the date fields dropped, and the comments rule
  // lost only the editedAt clause it added (not the 1766000100 clauses).
  const commentsAfter = await api('GET', '/api/collections/comments', { token: su })
  check(
    !(commentsAfter.json?.fields ?? []).some((f) => f.name === 'editedAt'),
    'comments.editedAt is gone after down',
  )
  const repliesAfter = await api('GET', '/api/collections/replies', { token: su })
  check(
    !(repliesAfter.json?.fields ?? []).some((f) => f.name === 'editedAt'),
    'replies.editedAt is gone after down',
  )
  const commentsRuleAfter = String(commentsAfter.json?.updateRule ?? '')
  check(!commentsRuleAfter.includes('editedAt'), 'the comments rule no longer mentions editedAt after down')
  // ...and the disabled gate is gone from every rule it touched.
  for (const [name, col] of [
    ['comments', commentsAfter.json],
    ['replies', repliesAfter.json],
  ]) {
    for (const ruleName of ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule']) {
      const value = col?.[ruleName]
      if (value === null || value === undefined) continue
      check(
        !String(value).includes('@request.auth.disabled != true'),
        `${name}.${ruleName} lost the disabled clause after down`,
      )
    }
  }
  check(
    commentsRuleAfter.includes('@request.body.seq:isset = false') &&
      commentsRuleAfter.includes('@request.body.anchorMeta:isset = false'),
    `the rest of the 1766000100 comments rule survived the down (got ${JSON.stringify(commentsRuleAfter)})`,
  )
  // 6.9 round-3: every rule is back to exactly the string it had before `up` —
  // no stray parentheses, no leftover clause, and the public rule untouched.
  const projectsAfter = await api('GET', '/api/collections/projects', { token: su })
  for (const [name, col] of [
    ['comments', commentsAfter.json],
    ['replies', repliesAfter.json],
    ['projects', projectsAfter.json],
  ]) {
    for (const ruleName of RULE_NAMES) {
      check(
        (col?.[ruleName] ?? null) === rulesBefore[name][ruleName],
        `${name}.${ruleName} is byte-identical after down (got ${JSON.stringify(col?.[ruleName] ?? null)}, expected ${JSON.stringify(rulesBefore[name][ruleName])})`,
      )
    }
  }
  // 6.8's collection is gone after down.
  const errorsAfter = await api('GET', '/api/collections/overlay_errors', { token: su })
  check(errorsAfter.status === 404, `overlay_errors is gone after down (got ${errorsAfter.status})`)

  // The floor is gone too: back to PocketBase's default, and signup still closed
  // (1764000000 is not part of this batch).
  check(
    String(usersAfter.json?.updateRule ?? '') === 'id = @request.auth.id',
    `users.updateRule is back to the default after down (got ${JSON.stringify(usersAfter.json?.updateRule)})`,
  )
  check(usersAfter.json?.createRule === null, 'users.createRule is still null after down (no public signup)')

  const userAfter = await api('GET', `/api/collections/users/records/${user.id}`, { token: su })
  check(userAfter.status === 200 && userAfter.json?.email === user.email, 'the legacy user row survives down')
  const commentAfter = await api('GET', `/api/collections/comments/records/${comment.id}`, { token: su })
  check(commentAfter.status === 200 && commentAfter.json?.body === 'before the identity migration', 'the legacy comment survives down')
  const replyAfter = await api('GET', `/api/collections/replies/records/${reply.id}`, { token: su })
  check(replyAfter.status === 200 && replyAfter.json?.body === 'legacy reply', 'the legacy reply survives down')

  await stop()

  // ---- 4. up again -------------------------------------------------------
  console.log(`\nmigrate up again (re-apply)`)
  await run(pb, ['migrate', 'up', ...fullDirs])
  await start(pb, fullDirs)
  su = await superuserToken()
  const reUsers = await api('GET', '/api/collections/users', { token: su })
  check((reUsers.json?.fields ?? []).some((f) => f.name === 'role'), 'users.role is back after re-up')
  check(
    ['disabled', 'sessionIssuedAt'].every((name) =>
      (reUsers.json?.fields ?? []).some((f) => f.name === name),
    ),
    'users.disabled and users.sessionIssuedAt are back after re-up',
  )
  const reBackfill = await api('GET', `/api/collections/users/records/${user.id}`, { token: su })
  check(reBackfill.json?.role === 'team', `the backfill is idempotent (got ${reBackfill.json?.role})`)
  const reInvites = await api('GET', '/api/collections/invites', { token: su })
  check(reInvites.status === 200, `invites is back after re-up (got ${reInvites.status})`)
  const reUsersRule = String(reUsers.json?.updateRule ?? '')
  check(
    reUsersRule.includes('@request.body.role:isset = false'),
    `the users rule floor is back after re-up (got ${JSON.stringify(reUsersRule)})`,
  )

  // 6.6's pair is back too.
  const reComments = await api('GET', '/api/collections/comments', { token: su })
  check(
    (reComments.json?.fields ?? []).some((f) => f.name === 'editedAt'),
    'comments.editedAt is back after re-up',
  )
  const reReplies = await api('GET', '/api/collections/replies', { token: su })
  check(
    (reReplies.json?.fields ?? []).some((f) => f.name === 'editedAt'),
    'replies.editedAt is back after re-up',
  )
  check(
    String(reComments.json?.updateRule ?? '').includes('@request.body.editedAt:isset = false'),
    'the comments editedAt clause is back after re-up',
  )
  const reErrors = await api('GET', '/api/collections/overlay_errors', { token: su })
  check(reErrors.status === 200, `overlay_errors is back after re-up (got ${reErrors.status})`)
  check(
    (reErrors.json?.fields ?? []).some((f) => f.name === 'signature'),
    'overlay_errors.signature is back after re-up',
  )
  check(
    (reErrors.json?.indexes ?? []).map(String).some((i) => i.indexOf('idx_overlay_errors_dedupe') !== -1) === false,
    'the 0500 dedupe index is dropped again by 0600 after re-up',
  )
  const reWrites = await api('GET', '/api/collections/overlay_error_writes', { token: su })
  check(reWrites.status === 200, `overlay_error_writes is back after re-up (got ${reWrites.status})`)
  const reProjects = await api('GET', '/api/collections/projects', { token: su })
  check(reProjects.json?.listRule === '', `the public rule is still empty after re-up (got ${JSON.stringify(reProjects.json?.listRule)})`)
  for (const [name, col] of [
    ['comments', reComments.json],
    ['replies', reReplies.json],
    ['projects', reProjects.json],
  ]) {
    for (const ruleName of ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule']) {
      const value = col?.[ruleName]
      if (!value) continue
      check(
        String(value).includes('@request.auth.disabled != true'),
        `${name}.${ruleName} refuses a disabled account after re-up`,
      )
    }
  }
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
console.log('the identity and editedAt migrations apply, revert and re-apply on a DB with data')
