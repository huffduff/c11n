# ADR 0004: Vue 3 overlay in a shadow DOM, single IIFE bundle

**Status:** Accepted 2026-08-19 (Tom). Unchanged 2026-11-25, with the
DOM-mutation rule tightened. **Amended by [ADR 0010](0010-page-identity-hash-routes.md)**
(2026-12-01): page identity now also includes a hash-router fragment
(`#/route`, `#!/route`); nothing else in this ADR changes. **Amended
2026-12-07 (Tom):** the toolbar is movable and the overlay keeps one
namespaced key in the reviewed site's `localStorage` (below).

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

## The one storage key on the reviewed origin

The overlay runs on the reviewed site's origin, so anything it stores lands in
that site's storage. It stores exactly one thing: the toolbar dock
(`c11n:toolbar-dock`, one of `top|bottom-left|center|right`, from
`lib/dock.ts`). Never a credential (the session is the httpOnly cookie, ADR
0006, and the PocketBase SDK runs on an in-memory auth store), never
comment content. Every read and write is guarded: blocked or full storage
means the dock is not remembered, never an error. `identity-gate.spec.ts`
asserts the key holds nothing but a dock name and that no other
c11n/PocketBase key exists.

The dock decides which edge the toolbar's band is reserved on: pins clamp
below a top toolbar and above a bottom one, the comment-mode banner takes the
opposite edge, and on a phone (where only top/bottom apply) the bottom sheet
and panels stay clear of the bar only when it is at the bottom.

## Comment-mode input ownership

Task 6.3's capture layer is a shadow-root element, and events dispatched on it
are composed: the app's `window`/`document` listeners still run, with the event
retargeted to the `#c11n-root` host, and an app `stopPropagation()` in a
document-capture listener would prevent the layer's own target-phase listeners
from running at all. Owning input is therefore a listener-ORDER problem.
`packages/overlay/src/lib/global-input.ts` is imported first by `main.ts` and
installs the listeners on `window` in the CAPTURE phase at module
initialisation.

### What "the overlay runs first" actually means

The proxy injects the overlay as a **deferred classic script** just before
`</head>` (`deploy/Caddyfile`; the proxy only rewrites the response body, it
cannot reorder the document). A deferred classic script runs after every
parser-blocking script and after module/deferred scripts that appear EARLIER in
the document. That includes:

- the standard production Vite build, whose module entry sits in `<head>`
  before the injection point (modules defer, and it precedes the overlay in
  document order);
- Vite dev's head-prepended `@vite/client`.

So the overlay does **not** run before the app's scripts in those topologies,
and this ADR no longer claims it does.

The contract that does hold:

- App listeners on `window` in the CAPTURE phase that ran before the overlay
  module initialised **do** see comment-mode pointer/mouse/click/contextmenu/
  touch/wheel events. They see them targeted at the `#c11n-root` host — never
  at the app's own elements — and one that calls `stopImmediatePropagation()`
  there starves the overlay. **Accepted residual (Tom, 2026-12-02):** a
  deferred script cannot win a listener-order race, and what leaks is overlay
  chrome, not the app's own events.
- App listeners on `document` in either phase, on bubble, and any listener
  registered later never see those events: the overlay's window-capture
  listener ends the dispatch first, and calls `preventDefault()` where the
  event has a default action.
- The same is true for keys: `c` (enter comment mode) and `Esc` (cancel the
  open composer, then leave comment mode) are consumed only when the overlay
  actually acts; every other keydown is left untouched for the app and the
  browser.

### Scroll cost and touch

- The `wheel` listener is the only `passive:false` listener. It is installed
  when a pick session is registered (`setPointerSession`, from `startPicking`)
  and removed when it clears, along with the session. Leaving it installed
  would disable the compositor scroll fast path on every reviewed page in
  browse mode. Pointer, mouse, touch and key listeners stay permanent; the
  touch ones are `passive:true` because they exist only to keep the app from
  seeing the event. Consequence, accepted with the residual above: because the
  wheel listener is registered at mode entry, an app `window`-capture wheel
  listener that registered earlier still runs before it. `document`-level and
  bubble wheel listeners, and any wheel listener registered after mode entry,
  see nothing.
- No touch default is ever cancelled. Cancelling a first-finger `touchstart`
  cancels the entire gesture — measured: pinch-zoom ended at scale 1 instead
  of 5. The layer's `touch-action: pinch-zoom` already stops one-finger
  panning; one-finger drags still deliver `pointermove`, so the picker forwards
  them to the app's scroll containers by hand, per axis, chaining past
  containers already at their edge. Two-finger zoom is the browser's own.

Other limits, in the same spirit as the DOM-mutation bookkeeping above:

- An app node with `z-index` >= the layer's `2147483644` paints above it and
  receives the pointer directly; the layer does not cover it.
- `document.elementsFromPoint()` skips `pointer-events:none` elements, so the
  hover ring anchors to the nearest hit-testable ancestor.
- Hovering or clicking an iframe resolves to the `<iframe>` element; its
  document is never inspected (`c` is likewise swallowed while typing inside an
  iframe or a closed shadow root, because focus is reported as the iframe/host,
  not the text control).
- The hover ring clears from `pointerout` bound directly to the layer
  (`relatedTarget` outside it), not from a window-capture `pointerleave`.
  `pointerout` IS composed, but Chromium only dispatches a composed
  boundary event when the pointer actually crosses a shadow boundary: when
  the pointer moves from the layer onto the toolbar — both inside the same
  shadow tree — `relatedTarget` stays inside that tree, no boundary is
  crossed, and the window-capture listener never receives the event. The
  layer's own listener does (verified over CDP), so that is what clears the
  ring; the dispatcher keeps a `pointerout` case for engines that also
  dispatch it outward.

### Error beacon attribution (6.8)

The overlay reports only errors that reach its own code, and says so
structurally: its own `catch` blocks call `reportOverlayError(err, context)`,
and its Vue instance (`createApp` in `main.ts`) gets an
`app.config.errorHandler`. Both are overlay code by construction, so a stack
never decides whether an error is ours — it only filters which frames are sent
(pathname exactly `/__c11n/overlay.js`). There is deliberately no
`window.onerror` / `unhandledrejection` listener, so no host error is ever
attributed to the overlay by a global listener: that would see the reviewed
page's errors and require stack heuristics to tell them apart, which is fragile
in every engine and can leak app URLs when it guesses wrong. An exception that
DOES pass through an overlay catch block or the overlay app's error handler —
an app-patched `fetch` the overlay calls, a host callback the overlay invokes —
is reported, with its message (query/fragment scrubbed) and overlay-only stack
frames.

The cost is accepted and visible: an overlay failure that escapes both the
catches and the Vue handler — an unhandled promise rejection in non-component
overlay code, a throw from a `setTimeout`/event callback — is not reported.
The API guard covers the failures operators actually triage (5xx and network),
and Vue covers rendering.

## Known limits

- **iframes are not tracked.** The ring and the pins follow elements in the
  top document only; an anchor inside an iframe's document gets a resolved
  selector it cannot measure (the pin hides), and hovering into an iframe
  leaves the ring at the iframe's own rect.
- **The toolbar reserve can push a pin off its element's corner.** `clampPin`
  reserves `TOOLBAR_RESERVE` along the toolbar's edge (the whole width, not
  just the bar), so an anchor whose corner is in that band gets a pin moved
  out of it. It points at the right element, just not at the exact corner.

## Consequences

- `getBoundingClientRect` drives all geometry, and jsdom can't exercise
  it. Geometry behaviour is verified only by the browser e2e (ADR 0007).
