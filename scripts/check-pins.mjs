#!/usr/bin/env node
// scripts/check-pins.mjs — supply-chain pins, checked without a browser.
//
// The e2e stack now runs ONE binary, built from server/, so the pins that
// matter are the ones that binary and its clients share:
//
//   * the PocketBase server version is a Go module version in server/go.mod —
//     the only place it is stated (there is no release zip to download);
//   * the overlay and e2e suites both talk to that server with the same exact
//     JS SDK release, chosen from a server-minor -> SDK-release mapping;
//   * the Go toolchain in .tool-versions is the one go.mod targets, and the
//     node pin is exact (the overlay bundle is built with it).
//
// This used to be a Playwright spec, which booted the whole stack twice (once
// per fixture) to read five files. It is a plain node script now: no browser,
// no stack, no dependencies — it runs in the overlay CI job in milliseconds.
// Image and Dockerfile pins ARE checked here now: packaging (T3) replaced
// deploy/caddy and deploy/pocketbase with one deploy/c11n/Dockerfile, and its
// ARG defaults must equal .tool-versions (see the "one image" section below).
//
// Usage: node scripts/check-pins.mjs [root]
//   root defaults to the repo containing this script. Passing one lets you run
//   the checks against a scratch copy (the negative test: alter a pin there and
//   expect exit 1).
//
// Exit: 0 all pins agree, 1 on any mismatch (each is printed).

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(process.argv[2] ?? path.join(here, '..'))

const failures = []
let checks = 0

/** Assert, collecting failures instead of throwing on the first one. */
function check(ok, what, detail) {
  checks += 1
  if (ok) return
  failures.push(detail ? `${what} (${detail})` : what)
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8')
  } catch (err) {
    failures.push(`cannot read ${rel}: ${err.message}`)
    return ''
  }
}

// ---- server/go.mod --------------------------------------------------------
// The embedded PocketBase version. The module line is the pin; a `replace`
// would make the binary run something other than the version this file reads.
const goMod = read('server/go.mod')
const pbModule = goMod.match(/^\s*(?:require\s+)?github\.com\/pocketbase\/pocketbase\s+v(\d+\.\d+\.\d+)\s*$/m)
const server = pbModule?.[1] ?? ''
check(/^\d+\.\d+\.\d+$/.test(server), `server/go.mod pins an exact pocketbase module version (got '${server}')`)
check(
  !/^replace\s+github\.com\/pocketbase\/pocketbase\b/m.test(goMod),
  'server/go.mod does not replace the pocketbase module',
)

// ---- .tool-versions vs go.mod --------------------------------------------
{
  const toolVersions = read('.tool-versions')
  const golang = toolVersions.match(/^golang (\S+)$/m)?.[1] ?? ''
  const goDirective = goMod.match(/^go (\d+\.\d+(?:\.\d+)?)$/m)?.[1] ?? ''
  const toolchain = goMod.match(/^toolchain go(\S+)$/m)?.[1] ?? ''

  check(/^\d+\.\d+\.\d+$/.test(golang), `.tool-versions pins an exact golang version (got '${golang}')`)
  check(goDirective !== '', 'server/go.mod declares a go directive')
  // A `toolchain go1.27.2` line names the exact toolchain; otherwise the go
  // directive is a language version and the installed patch release must be
  // that minor (go.mod `go 1.27` + .tool-versions `1.27.2`).
  const goMatches = toolchain !== '' ? golang === toolchain : golang === goDirective || golang.startsWith(`${goDirective}.`)
  check(
    goMatches,
    `golang ${golang} matches server/go.mod (${toolchain !== '' ? `toolchain go${toolchain}` : `go ${goDirective}`})`,
  )

  // The overlay bundle baked into the image is built by this node.
  const node = toolVersions.match(/^nodejs (\S+)$/m)?.[1] ?? ''
  check(/^\d+\.\d+\.\d+$/.test(node), `.tool-versions pins an exact nodejs version (got '${node}')`)

  // ---- deploy/c11n/Dockerfile: the one image ------------------------------
  // The image's ARG defaults ARE the pins: a release build passes no build
  // args on purpose, so a drifted default ships a Go/Node the tests never ran.
  // The check lives here (not only in check-image-context.sh) so a pin bump
  // that forgets the Dockerfile fails in the fast job too.
  const dockerfile = read('deploy/c11n/Dockerfile')
  if (dockerfile) {
    const argOf = (name) => dockerfile.match(new RegExp(`^ARG ${name}=([^\\s]+)`, 'm'))?.[1] ?? ''
    check(argOf('NODE_VERSION') === node, `Dockerfile NODE_VERSION=${argOf('NODE_VERSION') || 'unset'} matches .tool-versions nodejs ${node}`)
    check(argOf('GO_VERSION') === golang, `Dockerfile GO_VERSION=${argOf('GO_VERSION') || 'unset'} matches .tool-versions golang ${golang}`)
    // Alpine is re-pointed on every patch release, so the runtime base is a
    // full pin too (no floating 3.20).
    check(/^\d+\.\d+\.\d+$/.test(argOf('ALPINE_VERSION')), `Dockerfile ALPINE_VERSION is an exact patch pin (got '${argOf('ALPINE_VERSION')}')`)
    // The single binary build is CGO-free and trimmed: both are load-bearing
    // (static binary in a minimal runtime image) and both are cheap to assert.
    check(/CGO_ENABLED=0/.test(dockerfile), 'Dockerfile builds with CGO_ENABLED=0 (modernc sqlite, static binary)')
    check(/-trimpath/.test(dockerfile), 'Dockerfile builds with -trimpath')
    // Hooks and the schema are Go, compiled into the binary: nothing to COPY,
    // and no directory flag for the CMD to carry.
    check(!/pb_hooks|pb_migrations|--hooksDir|--migrationsDir/.test(dockerfile),
      'Dockerfile ships no pb_hooks/pb_migrations (hooks and schema are compiled in)')
    check(!fs.existsSync(path.join(root, 'deploy/pocketbase')), 'deploy/pocketbase is gone (hooks and schema live in server/)')
    // No stale packaging: the caddy and pocketbase Dockerfiles are gone, and
    // the one image must not resurrect them by name.
    check(!/c11n-caddy|c11n-pocketbase|deploy\/(caddy|pocketbase)\/Dockerfile/.test(dockerfile),
      'the c11n Dockerfile does not reference the retired caddy/pocketbase images')
    check(!fs.existsSync(path.join(root, 'deploy/caddy/Dockerfile')), 'deploy/caddy/Dockerfile is gone (one image)')
    check(!fs.existsSync(path.join(root, 'deploy/pocketbase/Dockerfile')), 'deploy/pocketbase/Dockerfile is gone (one image)')
  }
}

// ---- packages/overlay/package.json + e2e/package.json ---------------------
{
  let pkg
  try {
    pkg = JSON.parse(read('packages/overlay/package.json'))
  } catch (err) {
    failures.push(`packages/overlay/package.json is not JSON: ${err.message}`)
  }
  if (pkg) {
    const dep = pkg.dependencies?.pocketbase
    // A range ("^0.28.2") is not a pin: `npm ci` would take whatever satisfies it.
    check(/^\d+\.\d+\.\d+$/.test(String(dep)), `overlay SDK is an exact version (got ${dep})`)
    // Server and SDK are versioned together: the SDK CHANGELOG says which
    // server API a release targets (0.27.x added `pb.sql.run` for the 0.39
    // API, 0.28.0 added `pb.logs.truncate` for 0.40). The pairing is EXACT,
    // patch included: "0.28" would let 0.28.0 and 0.28.2 drift, and the SDK's
    // realtime filter semantics are what the overlay depends on.
    const serverMinor = server.split('.').slice(0, 2).join('.')
    const SERVER_TO_SDK_EXACT = {
      '0.39': '0.27.3',
      '0.40': '0.28.2',
    }
    check(
      Object.hasOwn(SERVER_TO_SDK_EXACT, serverMinor),
      `the pinned server minor is one with a known SDK mapping (got ${serverMinor})`,
    )
    check(
      SERVER_TO_SDK_EXACT[serverMinor] === dep,
      `overlay SDK ${dep} is the exact release paired with server ${server} (expected ${SERVER_TO_SDK_EXACT[serverMinor] ?? 'a known mapping'})`,
    )
  }

  // The e2e suite mints tokens and calls PocketBase's API with the SDK too; a
  // different SDK there would exercise a path the overlay never ships.
  let e2e
  try {
    e2e = JSON.parse(read('e2e/package.json'))
  } catch (err) {
    failures.push(`e2e/package.json is not JSON: ${err.message}`)
  }
  if (e2e && pkg) {
    const pin = e2e.devDependencies?.pocketbase
    check(
      pin === pkg.dependencies?.pocketbase,
      `e2e SDK pin ${pin} equals the overlay pin ${pkg.dependencies?.pocketbase}`,
    )
  }
}

if (failures.length > 0) {
  console.error(`check-pins: ${failures.length} of ${checks} checks failed (root: ${root})`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log(`check-pins: ${checks} checks passed (root: ${root})`)
