/**
 * Keyboard helpers shared by the picker and the thread popover.
 *
 * `KeyboardEvent.isComposing` is the spec answer for "an IME is mid-composition",
 * but Chromium also synthesises Enter keydowns with `keyCode === 229` while the
 * IME is consuming the key, and some engines only set the legacy value. Both
 * mean the same thing: the Enter belongs to the IME (confirming the candidate
 * list), not to the page, so any Enter-to-act handler must bail out.
 */
export function isImeComposing(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229
}
