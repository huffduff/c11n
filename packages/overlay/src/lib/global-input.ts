/**
 * The overlay's global input listeners (task 6.3).
 *
 * Comment mode has to own pointer and keyboard input while a pick session is
 * registered. The capture layer lives in the overlay's shadow root, and events
 * on it are composed, so the app's `window`/`document` listeners still run on
 * the retargeted event (target = the `#c11n-root` host) — and an app that calls
 * stopPropagation() in a document-capture listener would stop the layer's own
 * target-phase listeners from ever running.
 *
 * So the listeners are installed HERE, on `window` in the CAPTURE phase, from a
 * module imported first by main.ts, and they end the dispatch with
 * stopImmediatePropagation() before the event reaches anything else.
 *
 * ORDERING, stated honestly: the proxy injects the overlay as a DEFERRED
 * CLASSIC script just before </head> (deploy/Caddyfile — the proxy only
 * rewrites the response, it cannot reorder the document). A deferred classic
 * script runs after every parser-blocking script in the document, and after
 * module/deferred scripts that appear EARLIER in the document. That includes
 * the standard production Vite build (a module entry in <head>, before the
 * injection point) and Vite dev's head-prepended @vite/client: both run BEFORE
 * this module, and so do any app listeners those imports register.
 *
 * What that means for the contract:
 * - App listeners on `window` in the CAPTURE phase registered before this
 *   module ran DO see comment-mode pointer/click/touch/wheel events, targeted
 *   at the `#c11n-root` host. That is the accepted residual (Tom, 2026-12-02,
 *   ADR 0004): the events are retargeted to overlay chrome, never to the app's
 *   own elements, and such a listener calling stopImmediatePropagation() can
 *   starve the overlay. We cannot win a listener-order race from a deferred
 *   script and do not pretend to.
 * - App listeners on `document` (either phase), on bubble, and any listener
 *   registered later run AFTER ours and never see those events, because the
 *   window-capture listener ends the dispatch first.
 *
 * Scroll cost: the wheel listener must be passive:false to cancel the layer's
 * own default scroll, so it is installed only while a pick session exists and
 * removed when it clears — otherwise every reviewed page would lose the
 * compositor scroll fast path in browse mode. Consequence: the boundary for
 * `wheel` is mode entry, not module init — a window-capture wheel listener
 * the app registered before comment mode started wins (same accepted
 * residual, and the same wording as picker.ts and ADR 0004), while
 * document-level, bubble and later listeners still see nothing. Touch
 * listeners stay installed but passive (ownership only): cancelling a
 * first-finger touchstart cancels the whole gesture, pinch included, so touch
 * defaults are never cancelled and the layer's `touch-action: pinch-zoom`
 * leaves two-finger zoom to the browser.
 */

/** Pointer-ish events comment mode owns while the pointer is over the layer. */
const POINTER_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'pointerover',
  'pointerout',
  'pointerenter',
  'pointerleave',
  'mousedown',
  'mousemove',
  'mouseup',
  'mouseover',
  'mouseout',
  'mouseenter',
  'mouseleave',
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
] as const

/**
 * Touch events, passive and permanent. They are consumed for ownership only —
 * never cancelled: a cancelled first-finger touchstart kills the entire
 * gesture, pinch-zoom included. The layer's `touch-action: pinch-zoom` already
 * stops one-finger panning, and pointer events (above) drive the picker.
 */
const TOUCH_EVENTS = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const

/**
 * Default actions the overlay cancels when it owns an event. pointermove is
 * not here: it has no default action, and pointercancel cannot be cancelled.
 * No touch event is here (see TOUCH_EVENTS).
 */
const PREVENT_DEFAULT = new Set<string>([
  'pointerdown',
  'pointerup',
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
  'wheel',
])

/** The active comment-mode picker, when one exists. */
export interface PointerCaptureSession {
  /** The capture layer; events targeted at it (or inside it) belong to us. */
  layer: Node
  /** The picker's logic. The event has already been stopped/cancelled. */
  handle: (event: Event) => void
}

/** The keyboard owner (App.vue). */
export interface KeyCaptureSession {
  /**
   * Return true when the overlay acted on the key. Only then is the event
   * stopped and its default cancelled; any other key is left untouched for the
   * app and the browser.
   */
  handle: (event: KeyboardEvent) => boolean
}

let pointerSession: PointerCaptureSession | null = null
let keySession: KeyCaptureSession | null = null
let wheelInstalled = false

/**
 * The wheel listener is the only non-passive one: it has to preventDefault so
 * the browser does not scroll the layer's ancestors (the picker forwards the
 * delta to the app's scroll containers itself). Installed on entering comment
 * mode, removed on leaving, so browse mode keeps the compositor scroll path.
 */
function installWheel(): void {
  if (wheelInstalled) return
  window.addEventListener('wheel', onPointerEvent, { capture: true, passive: false })
  wheelInstalled = true
}

function removeWheel(): void {
  if (!wheelInstalled) return
  window.removeEventListener('wheel', onPointerEvent, { capture: true })
  wheelInstalled = false
}

/**
 * Take the comment-mode pointer slot. The previous session (if any) is
 * replaced; `clearPointerSession` releases only if `session` is still the
 * owner, so a later picker's slot cannot be cleared by an earlier cleanup.
 * There is no null form: releasing goes through the identity guard, never
 * through this function, so a stale cleanup cannot drop a newer session.
 */
export function acquirePointerSession(session: PointerCaptureSession): void {
  pointerSession = session
  installWheel()
}

/**
 * Clear the pointer session only when `session` is still the active one: a
 * picker that started later owns the slot, and its cleanup (not an earlier
 * one's) must be what clears it.
 */
export function clearPointerSession(session: PointerCaptureSession): void {
  if (pointerSession !== session) return
  pointerSession = null
  removeWheel()
}

/** Register (or, with null, clear) the comment-mode keyboard owner. */
export function setKeySession(session: KeyCaptureSession | null): void {
  keySession = session
}

/** True when the event's target is the capture layer or inside it. */
function overLayer(event: Event, layer: Node): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : []
  const target = (path[0] ?? event.target) as Node | null
  if (!target) return false
  return target === layer || layer.contains(target)
}

function onPointerEvent(event: Event): void {
  const session = pointerSession
  if (!session || !overLayer(event, session.layer)) return
  event.stopImmediatePropagation()
  if (PREVENT_DEFAULT.has(event.type)) event.preventDefault()
  session.handle(event)
}

function onKeydown(event: KeyboardEvent): void {
  const session = keySession
  if (!session) return
  if (!session.handle(event)) return
  event.stopImmediatePropagation()
  event.preventDefault()
}

// Installed once, at module init. Pointer and key listeners are permanent and
// passive-free but have no scroll cost; the non-passive wheel listener is
// installed per comment-mode session (installWheel).
for (const type of POINTER_EVENTS) {
  window.addEventListener(type, onPointerEvent, { capture: true })
}
for (const type of TOUCH_EVENTS) {
  window.addEventListener(type, onPointerEvent, { capture: true, passive: true })
}
window.addEventListener('keydown', onKeydown, { capture: true })
