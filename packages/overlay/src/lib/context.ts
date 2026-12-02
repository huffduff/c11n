import { paintableViewport } from './pins'
import type { AnchorMeta } from './anchor'

/**
 * Reviewer context captured with a comment (6.4).
 *
 * A bug report without "what were you looking at" is half a report: the
 * viewport decides what wraps, DPR decides what looks crisp, and the UA
 * decides which engine the reviewer actually saw. All three are read at
 * ANCHOR time (createAnchor), stored in `anchorMeta` beside the rect, and
 * never refreshed — the point is the state when the comment was written, not
 * the state when someone opens it.
 *
 * `path` (the URL key) and `created` already live on the comment record, so
 * they are not duplicated here. A screenshot stays deferred (ADR 0004).
 */
export interface CapturedContext {
  viewport: { width: number; height: number }
  devicePixelRatio: number
  userAgent: string
}

export function captureContext(doc: Document = document, win: Window = window): CapturedContext {
  return {
    // The paintable viewport, not innerWidth: the latter includes the
    // scrollbar gutter, and the pin placement math already agrees on this.
    viewport: paintableViewport(doc),
    devicePixelRatio: win.devicePixelRatio || 1,
    userAgent: win.navigator.userAgent,
  }
}

/**
 * Minimal UA parsing for the compact context line. Deliberately not a library:
 * the line is a hint that saves a round-trip question, and the raw UA is in
 * the title tooltip for anyone who needs the truth. Order matters — Edge and
 * Opera both claim to be Chrome, Chrome claims to be Safari.
 */
export function describeUserAgent(ua: string): string {
  const browser = (() => {
    const edge = /Edg\/(\d+)/.exec(ua)
    if (edge) return `Edge ${edge[1]}`
    const opera = /OPR\/(\d+)/.exec(ua)
    if (opera) return `Opera ${opera[1]}`
    const chrome = /Chrome\/(\d+)/.exec(ua)
    if (chrome) return `Chrome ${chrome[1]}`
    const firefox = /Firefox\/(\d+)/.exec(ua)
    if (firefox) return `Firefox ${firefox[1]}`
    const safari = /Version\/(\d+)[.\d]*.*Safari\//.exec(ua)
    if (safari) return `Safari ${safari[1]}`
    return 'Unknown browser'
  })()

  const os = (() => {
    if (/iPhone|iPad|iPod/.test(ua)) return 'iOS'
    if (/Android/.test(ua)) return 'Android'
    if (/Mac OS X|Macintosh/.test(ua)) return 'macOS'
    if (/Windows/.test(ua)) return 'Windows'
    if (/Linux/.test(ua)) return 'Linux'
    return ''
  })()

  return os ? `${browser} / ${os}` : browser
}

/**
 * The popover's one-line context: `1280×720 @2x · Chrome 131 / macOS`.
 * Returns '' for a legacy anchor that captured nothing, so the caller can
 * hide the line entirely rather than render an empty row.
 */
export function formatAnchorContext(meta: AnchorMeta | null | undefined): string {
  if (!meta) return ''
  const parts: string[] = []
  const vp = meta.viewport
  if (vp && vp.width > 0 && vp.height > 0) {
    const dpr = meta.devicePixelRatio
    parts.push(`${vp.width}×${vp.height}${dpr && dpr !== 1 ? ` @${dpr}x` : ''}`)
  }
  if (meta.userAgent) parts.push(describeUserAgent(meta.userAgent))
  return parts.join(' · ')
}
