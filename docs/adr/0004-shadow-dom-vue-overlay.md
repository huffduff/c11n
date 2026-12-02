# ADR 0004: Vue 3 overlay in a shadow DOM, single IIFE bundle

**Status:** Accepted 2026-08-19 (Tom). Unchanged 2026-11-25, with the
DOM-mutation rule tightened. **Amended by [ADR 0010](0010-page-identity-hash-routes.md)**
(2026-12-01): page identity now also includes a hash-router fragment
(`#/route`, `#!/route`); nothing else in this ADR changes.

## Decision

- `packages/overlay` builds to one `overlay.js` (Vite lib/IIFE) with the
  CSS inlined.
- It mounts into `<div id="c11n-root">` with an open shadow root, so the
  reviewed app's styles can't affect it and its styles can't leak out.
- Anchoring uses `@medv/finder` selectors plus `{tag, text, rect}` metadata
  as a fallback. Anchors that can't be resolved are listed as orphans
  rather than guessed.
- Page identity is the normalized `pathname + sorted query`, plus the fragment
  when it is a hash-router path (`#/route`, `#!/route`) — see ADR 0010.
  SPA navigation is detected by wrapping `history.pushState`/`replaceState` and
  listening for `popstate` and `hashchange`.

## The reviewed DOM is never mutated

The overlay must not write to the reviewed app's elements. That includes
inline styles, classes and attributes. Hover highlights and the "flash"
effect are positioned rects drawn in the shadow root
(`packages/overlay/src/lib/highlight.ts`, one implementation shared by the
picker and the sidebar).

Phase 6 (task 6.1) removed the v1 violation: the picker's hover outline and
the sidebar's flash used to set inline `outline`/`outline-offset` and a
`c11n-flash` class on the customer's element. Both now draw
`.c11n-highlight` — a fixed, `pointer-events:none` box inside the shadow
root, positioned from `getBoundingClientRect()` and re-placed every animation
frame while visible (frame-diffed, so a static ring does no DOM writes; the
loop stops when the ring hides). `e2e/specs/highlight.spec.ts` asserts the
target's `style` and `class` attributes are byte-identical across a hover and
a flash, and that the ring exists only in the shadow root, never in the light
DOM.

Two caveats on this rule:

- Comment mode's cursor lives on its capture layer. Until task 6.3 the picker
  set an inline `cursor: crosshair` on `document.body`; it now creates a
  transparent, full-viewport `.c11n-capture-layer` inside the shadow root with
  `cursor: crosshair` and takes every pointer event there, so no inline style
  is written to the reviewed document at all. The layer also forwards wheel
  and touch-drag scrolling to the app's scroll containers (the wheel is over
  the layer, not the app).
- `document.body` is still where `overlayRoot()` falls back to when the
  overlay host is absent. In a browser it warns on the console and then
  returns `document.body` anyway — reachable only on a broken boot
  (`main.ts` creates the host before mounting anything), never in normal
  operation. jsdom unit tests mount without a host and take the same
  fallback silently (no warning under `MODE === 'test'`).

## Comment-mode input ownership

Task 6.3's capture layer is a shadow-root element, and events dispatched on it
are composed: the app's `window`/`document` CAPTURE listeners still run, with
the event retargeted to the `#c11n-root` host, and an app `stopPropagation()` in
a document-capture listener would prevent the layer's own target-phase
listeners from running at all. Owning input is therefore a listener-ORDER
problem. `packages/overlay/src/lib/global-input.ts` is imported first by
`main.ts` and installs the listeners at module initialisation; the proxy injects
the overlay as a deferred script in `<head>`, which runs before the app's module
scripts (modules defer too, and a `<head>` script precedes body ones). The
listeners are permanent (installed once, never removed — the count is balanced)
and no-ops while no comment-mode session is registered, so browse mode is
untouched.

The contract:

- App listeners registered AFTER the overlay script never see comment-mode
  pointer/mouse/click/contextmenu/touch/wheel events, in either phase, on
  `window` or `document`, or on the target. The overlay's window-capture
  listener calls `stopImmediatePropagation()` (and cancels the default action
  where there is one) when the event targets the capture layer, then dispatches
  to the picker itself.
- The same is true for keys: `c` (enter comment mode) and `Esc` (leave it) are
  consumed only when the overlay actually acts; every other keydown is left
  untouched for the app and the browser.
- An app `window` CAPTURE listener registered BEFORE the overlay script ran
  still sees these events, targeted at the `#c11n-root` host — e.g. a classic
  inline body script, which executes before the deferred overlay (and can, with
  `stopImmediatePropagation()`, starve the overlay). This is the documented
  residual.

Other limits, in the same spirit as the DOM-mutation bookkeeping above:

- An app node with `z-index` >= the layer's `2147483644` paints above it and
  receives the pointer directly; the layer does not cover it.
- `document.elementsFromPoint()` skips `pointer-events:none` elements, so the
  hover ring anchors to the nearest hit-testable ancestor.
- Hovering or clicking an iframe resolves to the `<iframe>` element; its
  document is never inspected (`c` is likewise swallowed while typing inside an
  iframe or a closed shadow root, because focus is reported as the iframe/host,
  not the text control).
- The layer uses `touch-action: pinch-zoom` and never cancels a multi-touch
  gesture: two-finger zoom is the browser's. One-finger drags are forwarded to
  the app's scroll containers by hand, per axis, chaining past containers
  already at their edge.

## Known limits

- **iframes are not tracked.** The ring and the pins follow elements in the
  top document only; an anchor inside an iframe's document gets a resolved
  selector it cannot measure (the pin hides), and hovering into an iframe
  leaves the ring at the iframe's own rect.
- **The toolbar reserve can push a pin above its element.** `clampPin`
  reserves `TOOLBAR_RESERVE` at the bottom, so an anchor whose corner is under
  the toolbar gets a pin above the anchor's top edge rather than under the
  chrome. It points at the right element, just not at the exact corner.

## Consequences

- `getBoundingClientRect` drives all geometry, and jsdom can't exercise
  it. Geometry behaviour is verified only by the browser e2e (ADR 0007).
