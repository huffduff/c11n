import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DOCK,
  DOCK_STORAGE_KEY,
  DOCKS,
  effectiveDock,
  loadDock,
  nearestDock,
  parseDock,
  saveDock,
  stepDock,
} from '../src/lib/dock'
import { avatarColor, AVATAR_COLORS, initials } from '../src/lib/avatar'

describe('toolbar docks', () => {
  const viewport = { width: 1200, height: 800 }

  it('snaps to the nearest of six docks by the bar centre', () => {
    expect(nearestDock({ x: 100, y: 100 }, viewport, false)).toBe('top-left')
    expect(nearestDock({ x: 600, y: 100 }, viewport, false)).toBe('top-center')
    expect(nearestDock({ x: 1100, y: 399 }, viewport, false)).toBe('top-right')
    expect(nearestDock({ x: 100, y: 401 }, viewport, false)).toBe('bottom-left')
    expect(nearestDock({ x: 600, y: 700 }, viewport, false)).toBe('bottom-center')
    expect(nearestDock({ x: 1199, y: 799 }, viewport, false)).toBe('bottom-right')
  })

  it('a phone only chooses top or bottom', () => {
    expect(nearestDock({ x: 10, y: 100 }, { width: 375, height: 800 }, true)).toBe('top-center')
    expect(nearestDock({ x: 360, y: 700 }, { width: 375, height: 800 }, true)).toBe('bottom-center')
    // A saved corner shows centred on a phone without being overwritten.
    expect(effectiveDock('top-left', true)).toBe('top-center')
    expect(effectiveDock('bottom-right', true)).toBe('bottom-center')
    expect(effectiveDock('top-left', false)).toBe('top-left')
  })

  it('arrow keys step across and between edges, stopping at the ends', () => {
    expect(stepDock('bottom-right', 'ArrowLeft', false)).toBe('bottom-center')
    expect(stepDock('bottom-left', 'ArrowLeft', false)).toBeNull()
    expect(stepDock('bottom-center', 'ArrowUp', false)).toBe('top-center')
    expect(stepDock('top-center', 'ArrowUp', false)).toBeNull()
    expect(stepDock('top-left', 'ArrowDown', false)).toBe('bottom-left')
    expect(stepDock('top-center', 'ArrowRight', true)).toBeNull()
    expect(stepDock('top-center', 'Enter', false)).toBeNull()
  })

  it('parses only the six names; anything else is the default', () => {
    for (const dock of DOCKS) expect(parseDock(dock)).toBe(dock)
    expect(DEFAULT_DOCK).toBe('bottom-right')
    expect(parseDock('middle')).toBe(DEFAULT_DOCK)
    expect(parseDock(null)).toBe(DEFAULT_DOCK)
    expect(parseDock(42)).toBe(DEFAULT_DOCK)
  })

  it('remembers the dock under its own key', () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    }
    expect(loadDock(storage)).toBe(DEFAULT_DOCK)
    saveDock('top-left', storage)
    expect(store.get(DOCK_STORAGE_KEY)).toBe('top-left')
    expect(loadDock(storage)).toBe('top-left')
    store.set(DOCK_STORAGE_KEY, 'corrupt')
    expect(loadDock(storage)).toBe(DEFAULT_DOCK)
  })

  it('blocked storage is "not remembered", never an error', () => {
    const throwing = {
      getItem: vi.fn(() => {
        throw new DOMException('denied', 'SecurityError')
      }),
      setItem: vi.fn(() => {
        throw new DOMException('full', 'QuotaExceededError')
      }),
    }
    expect(loadDock(throwing)).toBe(DEFAULT_DOCK)
    expect(() => saveDock('top-left', throwing)).not.toThrow()
    expect(loadDock(null)).toBe(DEFAULT_DOCK)
  })
})

describe('avatars', () => {
  it('takes the first and last word of the name', () => {
    expect(initials('Ana Lima')).toBe('AL')
    expect(initials('ana maria lima')).toBe('AL')
    expect(initials('Tom')).toBe('T')
  })

  it('falls back to the email local part, then ?', () => {
    expect(initials('', 'jane.doe@example.com')).toBe('JD')
    expect(initials('  ', '')).toBe('?')
  })

  it('keeps a whole grapheme', () => {
    expect(initials('Élodie Ünal')).toBe('ÉÜ')
    expect(initials('👩🏽‍💻 Dev')).toBe('👩🏽‍💻D')
  })

  it('is one stable colour per id, from the palette', () => {
    expect(avatarColor('u1')).toBe(avatarColor('u1'))
    expect(AVATAR_COLORS).toContain(avatarColor('anything'))
    const spread = new Set(Array.from({ length: 50 }, (_, i) => avatarColor(`user${i}`)))
    expect(spread.size).toBeGreaterThan(5)
  })
})
