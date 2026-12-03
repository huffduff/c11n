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
// Image and Dockerfile pin checks are gone from here: the packaging task (T3)
// replaces deploy/caddy and deploy/pocketbase with one c11n image and owns the
// assertions about it.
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
