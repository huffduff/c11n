import type { AnchorMeta } from '../src/lib/anchor'

/**
 * A complete AnchorMeta, as createAnchor captures it (the server refuses a
 * comment with less). Tests override what they are about.
 */
export function anchorMeta(overrides: Partial<AnchorMeta> = {}): AnchorMeta {
  return {
    tag: 'div',
    text: '',
    rect: { x: 0, y: 0, width: 10, height: 10 },
    viewport: { width: 1280, height: 720 },
    devicePixelRatio: 1,
    userAgent: 'vitest',
    ...overrides,
  }
}
