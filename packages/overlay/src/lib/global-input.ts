/**
 * The overlay's earliest-registered global input listeners (task 6.3).
 *
 * Comment mode has to own pointer and keyboard input BEFORE the reviewed app
 * can see it. That is a listener-ORDERING problem, not a phase problem: the
 * capture layer lives in the overlay's shadow root, and events on it are
 * composed, so the app's `window`/`document` CAPTURE listeners still run on the
 * retargeted event (target = the `#c11n-root` host) and an app that calls
 * stopPropagation() in one of them would stop the layer's own target-phase
 * listeners from ever running.
 *
 * So the listeners are installed HERE, at module initialisation, from a module
 * imported first by main.ts. The proxy injects the overlay as a deferred script
 * in <head>, so it runs before the app's module scripts (modules are deferred
 * too, and a <head> script precedes body ones). Every listener the app adds
 * later — capture or bubble, on window or document — is registered after ours,
 * and stopImmediatePropagation() in our window-capture listener ends the
 * dispatch before the app (and before the layer's target phase) sees anything.
 *
 * The listeners are permanent (installed once, never removed — the count stays
 * balanced) and are a no-op whenever no comment-mode session is registered, so
 * browse mode is untouched.
 *
 * Residual: an app listener registered on `window` in the CAPTURE phase before
 * this module ran still precedes ours. That means an earlier itself-injected
 * script or a classic inline body script (the overlay is deferred, so it runs
 * after those; it does run before the app's module scripts). Such a listener
 * sees the event targeted at the `#c11n-root` host, and a
 * stopImmediatePropagation() there would starve the overlay instead. Documented
 * in ADR 0004.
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

/** Touch events, kept passive:false so one-finger drags can be intercepted. */
const TOUCH_EVENTS = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const

/** Wheel, passive:false because the layer forwards the delta itself. */
const WHEEL_EVENTS = ['wheel'] as const

/**
 * Default actions the overlay cancels when it owns an event. pointermove is
 * not here: it has no default action, and pointercancel cannot be cancelled.
 * touchstart/touchmove are cancelled only for a single finger (see below).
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
  'touchstart',
  'touchmove',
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

/** Register (or, with null, clear) the comment-mode pointer owner. */
export function setPointerSession(session: PointerCaptureSession | null): void {
  pointerSession = session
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

/**
 * Two fingers down means a pinch, not a comment-mode gesture: cancel nothing so
 * the browser's own zoom (styles.css `touch-action: pinch-zoom`) can run. The
 * event is still the overlay's — it must not reach the app.
 */
function isMultiTouch(event: Event): boolean {
  const touches = (event as TouchEvent).touches
  return event.type.startsWith('touch') && !!touches && touches.length > 1
}

function onPointerEvent(event: Event): void {
  const session = pointerSession
  if (!session || !overLayer(event, session.layer)) return
  event.stopImmediatePropagation()
  if (PREVENT_DEFAULT.has(event.type) && !isMultiTouch(event)) {
    event.preventDefault()
  }
  session.handle(event)
}

function onKeydown(event: KeyboardEvent): void {
  const session = keySession
  if (!session) return
  if (!session.handle(event)) return
  event.stopImmediatePropagation()
  event.preventDefault()
}

// Installed once, at module init. Main.ts imports this module first; the
// overlay is a deferred <head> script, so it runs before the app's module
// scripts (but after any classic inline body script — the documented residual).
for (const type of POINTER_EVENTS) {
  window.addEventListener(type, onPointerEvent, { capture: true })
}
for (const type of [...TOUCH_EVENTS, ...WHEEL_EVENTS]) {
  window.addEventListener(type, onPointerEvent, { capture: true, passive: false })
}
window.addEventListener('keydown', onKeydown, { capture: true })
