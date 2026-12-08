/**
 * Where the toolbar sits: one of six docks, chosen by dragging its handle and
 * remembered per browser.
 *
 * Phones (lib/layout.ts MOBILE_BREAKPOINT) keep the full-width bar, so only
 * the edge counts there: a saved `top-left` shows as `top-center` without
 * overwriting the desktop choice.
 *
 * Storage is the REVIEWED SITE's localStorage (the overlay runs on that
 * origin; ADR 0004 allows this one namespaced, non-sensitive key). Every
 * access is guarded: storage throws in sandboxed frames, in some private
 * modes, and when the user blocks it. Failing means "not remembered".
 */

export type DockEdge = 'top' | 'bottom'
export type DockAlign = 'left' | 'center' | 'right'
export type Dock = `${DockEdge}-${DockAlign}`

export const DOCKS: readonly Dock[] = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
]

export const DEFAULT_DOCK: Dock = 'bottom-right'

export const DOCK_STORAGE_KEY = 'c11n:toolbar-dock'

export function parseDock(value: unknown): Dock {
  return typeof value === 'string' && (DOCKS as readonly string[]).includes(value)
    ? (value as Dock)
    : DEFAULT_DOCK
}

export function dockEdge(dock: Dock): DockEdge {
  return dock.startsWith('top') ? 'top' : 'bottom'
}

export function dockAlign(dock: Dock): DockAlign {
  return dock.slice(dock.indexOf('-') + 1) as DockAlign
}

/** What is painted: on a phone only the edge of the saved dock applies. */
export function effectiveDock(dock: Dock, mobile: boolean): Dock {
  return mobile ? `${dockEdge(dock)}-center` : dock
}

/**
 * The dock a released drag snaps to: the viewport split into thirds across
 * and halves down, by the bar's centre. On a phone only the half counts.
 */
export function nearestDock(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
  mobile: boolean,
): Dock {
  const edge: DockEdge = point.y < viewport.height / 2 ? 'top' : 'bottom'
  if (mobile) return `${edge}-center`
  const third = viewport.width / 3
  const align: DockAlign = point.x < third ? 'left' : point.x < 2 * third ? 'center' : 'right'
  return `${edge}-${align}`
}

/**
 * Arrow-key move from a dock: left/right steps across (stopping at the ends),
 * up/down switches edge. Null for any other key, or a move that goes nowhere.
 */
export function stepDock(dock: Dock, key: string, mobile: boolean): Dock | null {
  const edge = dockEdge(dock)
  const align = dockAlign(dock)
  const aligns: DockAlign[] = ['left', 'center', 'right']
  let next: Dock | null = null
  if (key === 'ArrowUp' && edge === 'bottom') next = `top-${align}`
  else if (key === 'ArrowDown' && edge === 'top') next = `bottom-${align}`
  else if (!mobile && (key === 'ArrowLeft' || key === 'ArrowRight')) {
    const i = aligns.indexOf(align) + (key === 'ArrowLeft' ? -1 : 1)
    if (i >= 0 && i < aligns.length) next = `${edge}-${aligns[i]}`
  }
  return next
}

/** Minimal Storage surface, so tests can pass a throwing fake. */
export type DockStorage = Pick<Storage, 'getItem' | 'setItem'>

function defaultStorage(): DockStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null // the getter itself throws when storage is blocked
  }
}

export function loadDock(storage: DockStorage | null = defaultStorage()): Dock {
  try {
    return parseDock(storage?.getItem(DOCK_STORAGE_KEY))
  } catch {
    return DEFAULT_DOCK
  }
}

export function saveDock(dock: Dock, storage: DockStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(DOCK_STORAGE_KEY, dock)
  } catch {
    // Quota, private mode, blocked storage: the dock just isn't remembered.
  }
}
