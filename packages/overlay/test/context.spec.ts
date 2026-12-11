import { describe, it, expect } from 'vitest'
import { describeUserAgent, formatAnchorContext, type CapturedContext } from '../src/lib/context'

const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SAFARI_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1'
const FIREFOX_WIN =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'
const EDGE_WIN =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'
const OPERA_LINUX =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0'
const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'

describe('describeUserAgent (6.4)', () => {
  it('names the browser and OS in a compact line', () => {
    expect(describeUserAgent(CHROME_MAC)).toBe('Chrome 131 / macOS')
    expect(describeUserAgent(SAFARI_IOS)).toBe('Safari 17 / iOS')
    expect(describeUserAgent(FIREFOX_WIN)).toBe('Firefox 133 / Windows')
    expect(describeUserAgent(ANDROID)).toBe('Chrome 131 / Android')
  })

  // Chromium derivatives all claim Chrome; the parse order must prefer the
  // more specific token or Edge is reported as Chrome.
  it('prefers the specific Chromium derivative', () => {
    expect(describeUserAgent(EDGE_WIN)).toBe('Edge 131 / Windows')
    expect(describeUserAgent(OPERA_LINUX)).toBe('Opera 115 / Linux')
  })

  it('degrades to a label rather than throwing on an unknown UA', () => {
    expect(describeUserAgent('curl/8.5.0')).toBe('Unknown browser')
  })
})

describe('formatAnchorContext (6.4)', () => {
  const context = (overrides: Partial<CapturedContext> = {}): CapturedContext => ({
    viewport: { width: 1280, height: 720 },
    devicePixelRatio: 2,
    userAgent: CHROME_MAC,
    ...overrides,
  })

  it('formats viewport × DPR and the UA summary', () => {
    expect(formatAnchorContext(context())).toBe('1280×720 @2x · Chrome 131 / macOS')
    expect(formatAnchorContext(context({ devicePixelRatio: 1.5, userAgent: SAFARI_IOS }))).toBe(
      '1280×720 @1.5x · Safari 17 / iOS',
    )
  })

  it('omits the DPR suffix at 1', () => {
    expect(
      formatAnchorContext(context({ viewport: { width: 375, height: 667 }, devicePixelRatio: 1 })),
    ).toBe('375×667 · Chrome 131 / macOS')
  })
})
