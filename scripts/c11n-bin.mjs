/**
 * Shared plumbing for the check:* scripts that boot a scratch PocketBase.
 *
 * Since the single-binary task the server they boot is `c11n`, the same binary
 * the e2e stack runs. The checks only need the raw PocketBase mux, so they:
 *
 *   - listen for PocketBase on the admin address (`C11N_ADMIN_ADDR`), which is
 *     the port they already used;
 *   - let `serve --http` pick a throwaway public port (`127.0.0.1:0`) that
 *     nothing in these scripts calls;
 *   - point the upstream at a port that is never contacted (`serve` only
 *     validates the URL).
 *
 * `superuser` and `migrate` invocations need no environment at all: only
 * `serve` validates it.
 */
import fs from 'node:fs'
import path from 'node:path'

/** $C11N_BIN, else <repo>/.tools/c11n; throws with the fix when absent. */
export function c11nBin(repoRoot) {
  const bin = process.env.C11N_BIN || path.join(repoRoot, '.tools', 'c11n')
  if (!fs.existsSync(bin)) {
    throw new Error(`c11n not found at ${bin}; run scripts/fetch-tools.sh or set C11N_BIN`)
  }
  return bin
}

/**
 * Arguments for `c11n serve`: the throwaway public listener plus whatever
 * `--dir/--migrationsDir/--hooksDir` the caller passes.
 */
export function c11nServeArgs(dirs = []) {
  return ['serve', '--http=127.0.0.1:0', ...dirs]
}

/**
 * Environment for `c11n serve`. `extra` is the caller's environment (defaults
 * to process.env); the c11n keys are set AFTER it so a caller testing some
 * other knob cannot accidentally unset the ones serve requires.
 */
export function c11nServeEnv(repoRoot, adminPort, extra = process.env) {
  // The checks never fetch the overlay, but `serve` requires the directory to
  // exist. Use an empty scratch dir rather than packages/overlay/dist: CI runs
  // these checks before the overlay is built, and they must not depend on it.
  const overlayDir = path.join(repoRoot, '.stack', 'check-overlay')
  fs.mkdirSync(overlayDir, { recursive: true })
  return {
    ...extra,
    C11N_ADMIN_ADDR: `127.0.0.1:${adminPort}`,
    C11N_UPSTREAM: 'http://127.0.0.1:9',
    C11N_UPSTREAM_TLS: 'verify',
    C11N_OVERLAY_DIR: overlayDir,
    C11N_SIGNIN_DIR: path.join(repoRoot, 'packages', 'signin'),
  }
}
