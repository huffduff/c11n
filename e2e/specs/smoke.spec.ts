import { expect, test } from '@playwright/test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { EXTERNAL, createUser, sessionCookie, signInAs } from '../fixtures'

const repoRoot = path.resolve(__dirname, '../..')
const overlayTag = '/__c11n/overlay.js'

/** Same resolution order as scripts/tools-lib.sh: $C11N_BIN, else .tools/c11n. */
function c11nBin(): string {
  const bin = process.env.C11N_BIN ?? path.join(repoRoot, '.tools', 'c11n')
  if (!fs.existsSync(bin)) {
    throw new Error(`c11n not found at ${bin}; set C11N_BIN or run scripts/fetch-tools.sh`)
  }
  return bin
}

test.describe('proxy contract', () => {
  test('injects the overlay into HTML only', async ({ request }) => {
    // Everything but the sign-in surface is gated (3.8), so even this proxy
    // contract needs a session.
    const cookie = await sessionCookie((await createUser()).email)
    const html = await request.get('/', { headers: { accept: 'text/html', cookie } })
    expect(html.status()).toBe(200)
    const body = await html.text()
    expect(body).toContain(overlayTag)
    // A gated page must not be replayable from cache once the session ends
    // (regression: the go fixture's HTML came back from heuristic caching
    // after logout and skipped the gate).
    expect(html.headers()['cache-control']).toContain('no-store')

    // A JS module the site itself loads: the proxy must not rewrite non-HTML
    // bodies, even when the client sends the catch-all Accept header. Derived
    // from the served HTML so the spec is topology-agnostic — /src/main.js on
    // the vite dev server, /assets/index-<hash>.js on the Go production build.
    const asset = [...body.matchAll(/<script[^>]+src="([^"]+)"/g)]
      .map((m) => m[1])
      .find((src) => !src.includes('/__c11n/'))
    expect(asset, 'the served HTML should reference an app script').toBeTruthy()

    const js = await request.get(asset!, { headers: { accept: '*/*', cookie } })
    expect(js.status()).toBe(200)
    expect(js.headers()['content-type']).toContain('javascript')
    expect(await js.text()).not.toContain(overlayTag)

    // JSON from the proxied PocketBase, same-origin under /__c11n/pb.
    const health = await request.get('/__c11n/pb/api/health', {
      headers: { accept: '*/*', cookie },
    })
    expect(health.status()).toBe(200)
    expect(await health.text()).not.toContain(overlayTag)
  })

  test('proxies PocketBase health same-origin', async ({ request, baseURL }) => {
    const cookie = await sessionCookie((await createUser()).email)
    const res = await request.get('/__c11n/pb/api/health', { headers: { cookie } })
    expect(res.status()).toBe(200)
    expect(res.url().startsWith(baseURL!)).toBe(true)
    const body = (await res.json()) as { code?: number; message?: string }
    expect(body.code).toBe(200)
  })

  test('mounts the overlay in an open shadow root', async ({ page }) => {
    // Signed in by magic link: the overlay only mounts its toolbar for a real
    // session, since there is no in-overlay sign-in any more (3.9).
    await signInAs(page)
    await expect(page.locator('#c11n-root')).toBeAttached()
    await expect(page.locator('.c11n-toolbar')).toBeVisible()
    const mode = await page.evaluate(
      () => document.getElementById('c11n-root')?.shadowRoot?.mode ?? null,
    )
    expect(mode).toBe('open')
  })
})

/**
 * The binary validates its environment at start-up and exits nonzero before a
 * listener is bound. Each case below is a documented refusal: the contract is
 * the exit status AND a message naming the knob, because an operator's first
 * contact with a misconfiguration is this stderr.
 */
test.describe('c11n env validation', () => {
  // A local-stack check: the cluster runs the same binary from an image, but
  // the binary is not available (and not needed) in an external run.
  test.skip(EXTERNAL, 'needs the native c11n binary; not part of an external run')

  /** A free 127.0.0.1 port, closed again before the child binds it. */
  function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer()
      srv.unref()
      srv.on('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address() as net.AddressInfo
        srv.close(() => resolve(port))
      })
    })
  }

  async function scratchDirs(): Promise<{ root: string; args: string[] }> {
    const root = fs.mkdtempSync(path.join(repoRoot, '.stack', 'c11n-env-'))
    const data = path.join(root, 'pb_data')
    const migrations = path.join(root, 'pb_migrations')
    const hooks = path.join(root, 'pb_hooks')
    for (const dir of [data, migrations, hooks]) fs.mkdirSync(dir, { recursive: true })
    return {
      root,
      args: ['--dir', data, '--migrationsDir', migrations, '--hooksDir', hooks],
    }
  }

  /** Valid defaults for every knob except the one under test. */
  function baseEnv(adminPort: number, extra: Record<string, string | undefined> = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      C11N_UPSTREAM: 'http://127.0.0.1:9',
      C11N_UPSTREAM_TLS: 'verify',
      C11N_ADMIN_ADDR: `127.0.0.1:${adminPort}`,
      C11N_OVERLAY_DIR: path.join(repoRoot, 'packages', 'overlay', 'dist'),
      C11N_SIGNIN_DIR: path.join(repoRoot, 'packages', 'signin'),
    }
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
    return env
  }

  async function expectRefusal(extra: Record<string, string | undefined>, message: string) {
    const { root, args } = await scratchDirs()
    const publicPort = await freePort()
    try {
      let stderr = ''
      let failed = false
      try {
        execFileSync(c11nBin(), ['serve', '--http', `127.0.0.1:${publicPort}`, ...args], {
          cwd: repoRoot,
          stdio: 'pipe',
          timeout: 30_000,
          env: baseEnv(0, extra),
        })
      } catch (err) {
        failed = true
        const e = err as { stderr?: Buffer | string; stdout?: Buffer | string }
        stderr = `${e.stderr ?? ''}${e.stdout ?? ''}`
      }
      expect(failed, `serve should refuse ${JSON.stringify(extra)}`).toBe(true)
      expect(stderr, `refusal for ${JSON.stringify(extra)}`).toContain(message)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  test('refuses a missing C11N_UPSTREAM', async () => {
    await expectRefusal({ C11N_UPSTREAM: undefined }, 'C11N_UPSTREAM is required')
  })

  test('refuses a relative or non-http(s) upstream', async () => {
    await expectRefusal({ C11N_UPSTREAM: 'demo:5173' }, 'absolute http or https')
    await expectRefusal({ C11N_UPSTREAM: 'ftp://demo' }, 'absolute http or https')
  })

  test('rejects tls skip-verify for a plain-http upstream', async () => {
    // B1 regression: insecure mode must never leak onto the http:// default
    // path — accepting it would silently mean "no TLS at all".
    await expectRefusal({ C11N_UPSTREAM: 'http://x:1', C11N_UPSTREAM_TLS: 'insecure' }, 'requires an https upstream')
  })

  test('rejects an unknown TLS mode', async () => {
    await expectRefusal({ C11N_UPSTREAM_TLS: 'nope' }, 'C11N_UPSTREAM_TLS must be')
  })

  test('rejects a missing overlay or sign-in dir', async () => {
    await expectRefusal({ C11N_OVERLAY_DIR: path.join(repoRoot, '.stack', 'no-such-overlay') }, 'C11N_OVERLAY_DIR')
    await expectRefusal({ C11N_SIGNIN_DIR: path.join(repoRoot, '.stack', 'no-such-signin') }, 'C11N_SIGNIN_DIR')
  })

  test('rejects a public listener that is also the admin address', async () => {
    const port = await freePort()
    const { root, args } = await scratchDirs()
    try {
      let stderr = ''
      try {
        execFileSync(c11nBin(), ['serve', '--http', `127.0.0.1:${port}`, ...args], {
          cwd: repoRoot,
          stdio: 'pipe',
          timeout: 30_000,
          env: baseEnv(port),
        })
      } catch (err) {
        const e = err as { stderr?: Buffer | string; stdout?: Buffer | string }
        stderr = `${e.stderr ?? ''}${e.stdout ?? ''}`
      }
      expect(stderr).toContain('same listener')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('starts with a valid environment', async () => {
    const { root, args } = await scratchDirs()
    const adminPort = await freePort()
    const publicPort = await freePort()
    let child: ChildProcess | null = null
    try {
      child = spawn(c11nBin(), ['serve', '--http', `127.0.0.1:${publicPort}`, ...args], {
        cwd: repoRoot,
        stdio: 'ignore',
        env: baseEnv(adminPort),
      })
      const deadline = Date.now() + 30_000
      let healthy = false
      while (Date.now() < deadline) {
        if (child.exitCode !== null) break
        try {
          const res = await fetch(`http://127.0.0.1:${adminPort}/api/health`, {
            signal: AbortSignal.timeout(1000),
          })
          if (res.ok) {
            healthy = true
            break
          }
        } catch {
          // not listening yet
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      expect(healthy, 'c11n serve should answer /api/health on the admin address').toBe(true)
      // Both listeners exist: the public one answers the sign-in page (the one
      // ungated route), which also proves --http bound where it was asked to.
      const signin = await fetch(`http://127.0.0.1:${publicPort}/__c11n/auth/`)
      expect(signin.status).toBe(200)
    } finally {
      child?.kill('SIGTERM')
      if (child && child.exitCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child?.kill('SIGKILL')
            resolve()
          }, 5000)
          child!.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
