/**
 * Highlight ring drawn INSIDE the overlay's shadow root.
 *
 * ADR 0004: the reviewed DOM is never mutated. The v1 picker highlighted by
 * writing an inline `outline` on the hovered element (and the sidebar's flash
 * did the same), which both changed the customer's element and could leave a
 * style behind on a crash. This module replaces that with one absolutely
 * positioned, pointer-events:none box that tracks the target's
 * getBoundingClientRect() on every animation frame while visible (so CSS
 * transitions, sticky headers and smooth scrollIntoView are followed, not just
 * scroll/resize events) and is hidden on leave/end.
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

let warnedNoHost = false

/**
 * Where overlay-owned DOM belongs. The host is created and its shadow root
 * attached before the app mounts (main.ts), so this resolves to the shadow root
 * in production.
 *
 * jsdom unit tests mount without a host, so they get document.body. In a
 * browser that is never a legitimate state — main.ts creates the host first —
 * so it is reported instead of silently drawing overlay chrome in the light
 * DOM (where the customer's styles could reach it and review tooling would
 * see it as a mutation).
 */
export function overlayRoot(): ParentNode {
  const host = document.getElementById('c11n-root')
  if (host?.shadowRoot) return host.shadowRoot
  if (import.meta.env.MODE !== 'test' && !warnedNoHost) {
    warnedNoHost = true
    console.warn('[c11n] overlay host #c11n-root missing; fallback to document.body')
  }
  return document.body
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
  // Last geometry written. A frame whose rect is unchanged does no DOM writes,
  // so an idle hover costs one getBoundingClientRect per frame and nothing else.
  let painted: HighlightRect | null = null

  // jsdom has no requestAnimationFrame; same fallback as the pin tracker.
  const raf = (cb: FrameRequestCallback): number =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(cb)
      : (setTimeout(() => cb(Date.now()), 16) as unknown as number)

  const caf = (id: number): void => {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    else clearTimeout(id)
  }

  const paint = () => {
    if (!target) return
    const box = highlightRect(target.getBoundingClientRect(), pad)
    if (
      painted &&
      painted.left === box.left &&
      painted.top === box.top &&
      painted.width === box.width &&
      painted.height === box.height
    ) {
      return
    }
    painted = box
    element.style.left = `${box.left}px`
    element.style.top = `${box.top}px`
    element.style.width = `${box.width}px`
    element.style.height = `${box.height}px`
  }

  // While visible, re-place every frame: scroll and resize are only two of the
  // ways a rect moves (CSS transitions, sticky headers, smooth scrollIntoView),
  // and a frame diff makes the static case free. Hidden ⇒ no loop.
  const tick = () => {
    frame = 0
    if (!target) return
    if (!target.isConnected) {
      // The reviewed page re-rendered under us: nothing to point at.
      hide()
      return
    }
    paint()
    frame = raf(tick)
  }

  function hide() {
    if (frame !== 0) {
      caf(frame)
      frame = 0
    }
    target = null
    painted = null
    element.style.display = 'none'
  }

  function show(el: Element, options: HighlightOptions) {
    target = el
    pad = options.pad ?? 0
    element.style.border = `${options.width ?? 2}px solid ${options.color}`
    element.style.display = 'block'
    painted = null
    // Measure now rather than on the first tick: a show() during a scroll
    // (scrollIntoView) is placed correctly immediately.
    paint()
    if (frame === 0) frame = raf(tick)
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
