import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The renewal window in pb_hooks/lib/c11n.js.
 *
 * That file is PocketBase JSVM code (CommonJS, `$security`, `Cookie`), so it is
 * loaded the way the runtime would see it — source in, `module.exports` out —
 * with a `$security` that decodes a token's payload. No PocketBase process:
 * this is arithmetic on `exp`, and the cases that matter are the ones a live
 * boot cannot fake (a one-day TTL, a raised TTL).
 */
const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '../../../deploy/pocketbase/pb_hooks/lib/c11n.js'), 'utf8')

type HookLib = {
  sessionNeedsRenewal: (token: string, ttlDays: number) => boolean
  renewalAfterSeconds: (ttlDays: number) => number
}

function loadLib(): HookLib {
  const module = { exports: {} as Record<string, unknown> }
  const security = {
    parseUnverifiedJWT: (token: string) =>
      JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>,
  }
  const os = { getenv: () => '' }
  class Cookie {}
  const factory = new Function(
    'module',
    '$security',
    '$os',
    'Cookie',
    `${source}\n;return module.exports`,
  ) as (
    m: { exports: Record<string, unknown> },
    s: { parseUnverifiedJWT: (token: string) => unknown },
    o: { getenv: (name: string) => string },
    c: unknown,
  ) => HookLib
  return factory(module, security, os, Cookie)
}

const lib = loadLib()
const nowSeconds = () => Math.floor(Date.now() / 1000)

/** A token minted `ageSeconds` ago with a lifetime of `ttlDays`. */
function tokenAged(ageSeconds: number, ttlDays: number): string {
  const exp = nowSeconds() - ageSeconds + ttlDays * 86400
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url')
  return `header.${payload}.signature`
}

describe('session renewal window', () => {
  it('keeps a day for the year-long default', () => {
    expect(lib.renewalAfterSeconds(365)).toBe(86400)
    expect(lib.renewalAfterSeconds(2)).toBe(86400)
    expect(lib.sessionNeedsRenewal(tokenAged(3600, 365), 365)).toBe(false)
    expect(lib.sessionNeedsRenewal(tokenAged(25 * 3600, 365), 365)).toBe(true)
  })

  it('renews at half the lifetime when the TTL is one day', () => {
    expect(lib.renewalAfterSeconds(1)).toBe(43200)
    // A one-day token would never renew under a flat 24 h window: its age only
    // reaches 24 h as it expires. Half the TTL is the fix.
    expect(lib.sessionNeedsRenewal(tokenAged(0, 1), 1)).toBe(false)
    expect(lib.sessionNeedsRenewal(tokenAged(11 * 3600, 1), 1)).toBe(false)
    expect(lib.sessionNeedsRenewal(tokenAged(13 * 3600, 1), 1)).toBe(true)
    expect(lib.sessionNeedsRenewal(tokenAged(24 * 3600, 1), 1)).toBe(true)
  })

  it('renews immediately when the TTL was raised (harmless, documented)', () => {
    // Minted under a 1-day TTL; now the deployment says 365. `exp - 365d` puts
    // the estimated issue far in the past, so the next request renews onto the
    // new lifetime. The old token is still valid until its own exp, so this
    // costs one extra cookie, never a session.
    expect(lib.sessionNeedsRenewal(tokenAged(60, 1), 365)).toBe(true)
  })

  it('never renews a token it cannot read', () => {
    expect(lib.sessionNeedsRenewal('not-a-jwt', 365)).toBe(false)
    expect(lib.sessionNeedsRenewal('a.b.c', 365)).toBe(false)
  })
})
