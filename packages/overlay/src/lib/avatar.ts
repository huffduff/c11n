/**
 * Initials avatars (no images: no third-party request leaves the reviewed
 * page, and no email hash is ever sent anywhere).
 */

/**
 * Colours with white text at >= 4.5:1 contrast, distinct enough side by side
 * in an overlapping stack.
 */
export const AVATAR_COLORS = [
  '#4f46e5',
  '#0f766e',
  '#b45309',
  '#be123c',
  '#7c3aed',
  '#15803d',
  '#1d4ed8',
  '#a21caf',
  '#c2410c',
  '#0e7490',
] as const

/** Up to two letters: first and last word of the name, else the email's local part. */
export function initials(name: string, email = ''): string {
  const source = name.trim() || email.split('@')[0].trim()
  const words = source.split(/[\s._-]+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = firstGrapheme(words[0])
  const last = words.length > 1 ? firstGrapheme(words[words.length - 1]) : ''
  return (first + last).toLocaleUpperCase()
}

/** Stable colour for a user id: the same person is the same colour everywhere. */
export function avatarColor(id: string): string {
  // FNV-1a: small, fast, and spreads short ids well.
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return AVATAR_COLORS[(hash >>> 0) % AVATAR_COLORS.length]
}

/** The first user-perceived character, so an emoji or accented letter stays whole. */
function firstGrapheme(word: string): string {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segment = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(word)
    for (const { segment: s } of segment) return s
  }
  return Array.from(word)[0] ?? ''
}
