/**
 * Highlight ring drawn INSIDE the overlay's shadow root.
 *
 * ADR 0004: the reviewed DOM is never mutated. The v1 picker highlighted by
 * writing an inline `outline` on the hovered element (and the sidebar's flash
 * did the same), which both changed the customer's element and could leave a
 * style behind on a crash. This module replaces that with one absolutely
 * positioned, pointer-events:none box that tracks the target's
 * getBoundingClientRect() — scroll and resize included, coalesced per animation
 * frame — and is hidden on leave/end.
 *
 * The box is DOM, not a Vue component, so the picker (a plain module with raw
 * listeners, testable without a component) and the sidebar share one
 * implementation. Each caller owns a box; two boxes never fight over one
 * element.
 */

/** The subset of DOMRect the placement math needs (keeps it testable). */
export interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

export interface HighlightRect {
  left: number
  top: number
  width: number
  height: number
}

export interface HighlightOptions {
  color: string
  /** Ring thickness in CSS px. */
  width?: number
  /** How far outside the target's rect the ring is drawn, in CSS px. */
  pad?: number
}

export interface HighlightBox {
  /** DOM node of the ring (already inside the overlay root, hidden). */
  readonly element: HTMLElement
  /** Track `el` and make the ring visible. Calling again retargets it. */
  show: (el: Element, options: HighlightOptions) => void
  /** Hide the ring and stop tracking. Idempotent. */
  hide: () => void
  /** hide() + remove the node from the DOM (on unmount / pick-mode exit). */
  destroy: () => void
}

export const HIGHLIGHT_CLASS = 'c11n-highlight'

/**
 * Where overlay-owned DOM belongs. The host is created and its shadow root
 * attached before the app mounts (main.ts), so this resolves to the shadow root
 * in production. jsdom unit tests mount without a host; document.body keeps the
 * box inside the same document the assertions read.
 */
export function overlayRoot(): ParentNode {
  const host = document.getElementById('c11n-root')
  return host?.shadowRoot ?? document.body
}

/**
 * The ring's box for a target rect: the element plus `pad` on every side.
 * Pure — the geometry is the part worth testing without a layout engine.
 */
export function highlightRect(rect: RectLike, pad = 0): HighlightRect {
  return {
    left: rect.left - pad,
    top: rect.top - pad,
    width: Math.max(rect.width + pad * 2, 0),
    height: Math.max(rect.height + pad * 2, 0),
  }
}

export function createHighlightBox(container: ParentNode = overlayRoot()): HighlightBox {
  const element = document.createElement('div')
  element.className = HIGHLIGHT_CLASS
  element.setAttribute('aria-hidden', 'true')
  element.style.display = 'none'
  container.appendChild(element)

  let target: Element | null = null
  let pad = 0
  let frame = 0

  // jsdom has no requestAnimationFrame; same fallback as the pin tracker.
  const raf = (cb: FrameRequestCallback): number =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(cb)
      : (setTimeout(() => cb(Date.now()), 16) as unknown as number)

  const caf = (id: number): void => {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    else clearTimeout(id)
  }

  const place = () => {
    frame = 0
    if (!target) return
    if (!target.isConnected) {
      // The reviewed page re-rendered under us: nothing to point at.
      hide()
      return
    }
    const box = highlightRect(target.getBoundingClientRect(), pad)
    element.style.left = `${box.left}px`
    element.style.top = `${box.top}px`
    element.style.width = `${box.width}px`
    element.style.height = `${box.height}px`
    element.style.display = 'block'
  }

  const schedule = () => {
    if (!target || frame !== 0) return
    frame = raf(place)
  }

  function hide() {
    if (frame !== 0) {
      caf(frame)
      frame = 0
    }
    target = null
    element.style.display = 'none'
    window.removeEventListener('scroll', schedule, { capture: true })
    window.removeEventListener('resize', schedule)
  }

  function show(el: Element, options: HighlightOptions) {
    // Listeners are added once per show() call: hide() removes them, so a
    // retarget does not stack duplicates.
    if (!target) {
      window.addEventListener('scroll', schedule, { capture: true, passive: true })
      window.addEventListener('resize', schedule)
    }
    target = el
    pad = options.pad ?? 0
    element.style.border = `${options.width ?? 2}px solid ${options.color}`
    // Measure now, then again after the frame: a show() during a scroll
    // (scrollIntoView) then tracks the move instead of lagging a frame.
    place()
  }

  return {
    element,
    show,
    hide,
    destroy: () => {
      hide()
      element.remove()
    },
  }
}
