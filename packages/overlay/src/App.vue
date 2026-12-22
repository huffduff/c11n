<script setup lang="ts">
// Shell: toolbar + comment mode once the proxy's session answered; nothing at
// all otherwise (the gate sends signed-out visitors to the sign-in page, task
// 3.8, so there is no in-overlay sign-in state to render).
// All raw-DOM wiring (picker listeners, SPA nav hook) lives here so the
// components underneath stay dumb.
import { onBeforeUnmount, onMounted, watch } from 'vue'
import Toolbar from './components/Toolbar.vue'
import Composer from './components/Composer.vue'
import PinLayer from './components/PinLayer.vue'
import ThreadPopover from './components/ThreadPopover.vue'
import Sidebar from './components/Sidebar.vue'
import PeopleDialog from './components/PeopleDialog.vue'
import NameDialog from './components/NameDialog.vue'
import { useSessionStore } from './stores/session'
import { useCommentsStore } from './stores/comments'
import { usePeopleStore } from './stores/people'
import { useUiStore } from './stores/ui'
import { dockEdge } from './lib/dock'
import { createAnchor } from './lib/anchor'
import { startPicking, isCommentShortcut, setLastPickedElement } from './lib/picker'
import { setKeySession } from './lib/global-input'
import { canComment } from './lib/permissions'
import { normalizePath, onNavigate } from './lib/url'
import { storeToRefs } from 'pinia'

const session = useSessionStore()
const { isAuthed, nameDialogOpen, me } = storeToRefs(session);

const comments = useCommentsStore()
const { mode, activeCommentId, pendingAnchor, sidebarOpen } = storeToRefs(comments)

const people = usePeopleStore()
const { dialogOpen } = storeToRefs(people);

const ui = useUiStore()
const { effectiveDock } = storeToRefs(ui)

let stopPicking: (() => void) | null = null
let stopNav: (() => void) | null = null

onMounted(() => session.init())

// Auth drives page tracking + realtime: load comments for the current page,
// follow SPA navigations, and hold one live subscription while signed in;
// tear all of it down (and leave pick mode) on logout.
watch(isAuthed,
  (authed) => {
    if (authed) {
      comments.setPath(normalizePath(location.href))
      // The project-wide list feeds the toolbar's total; realtime keeps it
      // current, and opening the sidebar refreshes it.
      comments.loadSidebar()
      stopNav = onNavigate((path) => comments.setPath(path))
      comments.startRealtime()
      people.start()
    } else {
      stopNav?.()
      stopNav = null
      comments.exitPickMode()
      comments.stopRealtime()
      people.stop()
    }
  },
)

// The phone layout (and with it the effective dock) follows the viewport.
const onResize = () => ui.setViewportWidth(window.innerWidth)
window.addEventListener('resize', onResize)

// The comment-mode banner (created by the picker, outside Vue) takes the edge
// opposite the toolbar; the attribute on the host's root lets the CSS do it.
watch(
  () => dockEdge(effectiveDock.value),
  (edge) => {
    const root = document.getElementById('c11n-root')
    root?.setAttribute('data-c11n-toolbar-edge', edge)
  },
  { immediate: true },
)

// Sidebar opening triggers the project-wide load (kept out of toggleSidebar
// so the store action stays a pure flag flip). The toolbar is hidden while the
// sidebar is open, so comment mode ends too: its toggle would be gone, and a
// phone has no Esc to leave it.
watch(sidebarOpen,
  (open) => {
    if (!open) return
    comments.exitPickMode()
    comments.loadSidebar()
  },
)

// Belt-and-braces: close the SSE connection on full page unload too.
const onBeforeUnload = () => {
  comments.stopRealtime()
  people.stop()
}
window.addEventListener('beforeunload', onBeforeUnload)

// Comment-mode shortcut (task 6.3): `c` enters, `Esc` leaves. The keydown
// listener itself is installed by lib/global-input.ts at overlay module init —
// before any app script — so event ORDERING is the overlay's, not the app's.
// This component supplies the decision only; the module consumes the key when
// (and only when) it returns true, leaving every other keydown untouched.
// `isCommentShortcut` decides what counts as typing (inputs in either tree,
// modifiers, IME composition). `Esc` is deliberately not gated on focus so it
// still works from the composer's textarea: with the composer open it is the
// composer's Cancel (discard the draft, stay in comment mode); with no draft
// it leaves comment mode.
//
// Residual: an app window-capture keydown listener registered BEFORE the
// overlay script still sees the key first (ADR 0004), as does one registered
// earlier that calls stopImmediatePropagation().
function handleKeydown(e: KeyboardEvent): boolean {
  if (!isAuthed.value) return false
  // The dialogs are modal: their own Esc closes them, and `c` must not start
  // comment mode behind one. Nor behind the sidebar, which hides the toolbar
  // and with it the way out of comment mode.
  if (dialogOpen.value || nameDialogOpen.value || sidebarOpen.value) return false
  if (e.key === 'Escape') {
    if (mode.value !== 'pick') return false
    if (pendingAnchor.value) comments.cancelCompose()
    else comments.exitPickMode()
    return true
  }
  if (mode.value === 'pick') return false // already in comment mode
  if (!canComment(me.value?.role)) return false
  if (!isCommentShortcut(e, document)) return false
  comments.enterPickMode()
  return true
}
setKeySession({ handle: handleKeydown })

// Mode drives the picker: the capture layer owns every pointer event, so body
// clicks can never reach the reviewed SPA while commenting.
watch(mode,
  (m) => {
    if (m === 'pick') {
      stopPicking = startPicking((el) => {
        try {
          comments.beginCompose(createAnchor(el))
        } catch {
          // Element inside the overlay host — picker filters these, but
          // createAnchor's safety net can still throw. Ignore the pick.
        }
      })
    } else {
      stopPicking?.()
      stopPicking = null
      setLastPickedElement(null)
    }
  },
)

onBeforeUnmount(() => {
  stopPicking?.()
  stopNav?.()
  comments.stopRealtime()
  people.stop()
  setKeySession(null)
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <template v-if="isAuthed">
    <!-- Zero-width probe whose CSS height is the mobile toolbar band
         (64px + env(safe-area-inset-bottom)); lib/chrome.ts measures it so the
         pin clamp and the toolbar CSS cannot drift apart. -->
    <div class="c11n-probe" data-c11n-probe aria-hidden="true"></div>
    <!-- Pins live in the shadow root, so the picker's #c11n-root filter
         already keeps pick-mode clicks and pin clicks from fighting. -->
    <PinLayer />
    <!-- The toolbar and the sidebar are never on screen together. -->
    <Toolbar v-if="!sidebarOpen" />
    <Sidebar v-if="sidebarOpen" />
    <Composer v-if="pendingAnchor" />
    <!-- Keyed so switching threads remounts (fresh replies load + position). -->
    <ThreadPopover v-if="activeCommentId" :key="activeCommentId" />
    <PeopleDialog v-if="dialogOpen" />
    <NameDialog v-if="nameDialogOpen" />
  </template>
</template>
