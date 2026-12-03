import { defineConfig, devices } from '@playwright/test'
import { fixtureName } from './fixtures'

/**
 * Full-stack e2e: real PocketBase, the demo app and Caddy, all started from
 * `scripts/stack.sh` (native binaries, no Docker).
 *
 * Three topologies, one suite. C11N_FIXTURE selects the upstream the proxy sits
 * in front of:
 *   vite       demo-vue served by the vite dev server on :15173 (HMR, today's dev)
 *   go         the built demo-vue served by examples/demo-go-server on :15174
 *              (the production topology from ADR 0001)
 *   realworld  the Phase 4 target, mutoe/vue3-realworld-example-app @ the pin,
 *              via its own vite dev on :15175 (ADR 0009). Only
 *              specs/upstream-compat.spec.ts and the fixture-agnostic
 *              specs/mobile.spec.ts (6.7) run; the demo specs assert on
 *              demo-vue's DOM and would fail on their first locator.
 *
 * Selection for the realworld run is a `testMatch`, not a dozen `test.skip`s:
 * the demo specs are not selected at all there. The reverse direction (the
 * compat spec under a demo fixture) is a describe-level skip inside the spec,
 * matching topology.spec.ts's existing pattern.
 *
 * Each run is a separate invocation (`npm run e2e:vite`, `e2e:go`,
 * `e2e:realworld`) because each needs its own fresh stack: globalSetup wipes
 * PocketBase's data and brings the stack up for the fixture in the environment.
 *
 * One shared stack and one worker: PocketBase keeps a single SQLite file and
 * the specs assert on global row sets, so parallel workers would race each
 * other's fixtures.
 */
const fixture = fixtureName()

// testMatch patterns are matched against each spec's ABSOLUTE path and get a
// `**/` prefix when they lack one, so a bare 'upstream-compat.spec.ts' matches
// that file under testDir without repeating './specs/'.
const testMatch = fixture === 'realworld' ? ['upstream-compat.spec.ts', 'mobile.spec.ts'] : ['**/*.spec.ts']

// In external mode the origin is whatever the operator points at (normally a
// port-forward of the cluster's Service). The default is the native stack.
const baseURL = (process.env.C11N_E2E_BASE_URL ?? 'http://127.0.0.1:18080').replace(/\/+$/, '')

export default defineConfig({
  testDir: './specs',
  testMatch,
  globalSetup: './global-setup.ts',
  globalTeardown: './global-teardown.ts',
  // Whole-suite ceiling. `up` alone can take ~20 s on a cold cache (plus the
  // vite build for the go fixture); leave room for the stack to boot plus
  // every spec. The realworld fixture's slowest step is its checkout + frozen
  // install: a cold run (managed clone removed, pnpm store warm) measured
  // ~40 s end to end including all nine specs, so the ceiling stays the same
  // for every fixture rather than being raised for one.
  globalTimeout: 5 * 60_000,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  // Name the run after its fixture: the reporter output of the two runs is
  // otherwise indistinguishable.
  //
  // One project per fixture, except that the pin-placement spec gets its own
  // project with the headless "--hide-scrollbars" default removed. Without a
  // scrollbar there is no gutter, and documentElement.clientWidth equals
  // window.innerWidth — so the very bug 6.2 fixed (a pin clamped to innerWidth
  // is painted under the scrollbar) would be invisible in the test.
  //
  // Every fixture also gets a `-webkit` project: WebKit is the engine the
  // client's phones actually run (6.7) and the one whose stack syntax the
  // beacon had to learn (6.8, `fn@url:line:col`). It runs ONLY the mobile and
  // error-beacon specs — the two that assert on engine behaviour rather than
  // on demo-vue's DOM — with the `devices['iPhone 13']` descriptor. Chromium
  // keeps running both specs as well: Safari-only coverage would leave the
  // Chromium path untested, and vice versa.
  //
  // `browserName` is spelled out instead of trusting the descriptor: only the
  // device's `defaultBrowserType` says WebKit, and a project `use` does not
  // select the browser from it in every Playwright version.
  projects:
    fixture === 'realworld'
      ? [
          { name: fixture },
          {
            name: `${fixture}-webkit`,
            testMatch: ['mobile.spec.ts'],
            use: { ...devices['iPhone 13'], browserName: 'webkit' },
          },
        ]
      : [
          { name: fixture, testIgnore: ['**/pin-placement.spec.ts'] },
          {
            name: `${fixture}-scrollbars`,
            testMatch: ['**/pin-placement.spec.ts'],
            use: { launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } },
          },
          {
            name: `${fixture}-webkit`,
            testMatch: ['**/mobile.spec.ts', '**/errors.spec.ts'],
            use: { ...devices['iPhone 13'], browserName: 'webkit' },
          },
        ],
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL,
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
    // Traces for the realworld fixture are off: this run is a compatibility
    // probe whose every failing check states its own evidence, and the pinned
    // app's artifacts are not this repo's to keep. CI uploads the stack logs
    // for it (task 4.4), never a trace.
    trace: fixture === 'realworld' ? 'off' : 'retain-on-failure',
    viewport: { width: 1280, height: 720 },
  },
})
