/**
 * Keyboard helpers shared by the picker and the thread popover.
 *
 * `KeyboardEvent.isComposing` is the spec answer for "an IME is mid-composition",
 * but Chromium also synthesises Enter keydowns with `keyCode === 229` while the
 * IME is consuming the key, and some engines only set the legacy value. Both
 * mean the same thing: the Enter belongs to the IME (confirming the candidate
 * list), not to the page, so any Enter-to-act handler must bail out.
 *
 * WebKit has a third shape: the Enter that COMMITS a composition arrives as a
 * separate keydown with `isComposing === false`, right after `compositionend`.
 * Without a guard, a Japanese/Chinese input confirming its candidate would
 * submit the form on that committing Enter. There is no flag on that event, so
 * the only signal is recency: remember when each element finished a
 * composition and treat an Enter within 50 ms as part of it. The boundary is
 * generous on purpose — the pair is dispatched back to back, while a human
 * cannot produce a deliberate Enter-to-submit within 50 ms of a
 * `compositionend`.
 */
const COMPOSITION_ENTER_GUARD_MS = 50

// A WeakMap, so remembering elements never keeps a detached one alive.
const lastCompositionEnd = new WeakMap<EventTarget, number>()

// One capture listener for the whole document: composition events fire on the
// focused editable element and bubble, and an overlay element lives inside the
// shadow root — capture on the document still sees it. Guarded for the
// non-browser import path (the unit tests import this under jsdom).
if (typeof document !== 'undefined') {
  document.addEventListener(
    'compositionend',
    (event) => {
      if (event.target) lastCompositionEnd.set(event.target, Date.now())
    },
    true,
  )
}

export function isImeComposing(e: KeyboardEvent): boolean {
  if (e.isComposing || e.keyCode === 229) return true
  if (!e.target) return false
  const endedAt = lastCompositionEnd.get(e.target)
  return endedAt !== undefined && Date.now() - endedAt < COMPOSITION_ENTER_GUARD_MS
}

/** The window the compositionend guard uses, exposed for the unit test. */
export const COMPOSITION_ENTER_GUARD = COMPOSITION_ENTER_GUARD_MS
