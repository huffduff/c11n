import { describe, it, expect } from 'vitest'
import { describeUserAgent, formatAnchorContext } from '../src/lib/context'
import type { AnchorMeta } from '../src/lib/anchor'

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
  const meta = (overrides: Partial<AnchorMeta> = {}): AnchorMeta => ({
    tag: 'h1',
    text: 'title',
    rect: { x: 0, y: 0, width: 10, height: 10 },
    ...overrides,
  })

  it('formats viewport × DPR and the UA summary', () => {
    expect(
      formatAnchorContext(
        meta({ viewport: { width: 1280, height: 720 }, devicePixelRatio: 2, userAgent: CHROME_MAC }),
      ),
    ).toBe('1280×720 @2x · Chrome 131 / macOS')
  })

  it('omits the DPR suffix when it was not captured (or is 1)', () => {
    expect(formatAnchorContext(meta({ viewport: { width: 375, height: 667 } }))).toBe('375×667')
    expect(
      formatAnchorContext(meta({ viewport: { width: 375, height: 667 }, devicePixelRatio: 1 })),
    ).toBe('375×667')
  })

  it('returns an empty string for legacy anchors with no context', () => {
    expect(formatAnchorContext(meta())).toBe('')
    expect(formatAnchorContext(null)).toBe('')
  })

  it('keeps the UA when the viewport is missing', () => {
    expect(formatAnchorContext(meta({ userAgent: CHROME_MAC }))).toBe('Chrome 131 / macOS')
  })
})
