/**
 * Element-picking interaction layer for comment mode.
 *
 * Deliberately thin: all state decisions live in the comments store; this
 * module only owns raw DOM listeners so the logic above it stays testable.
 *
 * Highlight approach (ADR 0004): a hover ring drawn inside the overlay's
 * shadow root by lib/highlight. The reviewed element is read, never written —
 * no inline outline, no class. The crosshair cursor does go on
 * document.body's inline style: it is the page's cursor, not the reviewed
 * element, and it is restored on exit. That is a known exception to ADR 0004,
 * accepted only until task 6.3 replaces pick mode's document-level listeners
 * with a full-page capture layer that owns the cursor.
 */
import { createHighlightBox } from './highlight'

const HOST_ID = 'c11n-root'

const HIGHLIGHT_COLOR = '#4f6df5'

// The most recently picked element, for Composer positioning. Element refs
// don't belong in Pinia state (non-serializable, devtools noise); a
// module-level slot is the simplest correct home for this single value.
let lastPicked: Element | null = null

export function getLastPickedElement(): Element | null {
  return lastPicked
}

export function setLastPickedElement(el: Element | null): void {
  lastPicked = el
}

/** True when the event originated inside the overlay's own host element. */
function insideHost(e: Event): boolean {
  if (typeof e.composedPath === 'function') {
    for (const t of e.composedPath()) {
      if (t instanceof Element && t.id === HOST_ID) return true
    }
    return false
  }
  // Fallback for environments without composedPath.
  const target = e.target
  return target instanceof Element && target.closest(`#${HOST_ID}`) !== null
}

/**
 * Start element picking: capture-phase listeners on `document` so the
 * reviewed SPA never sees the click (no accidental navigation). Clicks whose
 * composedPath includes the #c11n-root host are ignored — overlay UI stays
 * fully interactive while picking.
 *
 * Returns a cleanup function that removes all listeners, the highlight ring
 * and the cursor override.
 */
export function startPicking(onPick: (el: Element) => void): () => void {
  const prevCursor = document.body.style.cursor
  document.body.style.cursor = 'crosshair'

  const highlight = createHighlightBox()
  let highlighted: Element | null = null

  const clearHighlight = () => {
    highlighted = null
    highlight.hide()
  }

  const onClick = (e: MouseEvent) => {
    if (insideHost(e)) return
    e.preventDefault()
    e.stopPropagation()
    const el = e.target
    if (!(el instanceof Element)) return
    clearHighlight()
    lastPicked = el
    onPick(el)
  }

  const onMouseOver = (e: MouseEvent) => {
    if (insideHost(e)) return
    const el = e.target
    if (!(el instanceof Element)) return
    highlighted = el
    highlight.show(el, { color: HIGHLIGHT_COLOR, width: 2, pad: 1 })
  }

  const onMouseOut = (e: MouseEvent) => {
    // Moving between descendants fires mouseout on the ancestor too: only the
    // element we are tracking ends the highlight.
    if (e.target === highlighted) clearHighlight()
  }

  document.addEventListener('click', onClick, true)
  document.addEventListener('mouseover', onMouseOver, true)
  document.addEventListener('mouseout', onMouseOut, true)

  return () => {
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('mouseover', onMouseOver, true)
    document.removeEventListener('mouseout', onMouseOut, true)
    clearHighlight()
    highlight.destroy()
    document.body.style.cursor = prevCursor
  }
}
